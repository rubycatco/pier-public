import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { WEB_SOCKET_PATH, type WebServerFrame } from "@pier/shared/protocol";

import { startWebSession } from "../auth/webSessions.ts";
import type { Database } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { routeUpgrades } from "../http/upgrades.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { createWebHub, type WebHub } from "./webHub.ts";

const HEARTBEAT_MS = 40;

let database: Database;
let workspace: Workspace;
let server: Server;
let hub: WebHub;
let url: string;
let stopUpgrades: () => void;
const clients: WebSocket[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  server = createServer((_request, response) => response.writeHead(404).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hub = createWebHub({ db: database.db, heartbeatMs: HEARTBEAT_MS, authTimeoutMs: 150 });
  stopUpgrades = routeUpgrades(server, { [WEB_SOCKET_PATH]: hub.handleUpgrade });
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await hub.close();
  await new Promise((resolve) => server.close(resolve));
});

interface Client {
  readonly socket: WebSocket;
  /** What the server sent, heartbeats left out. */
  readonly received: WebServerFrame[];
  pings: number;
  send(frame: unknown): void;
  /** Resolves with the close code. */
  readonly closed: Promise<number>;
}

/** Connects as a page would. With a token, resolves once the server has said `ready` or closed the connection. */
async function connect(
  options: { token?: string; answerPings?: boolean; query?: string; headers?: Record<string, string>; signIn?: boolean; sessionKey?: string } = {},
): Promise<Client> {
  const socket = new WebSocket(url + WEB_SOCKET_PATH + (options.query ?? ""), { headers: options.headers ?? {} });
  clients.push(socket);
  const client: Client = {
    socket,
    received: [],
    pings: 0,
    send: (frame) => socket.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
    closed: new Promise<number>((resolve) => socket.on("close", (code) => resolve(code))),
  };
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as WebServerFrame;
    if (frame.type === "ping") {
      client.pings += 1;
      if (options.answerPings !== false) client.send({ type: "pong" });
    } else if (frame.type !== "pong") {
      client.received.push(frame);
    }
  });
  socket.on("error", () => {});
  await once(socket, "open");
  if (options.token !== undefined || options.signIn === true) {
    client.send(options.token === undefined ? { type: "auth", ...(options.sessionKey === undefined ? {} : { session_key: options.sessionKey }) } : { type: "auth", token: options.token });
    await Promise.race([eventually(() => client.received.length > 0), client.closed]);
  }
  return client;
}

async function eventually(holds: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !holds(); attempt += 1) await sleep(10);
  expect(holds()).toBe(true);
}

/** Long enough for an event that was sent to have arrived. */
const settle = () => sleep(80);

const events = (client: Client) => client.received.filter((frame) => frame.type !== "ready");

