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
import { createDaemonHub, type DaemonConnection, type DaemonHub } from "./daemonHub.ts";

const READY: DaemonFrame = { type: "runner:ready", runner_version: "test", active_run_ids: [] };
const HEARTBEAT_MS = 40;

let database: Database;
let workspace: Workspace;
let server: Server;
let hub: DaemonHub;
let stopRouting: () => void;
let url: string;
let frames: [string, DaemonFrame][];
/** The connection each frame came on. */
let lines: DaemonConnection[];
let disconnects: string[];
let restarting: boolean[];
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
  lines = [];
  disconnects = [];
  restarting = [];
  server = createServer((_request, response) => response.writeHead(404).end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  openHub(HEARTBEAT_MS);
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await hub.close();
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

/** The hub under test, on the server of this test. */
function openHub(heartbeatMs: number): void {
  hub = createDaemonHub({
    db: database.db,
    onFrame: (runnerId, frame, connection) => {
      frames.push([runnerId, frame]);
      lines.push(connection);
    },
    onDisconnect: (runnerId, how) => {
      disconnects.push(runnerId);
      restarting.push(how.restarting);
    },
    heartbeatMs,
    giveUpWait: { baseMs: 10, maxMs: 40 },
  });
  stopRouting = routeUpgrades(server, { [DAEMON_CONNECT_PATH]: hub.handleUpgrade });
}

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

/** Connects, and has what the connection brings given up, after a welcome or without one. */
async function giveUpNext(welcomeFirst = false): Promise<void> {
  const client = await connect();
  const before = lines.length;
  client.send(READY);
  await eventually(() => lines.length > before);
  if (welcomeFirst) hub.send(workspace.runnerId, { type: "runner:welcome", live_run_ids: [] });
  lines.at(-1)!.giveUp();
  expect(await client.closed).toBe(1011);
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

  it("are passed on with a NUL written out, which the database could not store, and other text as it is (T-1596)", async () => {
    const client = await connect();
    const end = { type: "run:turn_end", run_id: "5e000000-0000-4000-8000-0000000000b1", outcome: "error", usage: { input_new: 1, cache_read: 0, cache_write: 0, output: 2 } } as const;
    client.send({ ...end, reason: "exit \0 and \\u0000", by_model: [{ model: "m\0", usage: end.usage }] });
    client.send({ ...end, reason: "said \\u0000 itself" });

    await eventually(() => frames.length === 2);
    expect(frames.map(([, frame]) => frame)).toEqual([
      { ...end, reason: "exit \\u0000 and \\u0000", by_model: [{ model: "m\\u0000", usage: end.usage }] },
      { ...end, reason: "said \\u0000 itself" },
    ]);
  });

  it("that are heartbeats are answered and not passed on", async () => {
    const client = await connect();

    client.send({ type: "ping" });
    client.send({ type: "pong" });

    await eventually(() => client.received.some((frame) => frame.type === "pong"));
    expect(frames).toEqual([]);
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

describe("a connection given up (T-1596)", () => {
  // Here the hub alone closes connections: a heartbeat of 40 ms also drops them when the machine is short of CPU.
  beforeEach(async () => {
    stopRouting();
    await hub.close();
    openHub(60_000);
  });

  it("is gone at once, though it is closed only after a wait, and nothing it still brings is read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect();
    client.send(READY);
    await eventually(() => lines.length === 1);
    expect(lines[0]!.isCurrent()).toBe(true);

    lines[0]!.giveUp();
    expect(lines[0]!.isCurrent()).toBe(false);
    expect([hub.isConnected(workspace.runnerId), hub.send(workspace.runnerId, { type: "runner:welcome", live_run_ids: [] })]).toEqual([false, false]);
    expect([disconnects, restarting]).toEqual([[workspace.runnerId], [false]]);
    client.send(READY);
    expect(await client.closed).toBe(1011);
    // Once is all: it neither reports the connection gone twice, nor reads what came after.
    lines[0]!.giveUp();
    expect([disconnects.length, frames.length]).toEqual([1, 1]);
  });

  it("is not closed in place of the one that followed it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const older = await connect();
    older.send(READY);
    await eventually(() => lines.length === 1);
    lines[0]!.giveUp();
    const newer = await connect();
    expect(await older.closed).toBe(1011);

    newer.send(READY);
    await eventually(() => lines.length === 2);
    lines[0]!.giveUp();
    expect([lines[1]!.isCurrent(), hub.isConnected(workspace.runnerId), disconnects.length]).toEqual([true, true, 1]);
  });

  it("time after time is closed after a wait that grows until the daemon is welcomed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let time = 0; time < 5; time += 1) await giveUpNext();
    await giveUpNext(true);
    expect(error.mock.calls.map(([said]) => Number(/closed in (\d+) ms/.exec(String(said))?.[1]))).toEqual([10, 20, 40, 40, 40, 10]);
  });

  it("and not closed yet does not hold up the server's shutdown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const patient = createDaemonHub({ db: database.db, onFrame: (_runnerId, _frame, connection) => connection.giveUp(), onDisconnect: () => {}, giveUpWait: { baseMs: 600_000, maxMs: 600_000 } });
    stopRouting();
    routeUpgrades(server, { [DAEMON_CONNECT_PATH]: patient.handleUpgrade });
    const client = await connect();
    client.send(READY);
    await eventually(() => !patient.isConnected(workspace.runnerId));
    await patient.close();
    expect(await client.closed).toBe(1012);
  });
});
