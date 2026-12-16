import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { DAEMON_CONNECT_PATH, type DaemonFrame, type ServerFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { routeUpgrades } from "../http/upgrades.ts";
import { createDaemonHub, type DaemonHub } from "./daemonHub.ts";

const READY: DaemonFrame = { type: "runner:ready", runner_version: "test", active_run_ids: [] };
const HEARTBEAT_MS = 40;

let database: Database;
let workspace: Workspace;
let server: Server;
let hub: DaemonHub;
let url: string;
let frames: [string, DaemonFrame][];
let disconnects: string[];
let restarting: boolean[];
/** Whether this server may still send frames: false once it stopped being the primary of several (T-849). */
let mayStillSend = true;
const clients: WebSocket[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  frames = [];
  disconnects = [];
  restarting = [];
  server = createServer((_request, response) => response.writeHead(404).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hub = createDaemonHub({
    db: database.db,
    onFrame: (runnerId, frame) => frames.push([runnerId, frame]),
    onDisconnect: (runnerId, how) => {
      disconnects.push(runnerId);
      restarting.push(how.restarting);
    },
    heartbeatMs: HEARTBEAT_MS,
    canSend: () => mayStillSend,
  });
  mayStillSend = true;
  routeUpgrades(server, { [DAEMON_CONNECT_PATH]: hub.handleUpgrade });
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await hub.close();
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

interface Client {
  readonly socket: WebSocket;
  /** What the server sent, heartbeats included. */
  readonly received: ServerFrame[];
  send(frame: DaemonFrame | string): void;
  /** Resolves with the close code. */
  readonly closed: Promise<number>;
}

/** Connects as a daemon would. Resolves once the server has accepted; rejects with the HTTP status when it refuses. */
function connect(options: { path?: string; authorization?: string | undefined; answerPings?: boolean } = {}): Promise<Client> {
  const authorization = "authorization" in options ? options.authorization : `Bearer ${workspace.runnerToken}`;
  const socket = new WebSocket(url + (options.path ?? "/daemon/connect"), {
    headers: authorization === undefined ? {} : { authorization },
  });
  clients.push(socket);
  const received: ServerFrame[] = [];
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as ServerFrame;
    received.push(frame);
    if (frame.type === "ping" && options.answerPings !== false) socket.send(JSON.stringify({ type: "pong" }));
  });
  const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
  return new Promise((resolve, reject) => {
    socket.on("open", () =>
      resolve({ socket, received, closed, send: (frame) => socket.send(typeof frame === "string" ? frame : JSON.stringify(frame)) }),
    );
    socket.on("unexpected-response", (_request, response) => {
      reject(new Error(`HTTP ${response.statusCode}`));
      socket.terminate();
    });
    socket.on("error", () => {});
  });
}

async function eventually(holds: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !holds(); attempt += 1) await sleep(10);
  expect(holds()).toBe(true);
}

describe("who may connect", () => {
  it("a daemon with its runner's token, at the daemon path", async () => {
    const client = await connect();
    client.send(READY);

    await eventually(() => frames.length === 1);
    expect(frames).toEqual([[workspace.runnerId, READY]]);
  });

  it.each([
    ["no token", undefined],
    ["a token no runner has", "Bearer pier_rnr_made-up"],
    ["an actor's API token", "actor"],
  ])("not a connection with %s", async (_case, authorization) => {
    const header = authorization === "actor" ? `Bearer ${workspace.owner.token}` : authorization;

    await expect(connect({ authorization: header })).rejects.toThrow("HTTP 401");
    expect(hub.send(workspace.runnerId, { type: "ping" })).toBe(false);
  });

  it("nobody at another path, token or not", async () => {
    await expect(connect({ path: "/api/inbox" })).rejects.toThrow("HTTP 404");
    await expect(connect({ path: "/daemon/connect/more" })).rejects.toThrow("HTTP 404");
  });
});

