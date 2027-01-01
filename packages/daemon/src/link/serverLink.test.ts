import { createServer, type AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RunnerReadyFrame, ServerFrame } from "@pier/shared/protocol";

import { connectToServer, leftAnswers, openOutbox, type ServerLink, type ServerLinkOptions } from "./serverLink.ts";
import { runnerDigest } from "./runnerDigest.ts";
import { fakeServer, type FakeServer, type FakeServerOptions } from "./testing.ts";

/** The files that cannot be read, and those that cannot be moved. */
const disk = vi.hoisted(() => ({
  unreadable: new Set<unknown>(),
  unmovable: new Set<unknown>(),
  failing: (files: Set<unknown>, work: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
    if (files.has(args[0])) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return work(...args);
  },
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readFile: disk.failing(disk.unreadable, actual.readFile), rename: disk.failing(disk.unmovable, actual.rename) };
});

const RUN_ID = "5e000000-0000-4000-8000-0000000000b1";
const USAGE = { input_new: 1, cache_read: 2, cache_write: 3, output: 4 };
const ready = (activeRunIds: string[] = []): RunnerReadyFrame => ({
  type: "runner:ready",
  runner_version: "test",
  active_run_ids: activeRunIds,
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  disk.unreadable.clear();
  disk.unmovable.clear();
  vi.restoreAllMocks();
});

async function linked(
  { outboxPath, runnerToken = "pier_rnr_the-daemons-own", ...options }: Partial<ServerLinkOptions> & { readonly outboxPath?: string } = {},
  serverOptions: FakeServerOptions = {},
): Promise<{ server: FakeServer; link: ServerLink; received: ServerFrame[] }> {
  const server = await fakeServer(serverOptions);
  const received: ServerFrame[] = [];
  const link = connectToServer({
    serverUrl: server.url,
    runnerToken,
    ready: () => ready(),
    onFrame: (frame) => received.push(frame),
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
    ...(outboxPath === undefined ? {} : { outbox: await openOutbox(outboxPath, runnerToken) }),
    ...options,
  });
  cleanups.push(() => server.close(), () => link.close());
  return { server, link, received };
}

describe("connecting", () => {
  it("goes to the daemon path with the runner's token, and announces the daemon first", async () => {
    const { server, link } = await linked({ ready: () => ready([RUN_ID]) });
    expect(link.connected).toBe(false);

    await server.until(() => server.frames().length === 1);

    expect(server.connections).toHaveLength(1);
    expect(server.connections[0]).toMatchObject({
      path: "/daemon/connect",
      authorization: "Bearer pier_rnr_the-daemons-own",
      frames: [ready([RUN_ID])],
    });
    expect(link.connected).toBe(true);
  });

  it("is tried again, after a wait that grows, while the server refuses the token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let refusing = true;
    const { server, link } = await linked({}, { refuseWith: () => (refusing ? 401 : undefined) });

    await vi.waitFor(() => expect(error.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(error).toHaveBeenCalledWith("The server refused this daemon's runner token. Check PIER_RUNNER_TOKEN.");
    expect(link.connected).toBe(false);

    refusing = false;
    await server.until(() => server.frames().length === 1);
    expect(link.connected).toBe(true);
  });

  it("says once, with the reason, that the server cannot be reached, and keeps trying quietly", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const gone = await fakeServer();
    await gone.close();
    const link = connectToServer({
      serverUrl: gone.url,
      runnerToken: "pier_rnr_the-daemons-own",
      ready: () => ready(),
      onFrame: () => {},
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
    });
    cleanups.push(() => link.close());

    await sleep(300);

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatch(/^Cannot reach http:\/\/127\.0\.0\.1:\d+ \(.*ECONNREFUSED.*\)\. Retrying until it answers\.$/);
    expect(link.connected).toBe(false);
  });
});

describe("frames from the server", () => {
  it("are passed on; heartbeats are answered and kept back; what cannot be read is dropped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, received } = await linked();
    await server.until(() => server.frames().length === 1);

    server.send({ type: "ping" });
    server.send("not json");
    server.send(JSON.stringify({ type: "run:stop", run_id: RUN_ID, reason: "because" }));
    server.send({ type: "pong" });
    server.send({ type: "run:stop", run_id: RUN_ID, reason: "ended" });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received).toEqual([{ type: "run:stop", run_id: RUN_ID, reason: "ended" }]);
    expect(warn).toHaveBeenCalledTimes(2);
    await server.until(() => server.connections[0]?.pongs === 1);
  });
});