describe("signing in", () => {
  it("takes an actor's API token as the first frame, and says who it belongs to", async () => {
    const client = await connect({ token: workspace.owner.token });

    expect(client.received).toEqual([
      { type: "ready", actor: { id: workspace.ownerId, handle: workspace.owner.handle, kind: "human" } },
    ]);
  });

  it("takes the page's sign-in instead, cookie and key both, only when the page is this server's own", async () => {
    const session = await database.db.transaction((tx) => startWebSession(tx, workspace.ownerId));
    const [cookie, sessionKey, origin] = [`pier_session=${session.cookie}`, session.key, `http://${new URL(url).host}`];

    const own = await connect({ signIn: true, sessionKey, headers: { cookie, origin } });
    const elsewhere = await connect({ signIn: true, sessionKey, headers: { cookie, origin: "http://evil.example" } });
    const noOrigin = await connect({ signIn: true, sessionKey, headers: { cookie } });
    // What a program on another port of this host has: the cookie, not the key.
    const cookieOnly = await connect({ signIn: true, headers: { cookie, origin } });

    expect(own.received).toEqual([{ type: "ready", actor: { id: workspace.ownerId, handle: workspace.owner.handle, kind: "human" } }]);
    expect([await elsewhere.closed, await noOrigin.closed, await cookieOnly.closed]).toEqual([4401, 4401, 4401]);
  });

  it.each([
    ["a token nobody has", () => "pier_usr_made-up"],
    ["a daemon's runner token", () => workspace.runnerToken],
  ])("closes the connection on %s", async (_case, token) => {
    const client = await connect({ token: token() });

    expect(await client.closed).toBe(4401);
    expect(client.received).toEqual([]);
  });

  it("closes a connection that sends no token in time, and keeps one that did", async () => {
    const silent = await connect();
    const signedIn = await connect({ token: workspace.owner.token });

    expect(await silent.closed).toBe(4401);
    await sleep(200);
    expect(signedIn.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("tells a connection nothing before it has signed in", async () => {
    const waiting = await connect();
    waiting.send("not json");
    waiting.send({ type: "subscribe", everything: true });

    hub.conversationUpdated(workspace.channelId);
    hub.runsChanged();
    await settle();

    expect(waiting.received).toEqual([]);
  });

  it("keeps the first sign-in: a second token on the same connection changes nothing", async () => {
    const other = await database.db.transaction(seedWorkspace);
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [other.ownerId]));
    const client = await connect({ token: workspace.owner.token });

    client.send({ type: "auth", token: other.owner.token });
    await settle();
    hub.conversationUpdated(hidden.id);
    await settle();

    expect(client.received).toHaveLength(1);
  });
});

describe("a new message in a conversation", () => {
  it("is announced to everyone connected who may see it, on each of their connections", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human"));
    const room = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]),
    );
    const owner = await connect({ token: workspace.owner.token });
    const ownerInAnotherTab = await connect({ token: workspace.owner.token });
    const stranger = await connect({ token: outsider.token });

    hub.conversationUpdated(room.id);
    await eventually(() => events(owner).length === 1 && events(ownerInAnotherTab).length === 1);
    await settle();

    expect(events(owner)).toEqual([{ type: "conv:updated", conversation_id: room.id }]);
    expect(events(stranger)).toEqual([]);
  });

  it("is announced to everyone when the conversation is a public channel, member or not", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human"));
    const stranger = await connect({ token: outsider.token });

    hub.conversationUpdated(workspace.channelId);

    await eventually(() => events(stranger).length === 1);
    expect(events(stranger)).toEqual([{ type: "conv:updated", conversation_id: workspace.channelId }]);
  });

  it("in a thread is announced to exactly those who see the conversation it belongs to", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human"));
    const thread = await database.db.transaction(async (tx) => {
      const room = await createConversation(tx, { kind: "private" }, [workspace.ownerId]);
      const rootMessage = await appendMessage(tx, {
        conversationId: room.id,
        senderId: workspace.ownerId,
        kind: "chat",
        content: "root",
        countsUnread: true,
        breaksFreshness: true,
      });
      return createConversation(tx, { kind: "thread", parentConversationId: room.id, parentMessageId: rootMessage.id });
    });
    const owner = await connect({ token: workspace.owner.token });
    const stranger = await connect({ token: outsider.token });

    hub.conversationUpdated(thread.id);
    await eventually(() => events(owner).length === 1);
    await settle();

    expect(events(stranger)).toEqual([]);
  });
});

describe("a change among the Runs", () => {
  it("is announced to everyone signed in, without saying what changed", async () => {
    const owner = await connect({ token: workspace.owner.token });

    hub.runsChanged();

    await eventually(() => events(owner).length === 1);
    expect(events(owner)).toEqual([{ type: "run:status" }]);
  });
});

