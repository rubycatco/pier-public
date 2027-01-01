import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { MAX_TASK_REFS_QUERIED, WEB_SOCKET_PATH, type TaskUpdatedEvent, type WebServerFrame } from "@pier/shared/protocol";

import { issueActorToken } from "../auth/tokens.ts";
import { endWebSession, sessionHash, startWebSession } from "../auth/webSessions.ts";
import type { Database } from "../db/client.ts";
import { actors, conversationMembers, conversations, taskDependencies, webSessions } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, insertTask, joinConversation, seedWorkspace, type Workspace } from "../db/testing.ts";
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
  vi.restoreAllMocks();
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

const RUN = "5e000000-0000-4000-8000-000000001742";
const at = (second: number) => `2026-12-23T16:00:0${second}.000Z`;
const doing = (summary: string, second: number) => () => ({ summary, lastActivityAt: at(second) });
const told = (summary: string, second: number) => ({ type: "run:status", activity: { run_id: RUN, summary, last_activity_at: at(second) } });

/** A private channel of the owner and the outsider, and both of them connected. */
async function secretRoom() {
  const { secret, outsider } = await database.db.transaction(async (tx) => {
    const human = await createActor(tx, "human");
    const channel = await createConversation(tx, { kind: "private", name: `secret-${Math.random().toString(36).slice(2, 10)}` });
    await joinConversation(tx, channel.id, workspace.ownerId);
    await joinConversation(tx, channel.id, human.id);
    return { secret: channel.id, outsider: human };
  });
  return { secret, outsider, owner: await connect({ token: workspace.owner.token }), guest: await connect({ token: outsider.token }) };
}
const leaves = (conversationId: string, actorId: string) =>
  database.db.delete(conversationMembers).where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.actorId, actorId)));