describe("a connection that is lost", () => {
  it("is opened again, with an announcement of how things stand by then", async () => {
    const active: string[] = [];
    const { server, link } = await linked({ ready: () => ready([...active]) });
    await server.until(() => server.frames().length === 1);

    active.push(RUN_ID);
    server.drop();
    await server.until(() => server.connections.length === 2 && server.frames().length === 2);

    expect(server.frames()).toEqual([ready([]), ready([RUN_ID])]);
    expect(link.connected).toBe(true);
  });

  it("holds back what the server must hear, sends it before the announcement, and lets the rest go", async () => {
    // Slow to return, so there is a time without a connection to send into.
    const { server, link } = await linked({ reconnectBaseMs: 300, reconnectMaxMs: 300 });
    await server.until(() => server.frames().length === 1);
    server.drop();
    await vi.waitFor(() => expect(link.connected).toBe(false), { interval: 5 });

    const turnEnd = { type: "run:turn_end", run_id: RUN_ID, outcome: "ok", usage: USAGE } as const;
    const stopped = { type: "run:stopped", run_id: RUN_ID, reason: "idle", usage: USAGE } as const;
    link.send({ type: "run:event", run_id: RUN_ID });
    link.send(turnEnd, { keep: true });
    link.send(stopped, { keep: true });
    link.send({ type: "run:event", run_id: RUN_ID }, { keep: false });

    await server.until(() => server.connections.length === 2 && (server.connections[1]?.frames.length ?? 0) === 3);
    expect(server.connections[1]?.frames).toEqual([turnEnd, stopped, ready()]);

    // Sent once: nothing is held back for the connection after this one.
    server.drop();
    await server.until(() => server.connections.length === 3 && (server.connections[2]?.frames.length ?? 0) === 1);
    expect(server.connections[2]?.frames).toEqual([ready()]);
  });

  it("may have taken a frame with it: one sent to be repeated goes out again on each new connection, until the server has answered an announcement after it", async () => {
    const { server, link } = await linked();
    await server.until(() => server.frames().length === 1);
    const turnEnd = { type: "run:turn_end", run_id: RUN_ID, outcome: "ok", usage: USAGE, delivered_through: 1 } as const;
    const later = { ...turnEnd, delivered_through: 2 } as const;
    const framesOf = async (connection: number, count: number) => {
      await server.until(() => (server.connections[connection]?.frames.length ?? 0) >= count);
      await sleep(30);
      return server.connections[connection]?.frames;
    };

    // Sent while connected, and nothing tells the daemon whether it arrived:
    // the server's answer to the announcement came before it, or was on its way.
    link.send(turnEnd, { keep: true, repeatAs: "turn_end" });
    link.send({ type: "run:event", run_id: RUN_ID }, { keep: true });
    expect(await framesOf(0, 3)).toEqual([ready(), turnEnd, { type: "run:event", run_id: RUN_ID }]);
    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    await sleep(30);

    // The next connection drops before the server has answered: the frame is still not known to have arrived.
    server.drop();
    expect(await framesOf(1, 2)).toEqual([turnEnd, ready()]);
    server.drop();
    expect(await framesOf(2, 2)).toEqual([turnEnd, ready()]);

    // A later frame of the same name takes its place, in the order it was sent among those kept.
    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    await sleep(30);
    link.send(later, { keep: true, repeatAs: "turn_end" });
    link.send({ type: "run:stopped", run_id: RUN_ID, reason: "idle", usage: USAGE }, { keep: true, repeatAs: "stopped" });
    link.send({ ...later }, { keep: true, repeatAs: "turn_end" });
    server.drop();
    expect(await framesOf(3, 3)).toEqual([{ type: "run:stopped", run_id: RUN_ID, reason: "idle", usage: USAGE }, later, ready()]);

    // Answered: none of it is sent again.
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await sleep(30);
    server.drop();
    expect(await framesOf(4, 1)).toEqual([ready()]);
  });

  it("is opened again at once, and without an error, when the server restarts (T-849)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // A wait after a failure longer than the test: only a reconnection that waits for no failure comes in time.
    const { server } = await linked({ reconnectBaseMs: 60_000, reconnectMaxMs: 60_000 });
    await server.until(() => server.connections.length === 1 && server.frames().length === 1);
    server.connections[0]!.socket.close(1012, "The server is restarting");
    await server.until(() => server.frames().length === 2);
    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/is restarting; reconnecting\.$/));
  });

  it("is tried again without an error while it is refused with 503 (T-849)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let refusing = true;
    const { server } = await linked({}, { refuseWith: () => (refusing ? 503 : undefined) });
    await sleep(150);
    refusing = false;
    await server.until(() => server.frames().length === 1);
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps a frame kept until a time that no server has answered yet, past its time, until one does (T-849)", async () => {
    const { server, link } = await linked();
    await server.until(() => server.frames().length === 1);
    server.drop();
    const answer = { type: "run:side_answer", request_id: RUN_ID, outcome: "failed", reason: "late", usage: USAGE } as const;
    // Sent while the link is down, and its time is over before it is back.
    link.send(answer, { keep: true, repeatAs: `side_answer ${RUN_ID}`, keepUntil: Date.now() - 1 });
    await server.until(() => (server.connections[1]?.frames.length ?? 0) >= 2);
    expect(server.connections[1]?.frames).toEqual([answer, ready()]);
  });

  it("sends a frame kept until a time on every new connection until then, answered or not (T-849)", async () => {
    const { server, link } = await linked();
    await server.until(() => server.frames().length === 1);
    const answer = { type: "run:side_answer", request_id: RUN_ID, outcome: "answered", answer: "Hello.", truncated: false } as const;
    link.send(answer, { keep: true, repeatAs: `side_answer ${RUN_ID}`, keepUntil: Date.now() + 400 });
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await sleep(30);
    server.drop();
    await server.until(() => (server.connections[1]?.frames.length ?? 0) >= 2);
    expect(server.connections[1]?.frames).toEqual([answer, ready()]);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await sleep(30);
    server.drop();
    await server.until(() => (server.connections[2]?.frames.length ?? 0) >= 2);
    expect(server.connections[2]?.frames).toEqual([answer, ready()]);
    // Past its time it is sent no more.
    await sleep(400);
    server.drop();
    await server.until(() => (server.connections[3]?.frames.length ?? 0) >= 1);
    await sleep(30);
    expect(server.connections[3]?.frames).toEqual([ready()]);
  });

  it("is noticed by silence: three heartbeats without a word from the server", async () => {
    const { server } = await linked({ heartbeatMs: 30 }, { answerPings: false });

    await server.until(() => server.connections.length === 2);

    expect(server.connections[0]?.pings).toBeGreaterThanOrEqual(2);
  });

  it("is kept while the server answers", async () => {
    const { server, link } = await linked({ heartbeatMs: 30 });

    await sleep(240);

    expect(server.connections).toHaveLength(1);
    expect(server.connections[0]?.pings).toBeGreaterThanOrEqual(3);
    expect(link.connected).toBe(true);
  });
});