describe("frames", () => {
  it("reach the runner they are sent to, and no other", async () => {
    const other = await database.db.transaction(seedWorkspace);
    const mine = await connect();
    const theirs = await connect({ authorization: `Bearer ${other.runnerToken}` });

    expect(hub.send(workspace.runnerId, { type: "runner:welcome", live_run_ids: [] })).toBe(true);
    await eventually(() => mine.received.some((frame) => frame.type === "runner:welcome"));

    expect(theirs.received.filter((frame) => frame.type !== "ping")).toEqual([]);
  });

  it("are passed on with what the daemon says of the server's deliveries: how far it received them, and how far a turn got", async () => {
    const runId = "5e000000-0000-4000-8000-0000000000d1";
    const ready: DaemonFrame = { type: "runner:ready", runner_version: "test", active_run_ids: [runId], received_through: { [runId]: 7 } };
    const turnEnd: DaemonFrame = {
      type: "run:turn_end",
      run_id: runId,
      outcome: "ok",
      usage: { input_new: 1, cache_read: 2, cache_write: 3, output: 4 },
      delivered_through: 5,
    };
    const client = await connect();

    client.send(ready);
    client.send(turnEnd);

    await eventually(() => frames.length === 2);
    expect(frames.map(([, frame]) => frame)).toEqual([ready, turnEnd]);
  });

  it("are not sent to a runner that has no connection, and the caller is told", () => {
    expect(hub.send(workspace.runnerId, { type: "runner:welcome", live_run_ids: [] })).toBe(false);
  });

  it("that the server cannot read are dropped, and the connection goes on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = await connect();

    client.send("not json");
    client.send(JSON.stringify({ type: "run:event" }));
    client.send(JSON.stringify({ type: "run:start", run_id: "5e000000-0000-4000-8000-0000000000b1" }));
    client.send(READY);

    await eventually(() => frames.length === 1);
    expect(frames).toEqual([[workspace.runnerId, READY]]);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("that are heartbeats are answered and not passed on", async () => {
    const client = await connect();

    client.send({ type: "ping" });
    client.send({ type: "pong" });

    await eventually(() => client.received.some((frame) => frame.type === "pong"));
    expect(frames).toEqual([]);
  });
});

describe("a server that stopped being the primary (T-849)", () => {
  it("sends its daemons nothing more", async () => {
    const client = await connect();
    expect(hub.send(workspace.runnerId, { type: "runner:resumed" })).toBe(true);
    await eventually(() => client.received.some((frame) => frame.type === "runner:resumed"));
    mayStillSend = false;
    expect(hub.send(workspace.runnerId, { type: "runner:resumed" })).toBe(false);
    await sleep(50);
    expect(client.received.filter((frame) => frame.type === "runner:resumed")).toHaveLength(1);
  });
});

describe("a runner's connection", () => {
  it("is reported gone when it closes", async () => {
    const client = await connect();
    client.socket.close();

    await eventually(() => disconnects.length === 1);
    expect(disconnects).toEqual([workspace.runnerId]);
    expect(hub.send(workspace.runnerId, { type: "ping" })).toBe(false);
  });

  it("that closed is forgotten: the daemon's next connection is not taken for a replacement", async () => {
    const first = await connect();
    first.socket.close();
    await eventually(() => disconnects.length === 1);

    const second = await connect();
    second.send(READY);
    await eventually(() => frames.length === 1);

    expect(disconnects).toEqual([workspace.runnerId]);
  });

  it("is replaced by a newer one of the same runner: the older is closed and reported once", async () => {
    const older = await connect();
    const newer = await connect();

    expect(await older.closed).toBe(4001);
    await sleep(50);
    expect(disconnects).toEqual([workspace.runnerId]);

    newer.send(READY);
    await eventually(() => frames.length === 1);
    expect(hub.send(workspace.runnerId, { type: "runner:welcome", live_run_ids: [] })).toBe(true);
    await eventually(() => newer.received.some((frame) => frame.type === "runner:welcome"));
    expect(older.received.some((frame) => frame.type === "runner:welcome")).toBe(false);
  });

  it("is pinged, and kept while the daemon answers", async () => {
    const client = await connect();

    await sleep(8 * HEARTBEAT_MS);

    expect(client.received.filter((frame) => frame.type === "ping").length).toBeGreaterThanOrEqual(3);
    expect(disconnects).toEqual([]);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("is dropped and reported gone after three heartbeats of silence", async () => {
    const startedAt = Date.now();
    const client = await connect({ answerPings: false });

    await client.closed;

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3 * HEARTBEAT_MS);
    await eventually(() => disconnects.length > 0);
    expect(disconnects).toEqual([workspace.runnerId]);
  });

  it("says a connection that its far end closed with 1012 went with a server restarting, and one that dropped did not", async () => {
    const forwarded = await connect();
    forwarded.socket.close(1012, "The server is restarting");
    await eventually(() => disconnects.length === 1);
    const dropped = await connect();
    dropped.socket.terminate();
    await eventually(() => disconnects.length === 2);
    expect(restarting).toEqual([true, false]);
  });

  it("is closed when the server shuts down", async () => {
    const client = await connect();

    await hub.close();

    // Service Restart: the daemon reconnects at once, and its side questions are not failed (T-849).
    expect(await client.closed).toBe(1012);
    await eventually(() => disconnects.length > 0);
    expect(restarting).toEqual([true]);
  });
});