describe("a change to a Task or a Doc", () => {
  it("is announced to everyone signed in, without saying which one or what changed", async () => {
    const owner = await connect({ token: workspace.owner.token });
    const unsigned = await connect();

    hub.tasksChanged();
    hub.docsChanged();
    hub.actorsChanged();

    await eventually(() => events(owner).length === 3);
    expect(events(owner)).toEqual([{ type: "task:updated" }, { type: "doc:updated" }, { type: "actors:updated" }]);
    expect(events(unsigned)).toEqual([]);
  });

  it("scopes personal Doc, actor, channel, and inbox updates to the single actor whose state changed", async () => {
    const owner = await connect({ token: workspace.owner.token });
    const agent = await connect({ token: workspace.agent.token });

    hub.docsChanged(workspace.ownerId);
    hub.actorsChanged(workspace.ownerId);
    hub.channelsChanged(workspace.ownerId);
    hub.inboxChanged(workspace.ownerId);

    await eventually(() => events(owner).length === 4);
    expect(events(owner)).toEqual([
      { type: "doc:updated" },
      { type: "actors:updated" },
      { type: "channels:updated" },
      { type: "inbox:updated" },
    ]);
    await settle();
    expect(events(agent)).toEqual([]);
  });
});

describe("a new record of what messages led to", () => {
  it("is announced to owners alone, who alone may read it", async () => {
    const owner = await connect({ token: workspace.owner.token });
    const agent = await connect({ token: workspace.agent.token });

    hub.tracesChanged();

    await eventually(() => events(owner).length === 1);
    expect(events(owner)).toEqual([{ type: "trace:new" }]);
    await settle();
    expect(events(agent)).toEqual([]);
  });
});

describe("a browser's connection", () => {
  it("is pinged, has its own pings answered, and is kept while the page answers", async () => {
    const client = await connect({ token: workspace.owner.token });
    let pongs = 0;
    client.socket.on("message", (data) => {
      if ((JSON.parse(data.toString()) as WebServerFrame).type === "pong") pongs += 1;
    });

    client.send({ type: "ping" });
    await sleep(8 * HEARTBEAT_MS);

    expect(pongs).toBe(1);
    expect(client.pings).toBeGreaterThanOrEqual(3);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("is dropped after three heartbeats of silence, and is told nothing afterwards", async () => {
    const startedAt = Date.now();
    const client = await connect({ token: workspace.owner.token, answerPings: false });

    await client.closed;

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3 * HEARTBEAT_MS);
    // With nobody left to tell, nothing is asked of the database and nothing fails.
    hub.conversationUpdated(workspace.channelId);
    hub.runsChanged();
  });

  it("is closed when the server shuts down", async () => {
    const client = await connect({ token: workspace.owner.token });

    await hub.close();

    expect(await client.closed).toBe(1001);
  });

  it("is found by its path, whatever query follows it", async () => {
    const client = await connect({ token: workspace.owner.token, query: "?from=a-proxy" });

    expect(client.received.map((frame) => frame.type)).toEqual(["ready"]);
  });

  it("is refused once the server no longer takes upgrades", async () => {
    stopUpgrades();
    const socket = new WebSocket(url + WEB_SOCKET_PATH);
    clients.push(socket);

    const [error] = (await once(socket, "error")) as [Error];

    expect(error.message).toContain("404");
  });

  it("scopes channelsChangedFor notifications to actors who can see a private channel", async () => {
    const member = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private" }, [workspace.ownerId, member.id]),
    );

    const ownerClient = await connect({ token: workspace.owner.token });
    const memberClient = await connect({ token: member.token });
    const outsiderClient = await connect({ token: outsider.token });

    hub.channelsChangedFor(secret.id);
    await eventually(() => events(ownerClient).length === 1 && events(memberClient).length === 1);
    await settle();

    expect(events(ownerClient)).toEqual([{ type: "channels:updated" }]);
    expect(events(memberClient)).toEqual([{ type: "channels:updated" }]);
    expect(events(outsiderClient)).toEqual([]);

    // Public channel notifications still reach everyone.
    hub.channelsChangedFor(workspace.channelId);
    await eventually(() => events(outsiderClient).length === 1);
    expect(events(outsiderClient)).toEqual([{ type: "channels:updated" }]);
  });
});