describe("a server that takes the connection and says nothing (T-1596)", () => {
  it("is tried again when it never finishes the handshake", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let taken = 0;
    const silent = createServer((socket) => {
      taken += 1;
      socket.on("error", () => {});
      socket.resume();
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => silent.close(resolve)));
    const link = connectToServer({
      serverUrl: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`,
      runnerToken: "pier_rnr_the-daemons-own",
      ready: () => ready(),
      onFrame: () => {},
      handshakeMs: 30,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
    });
    cleanups.push(() => link.close());

    await vi.waitFor(() => expect(taken).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
    expect(link.connected).toBe(false);
  });

  it("is tried again when it answers heartbeats and not the announcement", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // Its limit is well before three silent heartbeats, which would close the connection without this reason.
    const { server } = await linked({ heartbeatMs: 200, welcomeMs: 250 });
    await server.until(() => server.connections.length >= 3 && server.connections.some(({ pings }) => pings > 0));
    // Said once for all the attempts of one failure.
    expect(error.mock.calls.map(([said]) => String(said))).toEqual([
      expect.stringMatching(/^Lost the connection to .* \(it did not answer this daemon within 0\.25 s\); reconnecting\.$/),
    ]);
  });

  it("has no limit left on it once it answers the announcement", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    // A limit no other timer has, and too long to pass here.
    const { server, link, received } = await linked({ welcomeMs: 60_007 });
    await server.until(() => (server.connections[0]?.frames.length ?? 0) > 0);
    const limits = timers.mock.results.filter((_, call) => timers.mock.calls[call]?.[1] === 60_007).map(({ value }) => value as unknown);
    const lifted = () => cleared.mock.calls.filter(([timer]) => limits.includes(timer)).length;
    expect([limits.length, lifted()]).toEqual([1, 0]);

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
    expect([lifted(), link.connected, server.connections.length]).toEqual([1, true, 1]);
  });

  it("is called less and less often, until it answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const timers = vi.spyOn(globalThis, "setTimeout");
    // Waits no other timer of this test has.
    const waits = () => timers.mock.calls.flatMap(([, ms]) => ([21, 42, 84].includes(ms as number) ? [ms] : []));
    const { server, received } = await linked({ reconnectBaseMs: 21, reconnectMaxMs: 84 });
    const dropNext = async (connection: number, welcomeFirst = false): Promise<void> => {
      await server.until(() => (server.connections[connection]?.frames.length ?? 0) > 0);
      if (welcomeFirst) {
        server.send({ type: "runner:welcome", live_run_ids: [] });
        await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
      }
      server.drop();
    };
    for (let connection = 0; connection < 4; connection += 1) await dropNext(connection);
    await dropNext(4, true);
    await server.until(() => server.connections.length === 6);
    expect(waits()).toEqual([21, 42, 84, 84, 21]);
  });
});

describe("closing the link", () => {
  it("sends the last word, closes, and does not come back", async () => {
    const { server, link } = await linked();
    await server.until(() => server.frames().length === 1);

    await link.close({ type: "runner:draining" });
    await sleep(150);

    expect(server.frames()).toEqual([ready(), { type: "runner:draining" }]);
    expect(server.connections).toHaveLength(1);
    expect(link.connected).toBe(false);
  });

  it("stops the attempts of a link that never got through, and keeps nothing more", async () => {
    let refusing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, link } = await linked({}, { refuseWith: () => (refusing ? 503 : undefined) });

    await link.close();
    link.send({ type: "run:stopped", run_id: RUN_ID, reason: "idle" }, { keep: true });
    refusing = false;
    await sleep(200);

    expect(server.connections).toEqual([]);
  });
});

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pier-outbox-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe("what is kept for the next daemon (T-1138)", () => {
  const turnEnd = { type: "run:turn_end", run_id: RUN_ID, outcome: "ok", usage: USAGE } as const;
  const stopped = { type: "run:stopped", run_id: RUN_ID, reason: "requested", usage: USAGE } as const;

  it("is written as it is kept, also once closed, and sent first by the next daemon's link, before it announces itself", async () => {
    const outboxPath = join(await home(), "outbox.json");
    const { server, link } = await linked({ outboxPath });
    await server.until(() => server.frames().length === 1);
    link.send(turnEnd, { keep: true, repeatAs: `turn_end ${RUN_ID}` });
    await link.close();
    // Closed: nothing more is sent, but what is kept goes to the next daemon.
    link.send(stopped, { keep: true, repeatAs: `stopped ${RUN_ID}` });
    await link.flushed();
    expect(server.frames().map((frame) => frame.type)).toEqual(["runner:ready", "run:turn_end"]);

    const next = await linked({ outboxPath, ready: () => ready([]) });
    await next.server.until(() => next.server.frames().length === 3);
    expect(next.server.frames()).toEqual([turnEnd, stopped, ready([])]);
  });

  it("is no longer written once the server confirmed it", async () => {
    const outboxPath = join(await home(), "outbox.json");
    const { server, link } = await linked({ outboxPath });
    await server.until(() => server.frames().length === 1);
    link.send(turnEnd, { keep: true, repeatAs: `turn_end ${RUN_ID}` });
    await link.flushed();
    expect(JSON.parse(await readFile(outboxPath, "utf8"))).toMatchObject({ frames: [{ frame: turnEnd }] });

    // A welcome confirms what was sent before the announcement it answers: the frame is sent again on a new connection first.
    server.drop();
    await server.until(() => server.frames().filter((frame) => frame.type === "runner:ready").length === 2);
    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(outboxPath, "utf8"))).toMatchObject({ frames: [] }));
  });

  it("is not said to be kept while it cannot be written, and is written once it can", async () => {
    const directory = join(await home(), "not yet");
    const outboxPath = join(directory, "outbox.json");
    const { link } = await linked({ outboxPath });
    // Closed, so that what is kept goes to the file alone.
    await link.close();
    link.send(turnEnd, { keep: true, repeatAs: `turn_end ${RUN_ID}` });
    await expect(link.flushed()).rejects.toThrow(/ENOENT/);
    await expect(link.flushed()).rejects.toThrow(/ENOENT/);

    await mkdir(directory);
    await link.flushed();
    expect(JSON.parse(await readFile(outboxPath, "utf8"))).toMatchObject({ frames: [{ frame: turnEnd }] });
  });

  it("is not sent by a daemon paired anew, which has another runner token, and names no token", async () => {
    const outboxPath = join(await home(), "outbox.json");
    const { link } = await linked({ outboxPath });
    await link.close();
    link.send(turnEnd, { keep: true, repeatAs: `turn_end ${RUN_ID}` });
    await link.flushed();
    expect(await readFile(outboxPath, "utf8")).not.toContain("pier_rnr_the-daemons-own");

    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const anew = await linked({ outboxPath, runnerToken: "pier_rnr_paired-anew" });
    await anew.server.until(() => anew.server.frames().length === 1);
    await sleep(100);
    expect(anew.server.frames()).toEqual([ready()]);
    expect(warned).toHaveBeenCalledWith(`${outboxPath} was kept for another runner token; it is not sent.`);
  });

  it("is nothing when the file is missing or makes no sense", async () => {
    const directory = await home();
    await writeFile(join(directory, "broken.json"), "{ not json");
    await writeFile(join(directory, "null.json"), "null");
    for (const outboxPath of ["missing.json", "broken.json", "null.json"].map((name) => join(directory, name))) {
      const { server } = await linked({ outboxPath });
      await server.until(() => server.frames().length === 1);
      expect(server.frames()).toEqual([ready()]);
    }
  });

  const TOKEN = "pier_rnr_the-daemons-own";
  const OTHER_ID = "5e000000-0000-4000-8000-0000000000b2";
  const answer = { type: "panel:answer", panel_run_id: OTHER_ID, outcome: "completed", output: "It is right.", ended_at: "2026-12-31T09:00:00.000Z" } as const;
  const keptWith = (...frames: unknown[]) => JSON.stringify({ runner: runnerDigest(TOKEN), frames });

  it("is read again while the file cannot be read", async () => {
    const path = join(await home(), "outbox.json");
    await writeFile(path, keptWith({ frame: turnEnd }));
    disk.unreadable.add(path);
    const opening = openOutbox(path, TOKEN, 50);
    await sleep(100);
    disk.unreadable.clear();
    expect(await opening).toMatchObject({ left: [{ frame: turnEnd }], unread: false });
  });

  it("is put beside when it can never be read, each time under a name of its own, before anything takes its place", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const directory = await home();
    const path = join(directory, "outbox.json");
    const files = async () => Promise.all((await readdir(directory)).toSorted().map((name) => readFile(join(directory, name), "utf8")));
    const left = [keptWith({ frame: turnEnd }), keptWith({ frame: stopped })];
    for (const [index, text] of left.entries()) {
      await writeFile(path, text);
      disk.unreadable.add(path);
      disk.unmovable.add(path);
      const outbox = await openOutbox(path, TOKEN, 1);
      disk.unreadable.clear();
      expect(outbox).toEqual({ path, left: [], unread: true });
      const { link } = await linked({ outbox });
      await link.close();
      link.send(answer, { keep: true, repeatAs: "answer" });
      await expect(link.flushed()).rejects.toThrow("EIO");
      expect(await readFile(path, "utf8")).toBe(text);

      disk.unmovable.clear();
      await link.flushed();
      expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ frames: [{ frame: answer }] });
      expect((await files()).slice(1)).toEqual(left.slice(0, index + 1));
    }
  });

  it("leaves out what the server would drop, whose call then does not count as answered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const path = join(await home(), "outbox.json");
    const bad = { ...answer, panel_run_id: RUN_ID, ended_at: "2026-12-31 09:00:00" };
    await writeFile(path, keptWith(null, {}, { frame: bad, repeatAs: `panel_answer ${RUN_ID}` }, { frame: turnEnd }, { frame: answer, repeatAs: `panel_answer ${OTHER_ID}` }));
    const outbox = await openOutbox(path, TOKEN);
    expect(outbox.left.map(({ frame }) => frame)).toEqual([turnEnd, answer]);
    expect(leftAnswers(outbox)).toEqual(new Map([[OTHER_ID, "report"]]));
  });
});