describe("what a Run is doing", () => {
  it("is told, with nothing else of it, to those who may see its conversation, until they no longer may", async () => {
    const { secret, outsider, owner, guest } = await secretRoom();
    const stranger = await connect({ token: (await database.db.transaction((tx) => createActor(tx, "human"))).token });
    const unsigned = await connect();

    hub.runActivityChanged(RUN, secret, doing("Thinking…", 1));
    await eventually(() => events(owner).length === 1 && events(guest).length === 1);
    expect([events(owner), events(guest)]).toEqual([[told("Thinking…", 1)], [told("Thinking…", 1)]]);

    await leaves(secret, outsider.id);
    hub.runActivityChanged(RUN, secret, doing("Running pnpm test", 2));
    await eventually(() => events(owner).length === 2);
    await settle();
    expect(events(owner).at(-1)).toEqual(told("Running pnpm test", 2));
    expect([events(guest).length, events(stranger), events(unsigned)]).toEqual([1, [], []]);
  });

  it("is not told to a connection whose token was replaced, or whose sign-in ended or ran out", async () => {
    const origin = `http://${new URL(url).host}`;
    const signIn = async () => {
      const session = await database.db.transaction((tx) => startWebSession(tx, workspace.ownerId));
      return { session, page: await connect({ signIn: true, sessionKey: session.key, headers: { cookie: `pier_session=${session.cookie}`, origin } }) };
    };
    const [stays, signedOut, ranOut] = [await signIn(), await signIn(), await signIn()];
    const byToken = await connect({ token: workspace.owner.token });
    await endWebSession(database.db, signedOut.session);
    await database.db.update(webSessions).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(webSessions.tokenHash, sessionHash(ranOut.session)));
    await database.db.transaction((tx) => issueActorToken(tx, workspace.ownerId));

    hub.runActivityChanged(RUN, workspace.channelId, doing("Thinking…", 1));
    await eventually(() => events(stays.page).length === 1);
    await settle();
    expect([signedOut.page, ranOut.page, byToken].map((page) => events(page))).toEqual([[], [], []]);
  });

  it("is not told once its turn has ended, and asks nothing when no page is connected", async () => {
    const asked = vi.spyOn(database.db, "select");
    hub.runActivityChanged(RUN, workspace.channelId, doing("Thinking…", 1));
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();

    const owner = await connect({ token: workspace.owner.token });
    let current: ReturnType<ReturnType<typeof doing>> | undefined = doing("Thinking…", 1)();
    hub.runActivityChanged(RUN, workspace.channelId, () => current);
    // The turn ends while the server asks who may know: the page hears of that, and of nothing from before it.
    current = undefined;
    hub.runsChanged();
    await settle();
    expect(events(owner)).toEqual([{ type: "run:status" }]);
  });

  it("that came while who may know was asked is told only on a new answer, and only the newest", async () => {
    const { secret, outsider, owner, guest } = await secretRoom();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const select = database.db.select.bind(database.db);
    // The first question, of who sees the conversation, is held after it was answered.
    vi.spyOn(database.db, "select").mockImplementationOnce(((columns: never) => {
      const from = select(columns).from(actors).innerJoin(conversations, eq(conversations.id, secret));
      const held = from.where(inArray(actors.id, [workspace.ownerId, outsider.id])).then(async (rows) => {
        asked.resolve();
        await answer.promise;
        return rows;
      });
      const query = { from: () => query, innerJoin: () => query, where: () => held };
      return query;
    }) as never);
    hub.runActivityChanged(RUN, secret, doing("Thinking…", 1));
    await asked.promise;
    await leaves(secret, outsider.id);
    hub.runActivityChanged(RUN, secret, doing("Reading a.ts", 2));
    hub.runActivityChanged(RUN, secret, doing("Running pnpm test", 3));
    answer.resolve();

    await eventually(() => events(owner).length > 0);
    await settle();
    expect([events(owner), events(guest)]).toEqual([[told("Running pnpm test", 3)], []]);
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

/** `hidden` in a private channel only the owner is in; `open` and `closed` everyone sees, and both depend on it. */
async function dependents() {
  const outsider = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
  const tasks = await database.db.transaction(async (tx) => {
    const home = await createConversation(tx, { kind: "private" }, [workspace.ownerId]);
    const hidden = await insertTask(tx, workspace.ownerId, { homeId: home.id });
    const open = await insertTask(tx, workspace.ownerId);
    const closed = await insertTask(tx, workspace.ownerId, { status: "done" });
    await tx.insert(taskDependencies).values([open, closed].map(({ id }) => ({ taskId: id, dependsOnTaskId: hidden.id })));
    return { hidden, open, closed };
  });
  return {
    ...tasks,
    ref: { hidden: `T-${tasks.hidden.number}`, open: `T-${tasks.open.number}`, closed: `T-${tasks.closed.number}` },
    owner: await connect({ token: workspace.owner.token }),
    guest: await connect({ token: outsider.token }),
  };
}

describe("a change to certain Tasks (T-2118)", () => {
  it("names to each only those it may see, and tells nothing to who sees none", async () => {
    const { hidden, open, ref, owner, guest } = await dependents();

    hub.tasksChanged({ workroomIds: [hidden.workroomId] });
    await eventually(() => events(owner).length === 1);
    hub.tasksChanged({ workroomIds: [open.workroomId, hidden.workroomId] });
    await eventually(() => events(owner).length === 2 && events(guest).length === 1);
    await settle();

    // What happens in a Task that no Task depending on it shows is told of that Task alone.
    expect(events(owner)).toEqual([
      { type: "task:updated", task_refs: [ref.hidden] },
      { type: "task:updated", task_refs: [ref.hidden, ref.open] },
    ]);
    expect(events(guest)).toEqual([{ type: "task:updated", task_refs: [ref.open] }]);
  });

  it("names the Tasks that show it too, closed ones included: a status to all who see them, a title only to who sees whose it is", async () => {
    const { hidden, ref, owner, guest } = await dependents();

    hub.tasksChanged({ workroomIds: [hidden.workroomId], shown: "title" });
    await eventually(() => events(owner).length === 1);
    await settle();
    expect(events(guest)).toEqual([]);
    hub.tasksChanged({ workroomIds: [hidden.workroomId], shown: "status" });
    await eventually(() => events(owner).length === 2 && events(guest).length === 1);

    const all = { type: "task:updated", task_refs: [ref.hidden, ref.open, ref.closed] };
    expect(events(owner)).toEqual([all, all]);
    expect(events(guest)).toEqual([{ type: "task:updated", task_refs: [ref.open, ref.closed] }]);
  });

  it("tells nobody of a conversation that is no Task's", async () => {
    const owner = await connect({ token: workspace.owner.token });
    hub.tasksChanged({ workroomIds: [workspace.channelId] });
    hub.tasksChanged({ workroomIds: [] });
    await settle();
    expect(events(owner)).toEqual([]);
  });

  it("names up to as many as a page may ask for at once, and says that any may have changed beyond", async () => {
    const rooms = await database.db.transaction(async (tx) => {
      const made: string[] = [];
      // oxlint-disable-next-line no-await-in-loop -- One transaction runs its statements in turn.
      for (let index = 0; index <= MAX_TASK_REFS_QUERIED; index += 1) made.push((await insertTask(tx, workspace.ownerId)).workroomId);
      return made;
    });
    // Only now: making them keeps this process from its heartbeats, and the hub would take the page for gone.
    const owner = await connect({ token: workspace.owner.token });

    hub.tasksChanged({ workroomIds: rooms.slice(1) });
    await eventually(() => events(owner).length === 1);
    hub.tasksChanged({ workroomIds: rooms });
    await eventually(() => events(owner).length === 2);

    const [named, unnamed] = events(owner) as TaskUpdatedEvent[];
    expect(named?.task_refs).toHaveLength(MAX_TASK_REFS_QUERIED);
    expect(unnamed).toEqual({ type: "task:updated" });
  });

  it("tells everyone that any may have changed when it cannot find out who sees them", async () => {
    const { hidden, owner, guest } = await dependents();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(database.db, "select").mockImplementationOnce(() => {
      throw new Error("The database is away.");
    });

    hub.tasksChanged({ workroomIds: [hidden.workroomId], shown: "status" });

    await eventually(() => events(owner).length === 1 && events(guest).length === 1);
    expect([events(owner), events(guest)]).toEqual([[{ type: "task:updated" }], [{ type: "task:updated" }]]);
  });

  it("tells those whose channels changed, and nobody else, that any may have", async () => {
    const { owner, guest } = await dependents();
    hub.tasksChangedFor([workspace.ownerId, workspace.agentId]);
    await eventually(() => events(owner).length === 1);
    await settle();
    expect([events(owner), events(guest)]).toEqual([[{ type: "task:updated" }], []]);
  });
});

describe("a change to one Doc", () => {
  it("names the Doc only to those who may see it: its Home's members, and not who is outside it (T-700)", async () => {
    const member = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const { secretDoc, openDoc } = await database.db.transaction(async (tx) => {
      const home = await createConversation(tx, { kind: "private" }, [workspace.ownerId, member.id]);
      return {
        secretDoc: await createConversation(tx, { kind: "doc", parentConversationId: home.id }),
        openDoc: await createConversation(tx, { kind: "doc" }),
      };
    });
    const ownerClient = await connect({ token: workspace.owner.token });
    const memberClient = await connect({ token: member.token });
    const outsiderClient = await connect({ token: outsider.token });

    hub.docChanged({ ref: "D-7", conversationId: secretDoc.id });
    await eventually(() => events(ownerClient).length === 1 && events(memberClient).length === 1);
    await settle();

    expect(events(ownerClient)).toEqual([{ type: "doc:updated", doc_ref: "D-7" }]);
    expect(events(memberClient)).toEqual([{ type: "doc:updated", doc_ref: "D-7" }]);
    expect(events(outsiderClient)).toEqual([]);

    // A Doc with no Home is everyone's.
    hub.docChanged({ ref: "D-8", conversationId: openDoc.id });
    await eventually(() => events(outsiderClient).length === 1);
    expect(events(outsiderClient)).toEqual([{ type: "doc:updated", doc_ref: "D-8" }]);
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

describe("news of pull requests and issues (T-2720)", () => {
  it("is announced to the owner alone, without saying of what", async () => {
    const owner = await connect({ token: workspace.owner.token });
    const agent = await connect({ token: workspace.agent.token });
    hub.githubChanged();
    await eventually(() => events(owner).length > 0);
    await settle();
    expect(events(owner)).toEqual([{ type: "github:updated" }]);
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
