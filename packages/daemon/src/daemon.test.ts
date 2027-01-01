import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCAL_BACKGROUND_PATHS, type DaemonFrame, type RuntimeCatalogDto, type ServerFrame } from "@pier/shared/protocol";

import { daemonFrameSchema, parseWith } from "@pier/shared/core";

import { startDaemon, type Daemon, type DaemonOptions } from "./daemon.ts";
import { fitted } from "./runtimeModels.ts";
import { fakeServer, type FakeServer } from "./link/testing.ts";
import { fileMemory } from "./memory/agentMemory.ts";
import { runnerDigest } from "./link/runnerDigest.ts";
import type { RuntimeDriver, SignInAnswer } from "./runtime/runtimeSession.ts";
import { pierSystemPrompt } from "./runs/systemPrompt.ts";
import { pruneTranscripts } from "./runs/transcripts.ts";
import { authorizationOf, changes } from "./testing.ts";
import { heldTurns, scriptedDriver } from "./runtime/testing.ts";
import { endRunsInThisProcess } from "./runs/host/launchRunProcess.ts";
import { findRunProcesses } from "./runs/processSweep.ts";
import { readDrainStatus, type DrainStatus } from "./service/drainStatus.ts";
import { TASK_REPOS_FILE } from "./workspaces/taskRepos.ts";
import { ensureTaskWorktree } from "./workspaces/taskWorktree.ts";
import { GIT_ENV, git, makeRepository } from "./workspaces/testing.ts";

/** The real clean-up of old transcripts, unless a test says that it takes long. */
vi.mock("./runs/transcripts.ts", async (original) => {
  const real = await original<typeof import("./runs/transcripts.ts")>();
  return { ...real, pruneTranscripts: vi.fn(real.pruneTranscripts) };
});

// Ids no other test file uses: stopping a Run kills every process on the machine that carries its id.
const RUN_ID = "5e000000-0000-4000-8000-0000000000c1";
const OTHER_RUN_ID = "5e000000-0000-4000-8000-0000000000c2";
const THIRD_RUN_ID = "5e000000-0000-4000-8000-0000000000c3";
const REFUSAL = { accepted: false, code: "runtime_refused", reason: "not signed in", reopenMayHelp: true } as const;

// Stopping a Run sweeps its processes, which Pier does on these platforms only.
const onThisPlatform = describe.runIf(process.platform === "linux" || process.platform === "darwin");

let home: string;
let server: FakeServer;
const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-daemon-"));
  server = await fakeServer();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  // A daemon that closes leaves its Runs running for the next one (T-1138).
  await endRunsInThisProcess();
  await server.close();
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function daemon(driver: RuntimeDriver, options: Partial<DaemonOptions> = {}): Promise<Daemon> {
  const started = await startDaemon({
    serverUrl: server.url,
    runnerToken: "pier_rnr_the-daemons-own",
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "1.2.3",
    loadDriver: async () => driver,
    openMemory: ({ directory }) => fileMemory(directory),
    killGraceMs: 300,
    // Out of the way unless a test is about it.
    runHeartbeatMs: 60_000,
    link: { reconnectBaseMs: 20, reconnectMaxMs: 80 },
    ...options,
  });
  cleanups.push(() => started.close());
  await server.until(() => server.frames().some((frame) => frame.type === "runner:ready"));
  return started;
}

const start = (runId = RUN_ID, extra: Partial<Extract<ServerFrame, { type: "run:start" }>> = {}): void =>
  server.send({ type: "run:start", run_id: runId, agent_handle: "scout", runtime: "claude", ...extra });
const deliver = (text: string, runId = RUN_ID, mode: "inline" | "notice" = "inline", urgent = true, deliverySeq?: number): void =>
  server.send({
    type: "run:deliver",
    run_id: runId,
    mode,
    urgent,
    text,
    seen: [],
    ...(deliverySeq === undefined ? {} : { delivery_seq: deliverySeq }),
  });
/** A delivery of messages as the server sends it: with its number among the Run's deliveries. */
const deliverNumbered = (deliverySeq: number, text: string, runId = RUN_ID): void => deliver(text, runId, "inline", true, deliverySeq);
const sentOf = <T extends DaemonFrame["type"]>(type: T) =>
  server.frames().filter((frame): frame is Extract<DaemonFrame, { type: T }> => frame.type === type);
const untilSent = (type: DaemonFrame["type"], count = 1) => server.until(() => sentOf(type).length >= count);

onThisPlatform("a background process", () => {
  it("is reported with the Run that started it, then with how it ended, and its output only when asked for", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliver("deploy it");
    const { env } = (await runtime.untilTurn(1)).options;
    const response = await fetch(`${env?.PIER_PROXY_URL}${LOCAL_BACKGROUND_PATHS.start}`, {
      method: "POST",
      headers: { authorization: authorizationOf(env), "content-type": "application/json" },
      body: JSON.stringify({ name: "deploy", command: ["sh", "-c", "echo building; sleep 0.3; echo live; exit 4"], cwd: home }),
    });
    expect(response.status).toBe(201);
    await untilSent("bg:snapshot");
    const id = sentOf("bg:snapshot")[0]?.processes[0]?.id ?? "";
    expect(sentOf("bg:snapshot")[0]).toMatchObject({ processes: [{ name: "deploy", agent_handle: "scout", run_id: RUN_ID }], ended: [] });

    await server.until(() => sentOf("bg:snapshot").at(-1)?.ended?.length === 1);
    expect(sentOf("bg:snapshot").at(-1)).toMatchObject({ processes: [], ended: [{ id, name: "deploy", run_id: RUN_ID, outcome: "exited", exit_code: 4 }] });
    expect(sentOf("bg:output")).toEqual([]);

    server.send({ type: "bg:output_request", request_id: "r1", id, lines: 1 });
    server.send({ type: "bg:output_request", request_id: "r2", id: "no-such", lines: 1 });
    await untilSent("bg:output", 2);
    expect(sentOf("bg:output").toSorted((a, b) => a.request_id.localeCompare(b.request_id))).toEqual([
      { type: "bg:output", request_id: "r1", output: { lines: ["live"], truncated: true } },
      { type: "bg:output", request_id: "r2", output: null },
    ]);

    // Told again to a server it connects to anew.
    server.drop();
    await untilSent("runner:ready", 2);
    expect(sentOf("runner:ready").at(-1)).toMatchObject({ background: [], background_ended: [{ id, outcome: "exited", exit_code: 4 }] });
    for (const frame of server.frames()) expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
    runtime.finishTurn();
    await untilSent("run:turn_end");
  });
});

onThisPlatform("a Run the server starts", () => {
  it.each([0, 1])("reports its local timer and overrides it with %i minutes for just one Run", async (minutes) => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { idleLimitMs: 120 });
    expect(sentOf("runner:ready")[0]?.default_idle_stop_minutes).toBe(0.002);
    start(RUN_ID, { idle_stop_minutes: minutes });
    deliver("keep this one");
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await untilSent("run:turn_end");
    start(OTHER_RUN_ID);
    deliver("use the local timer", OTHER_RUN_ID);
    await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:stopped");
    expect(sentOf("run:stopped").map((frame) => frame.run_id)).toEqual([OTHER_RUN_ID]);
  });

  it("keeps a renamed agent in the directory of its first handle, and tells its session the handle it has now", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);

    start(RUN_ID, { current_handle: "ranger" });
    deliver("the first delivery");
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(join(home, "agents", "scout"));
    expect(turn.options.appendSystemPrompt).toBe(pierSystemPrompt({ handle: "ranger", firstHandle: "scout", inTask: false }));
    turn.say("on it");
    runtime.finishTurn();
    await untilSent("run:turn_end");
  });

  it("runs in the agent's own directory, is given what the server delivers, and reports how its turn ended", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);

    start();
    deliver("the first delivery");
    const turn = await runtime.untilTurn(1);
    turn.say("on it");
    const before = Date.now();
    runtime.finishTurn();
    await untilSent("run:turn_end");

    expect(turn.input).toBe("the first delivery");
    expect(turn.options.cwd).toBe(join(home, "agents", "scout"));
    expect(sentOf("run:turn_end")).toEqual([
      {
        type: "run:turn_end",
        run_id: RUN_ID,
        outcome: "ok",
        runtime_session_id: expect.stringMatching(/\S/),
        // The scripted runtime reports no cache counts: sent as 0, and named as not reported.
        usage: { input_new: expect.any(Number), cache_read: 0, cache_write: 0, output: expect.any(Number), input: expect.any(Number), unreported: ["cache_read", "cache_write"] },
        by_model: [{ model: "scripted-1", usage: expect.objectContaining({ input: expect.any(Number) }) }],
        model: "scripted-1",
        delivered_through: 0,
        turn_seq: 1,
        // How large the session's context is now, and when the turn ended: what the server weighs before resuming it.
        context_tokens: expect.any(Number),
        ended_at: expect.any(String),
      },
    ]);
    const [ended] = sentOf("run:turn_end");
    expect(ended?.usage.output).toBeGreaterThan(0);
    expect(ended?.context_tokens).toBeGreaterThan(0);
    expect(Date.parse(ended?.ended_at ?? "")).toBeGreaterThanOrEqual(before);
    expect(Date.parse(ended?.ended_at ?? "")).toBeLessThanOrEqual(Date.now());
    expect(parseWith(daemonFrameSchema, ended).ok).toBe(true);
    // A server older than the new fields reads the four counts it knows, and drops the rest.
    for (const count of ["input_new", "cache_read", "cache_write", "output"] as const) {
      expect(Number.isInteger(ended?.usage[count]) && (ended?.usage[count] ?? -1) >= 0).toBe(true);
    }
  });

  it("answers a request for a Run's transcript with how full its open session's context is, and when the runtime said (T-1174)", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliver("look around");
    (await runtime.untilTurn(1)).say("looking");
    server.send({ type: "run:logs_request", request_id: "before", run_id: RUN_ID });
    await untilSent("run:logs");
    // The scripted runtime reports the context as a turn ends: nothing to say before that.
    expect(sentOf("run:logs")[0]?.context).toBeUndefined();

    runtime.finishTurn();
    await untilSent("run:turn_end");
    server.send({ type: "run:logs_request", request_id: "after", run_id: RUN_ID });
    server.send({ type: "run:logs_request", request_id: "elsewhere", run_id: OTHER_RUN_ID });
    await untilSent("run:logs", 3);
    const byRequest = new Map(sentOf("run:logs").map((frame) => [frame.request_id, frame]));
    const turnEnd = sentOf("run:turn_end")[0];
    expect(byRequest.get("after")?.context).toEqual({ tokens: turnEnd?.context_tokens, window: 200_000, at: expect.any(String), this_turn: true });
    expect(Date.parse(byRequest.get("after")?.context?.at ?? "")).toBeLessThanOrEqual(Date.parse(turnEnd?.ended_at ?? ""));
    expect(byRequest.get("elsewhere")).toEqual({ type: "run:logs", request_id: "elsewhere", first: 0, entries: [], total: 0 });
    for (const frame of sentOf("run:logs")) expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
  });

  it("tells the server which messages a turn was given in full, once the runtime takes them", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    const shown = ["b0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000002"];

    start();
    deliver("nothing in particular");
    server.send({
      type: "run:deliver",
      run_id: RUN_ID,
      mode: "inline",
      urgent: true,
      text: "two messages",
      seen: [
        { conversation_id: "c0000000-0000-4000-8000-000000000001", target: "#general", read_seq: 0, messages: [{ id: shown[0] ?? "", conv_seq: 1 }] },
        { conversation_id: "c0000000-0000-4000-8000-000000000002", target: "T-1", read_seq: 0, messages: [{ id: shown[1] ?? "", conv_seq: 3 }] },
      ],
      delivery_seq: 3,
    });
    await runtime.untilTurn(1);
    await untilSent("run:received");
    runtime.finishTurn();
    await untilSent("run:turn_end");

    // A delivery without a number that shows nothing says nothing.
    expect(sentOf("run:received")).toEqual([{ type: "run:received", run_id: RUN_ID, message_ids: shown, delivery_seq: 3 }]);
  });

  it("tells the server that the runtime took a numbered delivery which only pointed to a message too long to show (T-1799)", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliverNumbered(3, "1 more message in @alice, from [3] on, did not fit here");
    await runtime.untilTurn(1);
    await untilSent("run:received");
    expect(sentOf("run:received")).toEqual([{ type: "run:received", run_id: RUN_ID, message_ids: [], delivery_seq: 3 }]);
    expect(parseWith(daemonFrameSchema, sentOf("run:received")[0]).ok).toBe(true);
    runtime.finishTurn();
    await untilSent("run:turn_end");
  });

  it("tells the server when it gives the Run a turn of its own, before it reports how that turn ended", async () => {
    const runtime = heldTurns();
    let due = true;
    await daemon(runtime.driver, {
      memoryTidyRestMs: 20,
      openMemory: ({ directory }) => ({
        ...fileMemory(directory),
        takeMaintenance: async () => {
          const note = due ? { text: "<memory-reminder>shorten it</memory-reminder>", settle: async () => {} } : undefined;
          due = false;
          return note;
        },
      }),
    });

    start();
    deliver("the first delivery");
    await runtime.untilTurn(1);
    runtime.finishTurn();
    const tidying = await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:turn_end", 2);

    expect(tidying.input).toBe("<memory-reminder>shorten it</memory-reminder>");
    expect(server.frames().filter((frame) => frame.type.startsWith("run:turn_")).map((frame) => frame.type)).toEqual([
      "run:turn_start",
      "run:turn_end",
      "run:turn_start",
      "run:turn_end",
    ]);
    expect(sentOf("run:turn_start")).toEqual([
      { type: "run:turn_start", run_id: RUN_ID, turn_seq: 1 },
      { type: "run:turn_start", run_id: RUN_ID, turn_seq: 2 },
    ]);
    // Each end carries the number its start did.
    expect(sentOf("run:turn_end").map((frame) => ("turn_seq" in frame ? frame.turn_seq : undefined))).toEqual([1, 2]);
  });

  it("says with each turn's end how far its turns got with the server's deliveries", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();

    deliverNumbered(4, "the first delivery");
    await runtime.untilTurn(1);
    deliverNumbered(7, "into the turn in flight");
    await vi.waitFor(() => expect(runtime.turns[0]?.steered).toEqual(["into the turn in flight"]), { interval: 5 });
    runtime.finishTurn();
    await untilSent("run:turn_end");
    // The server took the turn to be in flight still when it sent this one. It begins a turn of its own.
    deliverNumbered(9, "sent as the turn was ending");
    await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:turn_end", 2);

    expect(sentOf("run:turn_end").map((frame) => frame.delivered_through)).toEqual([7, 9]);
  });

  it("reports a turn that failed as an error, in the runtime's own words", async () => {
    await daemon(
      scriptedDriver(() => {
        throw new Error("the model fell over");
      }),
    );

    start();
    deliver("work");
    await untilSent("run:turn_end");

    expect(sentOf("run:turn_end")).toMatchObject([
      { run_id: RUN_ID, outcome: "error", error_class: expect.stringMatching(/\S/), reason: expect.stringContaining("the model fell over") },
    ]);
  });

  it("reports when a used-up limit resets and its name, as the runtime said", async () => {
    const limited: RuntimeDriver = {
      open: async (_options, onEvent) => {
        let state: "idle" | "running" = "idle";
        return {
          id: "conversation",
          prompt: async () => {
            state = "running";
            setTimeout(() => {
              state = "idle";
              onEvent({
                kind: "turn_ended",
                outcome: { kind: "failed", failure: "quota", reason: "You've hit your limit", resetsAt: "2026-12-06T14:00:00.000Z", limitType: "five_hour" },
              });
            }, 0);
            return { accepted: true, landed: "new_turn" };
          },
          deliverNow: async () => ({ accepted: true, landed: "running_turn" }),
          state: () => state,
          lastActivityAt: () => 0,
          unfinishedTasks: () => 0,
          usage: () => null,
          dispose: async () => {},
        };
      },
    };
    await daemon(limited);

    start();
    deliver("work");
    await untilSent("run:turn_end");

    expect(sentOf("run:turn_end")).toMatchObject([
      {
        run_id: RUN_ID,
        outcome: "error",
        error_class: "quota",
        reason: "You've hit your limit",
        resets_at: "2026-12-06T14:00:00.000Z",
        limit_type: "five_hour",
      },
    ]);
  });

  it("continues the session and uses the model the server names", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);

    start(RUN_ID, { resume: "an-earlier-session", model: "a-model" });
    deliver("go on");
    const turn = await runtime.untilTurn(1);

    expect(turn.options).toMatchObject({ resume: "an-earlier-session", model: "a-model" });
  });

  it("is refused, in words the owner can act on, when its runtime is one this daemon does not run", async () => {
    await daemon(heldTurns().driver);

    start(RUN_ID, { runtime: "gemini" });
    await untilSent("run:turn_end");

    expect(sentOf("run:turn_end")).toEqual([
      {
        type: "run:turn_end",
        run_id: RUN_ID,
        outcome: "error",
        error_class: "unsupported_runtime",
        reason: 'This daemon runs claude, codex, antigravity, pi, kimi, dsh, minimax-code, and grok, not "gemini".',
        usage: { input_new: 0, cache_read: 0, cache_write: 0, output: 0 },
      },
    ]);
  });

  it("is reported as failed to start when the same Run is started twice", async () => {
    await daemon(heldTurns().driver);

    start();
    start();
    await untilSent("run:turn_end");

    expect(sentOf("run:turn_end")).toMatchObject([{ run_id: RUN_ID, outcome: "error", error_class: "start_failed" }]);
  });

  it("is reported as failed, and stopped, when its runtime takes no input", async () => {
    const refusing: RuntimeDriver = {
      open: async () => ({
        id: "conversation",
        prompt: async () => REFUSAL,
        deliverNow: async () => REFUSAL,
        state: () => "idle",
        lastActivityAt: () => 0,
        unfinishedTasks: () => 0,
        usage: () => null,
        dispose: async () => {},
      }),
    };
    await daemon(refusing);

    start();
    deliver("hello");
    await untilSent("run:stopped");

    expect(server.frames().slice(1)).toMatchObject([
      { type: "run:turn_end", run_id: RUN_ID, outcome: "error", error_class: "runtime_refused", reason: "not signed in" },
      { type: "run:stopped", run_id: RUN_ID, reason: "failed" },
    ]);
  });
});

onThisPlatform("a Run the daemon does not have", () => {
  it("is reported as unknown when the server delivers to it", async () => {
    await daemon(heldTurns().driver);

    deliver("anyone there?");
    await untilSent("run:stopped");

    expect(sentOf("run:stopped")).toEqual([{ type: "run:stopped", run_id: RUN_ID, reason: "unknown" }]);
  });

  it("needs no answer when the server stops it", async () => {
    await daemon(heldTurns().driver);

    server.send({ type: "run:stop", run_id: RUN_ID, reason: "ended" });
    start(OTHER_RUN_ID);
    server.send({ type: "run:stop", run_id: OTHER_RUN_ID, reason: "requested" });
    await untilSent("run:stopped");

    expect(sentOf("run:stopped")).toMatchObject([{ run_id: OTHER_RUN_ID }]);
  });
});

onThisPlatform("stopping", () => {
  it.each([
    ["requested", "requested"],
    ["ended", "fenced"],
  ] as const)("a Run the server says is %s reports it as %s, with its usage", async (reason, reported) => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliver("work");
    await runtime.untilTurn(1);

    server.send({ type: "run:stop", run_id: RUN_ID, reason });
    await untilSent("run:stopped");

    expect(sentOf("run:stopped")).toEqual([
      {
        type: "run:stopped",
        run_id: RUN_ID,
        reason: reported,
        usage: expect.objectContaining({ output: expect.any(Number) }),
      },
    ]);
  });

  it("happens to every Run the server's welcome does not list, and to no other", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    start(OTHER_RUN_ID);
    deliver("work", OTHER_RUN_ID);
    await runtime.untilTurn(1);

    server.send({ type: "runner:welcome", live_run_ids: [OTHER_RUN_ID] });
    await untilSent("run:stopped");
    await sleep(100);

    expect(sentOf("run:stopped")).toMatchObject([{ run_id: RUN_ID, reason: "fenced" }]);
  });

  it("happens to a Run the welcome does not list that is still being started", async () => {
    const runtime = heldTurns();
    const { promise: loaded, resolve: finishLoading } = Promise.withResolvers<void>();
    await daemon(runtime.driver, {
      loadDriver: async () => {
        await loaded;
        return runtime.driver;
      },
    });
    start();

    server.send({ type: "runner:welcome", live_run_ids: [] });
    // The welcome has been handled by the time the daemon answers what was sent after it.
    server.send({ type: "ping" });
    await server.until(() => server.connections[0]?.pongs === 1);
    finishLoading();
    await untilSent("run:stopped");

    expect(sentOf("run:stopped")).toMatchObject([{ run_id: RUN_ID, reason: "fenced" }]);
  });

  it("a Run that does not answer a delivery ends it in time, and its Task's next Run starts only then, other Tasks' at once (T-1598)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = heldTurns();
    const answers = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<void>();
    // The first session never opens, so the delivery that opens it is never answered, nor the stop let through behind it.
    let opened = 0;
    const stuck: RuntimeDriver = {
      ...runtime.driver,
      open: async (...given) => {
        opened += 1;
        opening.resolve();
        if (opened === 1) await answers.promise;
        return runtime.driver.open(...given);
      },
    };
    /** How many processes the first Run had left as each Run started: what it started takes the grace period to end. */
    const leftAtStart: number[] = [];
    await daemon(stuck, {
      killGraceMs: 600,
      runProcess: { stopLimits: { stopMs: 500 } },
      loadDriver: async () => {
        leftAtStart.push((await findRunProcesses(RUN_ID)).length);
        return stuck;
      },
    });
    cleanups.push(async () => answers.resolve());
    start(RUN_ID, { task_ref: "T-9" });
    deliver("work");
    await opening.promise;
    const escaped = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { env: { ...process.env, PIER_RUN_ID: RUN_ID }, stdio: "ignore" });
    cleanups.push(async () => escaped.kill("SIGKILL"));
    await vi.waitFor(async () => expect(await findRunProcesses(RUN_ID)).toEqual([escaped.pid]), { timeout: 10_000 });

    server.send({ type: "run:stop", run_id: RUN_ID, reason: "requested" });
    start(OTHER_RUN_ID, { task_ref: "T-9" });
    deliver("go on", OTHER_RUN_ID);
    start(THIRD_RUN_ID, { task_ref: "T-10" });
    deliver("something else", THIRD_RUN_ID);

    expect((await runtime.untilTurn(1)).input).toContain("something else");
    expect((await runtime.untilTurn(2)).input).toContain("go on");
    expect(leftAtStart).toEqual([0, 1, 0]);
    expect(sentOf("run:stopped").map((frame) => frame.run_id)).toContain(RUN_ID);
  });

  it("the daemon tells the server first and disconnects, leaving its Runs to the next daemon, which takes them over mid-turn", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    await runtime.untilTurn(1);
    await server.until(() => sentOf("run:turn_start").length > 0 && sentOf("run:event").length > 0);

    await running.close();
    await server.until(() => server.connections[0]?.socket.readyState === 3);
    expect(server.frames().slice(1).map((frame) => frame.type)).toEqual(["run:received", "run:event", "run:turn_start", "runner:draining"]);
    expect(running.connected).toBe(false);

    const next = await daemon(runtime.driver);
    await untilSent("runner:ready", 2);
    expect(next.recoveredRunIds).toEqual([]);
    expect(sentOf("runner:ready")[1]).toMatchObject({ active_run_ids: [RUN_ID], received_through: { [RUN_ID]: 1 } });
    runtime.finishTurn();
    await untilSent("run:turn_end");
    // The turn went on where it was: not begun again, and ended once. Its start, which no welcome confirmed, is
    // told again as it was.
    expect(runtime.turns).toHaveLength(1);
    expect(new Set(sentOf("run:turn_start").map((frame) => frame.turn_seq))).toEqual(new Set([1]));
    expect(sentOf("run:turn_end")).toMatchObject([{ run_id: RUN_ID, outcome: "ok", delivered_through: 1 }]);
    expect(sentOf("run:stopped")).toEqual([]);
  });
});

/** The frames the daemon sent on its `index`th connection. */
const framesOn = (index: number): DaemonFrame[] => server.connections[index]?.frames ?? [];

onThisPlatform("a daemon that takes over from the one before (T-1138)", () => {
  it("is told of a delivery that arrived as the one before closed, which its Run received", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliverNumbered(1, "the first");
    await runtime.untilTurn(1);
    deliverNumbered(2, "the second");
    await running.close();

    await daemon(runtime.driver);
    await untilSent("runner:ready", 2);
    expect(sentOf("runner:ready")[1]).toMatchObject({ active_run_ids: [RUN_ID], received_through: { [RUN_ID]: 2 } });
    runtime.finishTurn();
    await server.until(() => sentOf("run:turn_end").some((frame) => frame.delivered_through === 2));
  });

  it("sends the end of a turn that ended while no daemon was there before it announces itself, once", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    await runtime.untilTurn(1);
    await running.close();
    runtime.finishTurn();
    await sleep(100);

    await daemon(runtime.driver);
    await untilSent("runner:ready", 2);
    // The first connection's frames were never confirmed by a welcome: kept for this daemon, and sent first.
    const types = framesOn(1).map((frame) => frame.type);
    expect(types.filter((type) => type !== "run:event")).toEqual(["run:turn_start", "run:turn_end", "runner:ready"]);
    expect(sentOf("run:turn_end")).toHaveLength(1);

    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    // The welcome has been handled by the time the daemon answers what was sent after it.
    server.send({ type: "ping" });
    await server.until(() => server.connections[1]?.pongs === 1);
    server.drop();
    await untilSent("runner:ready", 3);
    // Confirmed, they are not sent again.
    expect(framesOn(2).map((frame) => frame.type).filter((type) => type === "run:turn_end" || type === "run:turn_start")).toEqual([]);
  });

  it("ends a Run whose process stopped while no daemon was there, and sends what it left before announcing itself", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver, { runProcess: { orphanLimitMs: 200 } });
    start();
    deliverNumbered(1, "work");
    await runtime.untilTurn(1);
    await running.close();
    // No daemon for longer than the limit: the process stops its Run and leaves what it reported.
    await sleep(800);

    const next = await daemon(runtime.driver);
    await untilSent("runner:ready", 2);
    expect(next.recoveredRunIds).toEqual([RUN_ID]);
    const types = framesOn(1).map((frame) => frame.type);
    expect(types.indexOf("run:stopped")).toBeLessThan(types.indexOf("runner:ready"));
    expect(sentOf("run:stopped")).toHaveLength(1);
    expect(sentOf("runner:ready")[1]).toMatchObject({ active_run_ids: [] });
  });

  it("paired anew ends a Run that works for another runner, and sends its new server nothing of it", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    await runtime.untilTurn(1);
    await running.close();
    const sentBefore = server.frames().length;

    const next = await daemon(runtime.driver, { runnerToken: "pier_rnr_paired-anew" });
    await server.until(() => server.frames().slice(sentBefore).some((frame) => frame.type === "runner:ready"));
    // The turn's end, too, would carry what one server's agent did to another.
    runtime.finishTurn();
    await sleep(500);
    expect(server.frames().slice(sentBefore).filter((frame) => JSON.stringify(frame).includes(RUN_ID))).toEqual([]);
    expect(next.recoveredRunIds).toEqual([]);
    expect(existsSync(join(home, "runs", RUN_ID))).toBe(false);
  });

  it("of another version stops a Run it took over only once the turn has ended", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    await runtime.untilTurn(1);
    await running.close();

    await daemon(runtime.driver, { version: "1.2.4" });
    await untilSent("runner:ready", 2);
    expect(sentOf("runner:ready")[1]).toMatchObject({ active_run_ids: [RUN_ID] });
    await sleep(300);
    expect(sentOf("run:stopped")).toEqual([]);

    runtime.finishTurn();
    await untilSent("run:stopped");
    expect(sentOf("run:turn_end")).toMatchObject([{ outcome: "ok" }]);
    expect(sentOf("run:stopped")).toMatchObject([{ run_id: RUN_ID, reason: "requested" }]);
  });
});

onThisPlatform("after a lost connection", () => {
  it("the daemon says which Runs it still has", async () => {
    const running = await daemon(heldTurns().driver);
    start();
    start(OTHER_RUN_ID);
    server.send({ type: "run:stop", run_id: OTHER_RUN_ID, reason: "requested" });
    await untilSent("run:stopped");

    server.drop();
    await untilSent("runner:ready", 2);

    expect(sentOf("runner:ready")).toEqual([
      { type: "runner:ready", runner_version: "1.2.3", default_idle_stop_minutes: 60, active_run_ids: [], active_panel_run_ids: [], received_through: {}, background: [], background_ended: [], features: ["task_prs", "task_pr_watch", "run_context", "run_mcp", "fresh_session", "steer", "runtime_login", "limit_reset", "panel_run", "release_watch", "repo_pulls", "repo_items", "claude_accounts", "claude_handover", "away_runs", "exec"], protocols: [1] },
      { type: "runner:ready", runner_version: "1.2.3", default_idle_stop_minutes: 60, active_run_ids: [RUN_ID], active_panel_run_ids: [], received_through: { [RUN_ID]: 0 }, background: [], background_ended: [], features: ["task_prs", "task_pr_watch", "run_context", "run_mcp", "fresh_session", "steer", "runtime_login", "limit_reset", "panel_run", "release_watch", "repo_pulls", "repo_items", "claude_accounts", "claude_handover", "away_runs", "exec"], protocols: [1] },
    ]);
    expect(running.connected).toBe(true);
  });

  it("the daemon counts a Run still being started among those it has, so that the server does not take it for lost", async () => {
    const runtime = heldTurns();
    const { promise: loaded, resolve: finishLoading } = Promise.withResolvers<void>();
    await daemon(runtime.driver, {
      loadDriver: async () => {
        await loaded;
        return runtime.driver;
      },
    });
    cleanups.push(async () => finishLoading());
    start();
    deliverNumbered(2, "work");
    // The start has been taken in hand by the time the daemon answers what was sent after it.
    server.send({ type: "ping" });
    await server.until(() => server.connections[0]?.pongs === 1);

    server.drop();
    await untilSent("runner:ready", 2);
    expect(sentOf("runner:ready")[1]).toMatchObject({ active_run_ids: [RUN_ID], received_through: { [RUN_ID]: 2 } });

    // Once started, it is counted once.
    finishLoading();
    await runtime.untilTurn(1);
    server.drop();
    await untilSent("runner:ready", 3);
    expect(sentOf("runner:ready")[2]).toMatchObject({ active_run_ids: [RUN_ID], received_through: { [RUN_ID]: 2 } });
  });

  it("the daemon does not count a Run whose start failed", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, {
      loadDriver: () => Promise.reject(new Error("no such runtime here")),
    });
    start();
    await untilSent("run:turn_end");

    server.drop();
    await untilSent("runner:ready", 2);
    expect(sentOf("runner:ready")[1]?.active_run_ids).toEqual([]);
  });

  it("the server is told again how each Run's last turn ended and that a Run stopped, since what was sent as the connection went may not have arrived", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    start(OTHER_RUN_ID);
    deliverNumbered(2, "work");
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await untilSent("run:turn_end");
    deliverNumbered(4, "other work", OTHER_RUN_ID);
    await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:turn_end", 2);
    server.send({ type: "run:stop", run_id: OTHER_RUN_ID, reason: "requested" });
    await untilSent("run:stopped");

    server.drop();
    await untilSent("runner:ready", 2);
    expect(server.connections[1]?.frames).toMatchObject([
      { type: "run:turn_start", run_id: RUN_ID },
      { type: "run:turn_end", run_id: RUN_ID, outcome: "ok", delivered_through: 2 },
      { type: "run:turn_start", run_id: OTHER_RUN_ID },
      { type: "run:turn_end", run_id: OTHER_RUN_ID, outcome: "ok", delivered_through: 4 },
      { type: "run:stopped", run_id: OTHER_RUN_ID, reason: "requested" },
      { type: "runner:ready", active_run_ids: [RUN_ID] },
    ]);
    // Told again as it was first told: dated to when the turn ended, not to the new connection.
    const endOf = (frames: readonly DaemonFrame[] | undefined) =>
      frames?.find((frame) => frame.type === "run:turn_end" && frame.run_id === RUN_ID);
    expect(endOf(server.connections[1]?.frames)).toEqual(endOf(server.connections[0]?.frames));

    // Once the server has answered, it has them.
    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    server.send({ type: "ping" });
    await server.until(() => server.connections[1]?.pongs === 1);
    server.drop();
    await untilSent("runner:ready", 3);
    expect(server.connections[2]?.frames.map((frame) => frame.type)).toEqual(["runner:ready"]);
  });

  it("the daemon says how far each Run got in receiving the server's deliveries, so that the server knows of one that was lost", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    start(OTHER_RUN_ID);
    deliverNumbered(3, "work");
    deliverNumbered(5, "more work");
    deliver("a notice", RUN_ID, "notice", false);
    await runtime.untilTurn(1);

    server.drop();
    await untilSent("runner:ready", 2);

    const ready = sentOf("runner:ready")[1];
    // In no particular order: a Task's Run is started in order with its Task's worktrees.
    expect(ready?.active_run_ids.toSorted()).toEqual([RUN_ID, OTHER_RUN_ID].toSorted());
    expect(ready?.received_through).toEqual({ [RUN_ID]: 5, [OTHER_RUN_ID]: 0 });
  });

  it("the server hears of a turn that ended meanwhile, before the daemon announces itself again", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver, { link: { reconnectBaseMs: 300, reconnectMaxMs: 300 } });
    start();
    deliver("work");
    await runtime.untilTurn(1);

    server.drop();
    await vi.waitFor(() => expect(running.connected).toBe(false), { interval: 5 });
    runtime.finishTurn();
    await untilSent("runner:ready", 2);

    expect(server.connections[1]?.frames.map((frame) => frame.type)).toEqual(["run:turn_start", "run:turn_end", "runner:ready"]);
  });
});

/** How many times a Run was reported as at rest. */
const reports = () => sentOf("run:event").filter((frame) => frame.summary === undefined).length;

onThisPlatform("signs of life", () => {
  it("come at every interval for a Run that waits between turns", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { runHeartbeatMs: 40 });
    start();

    await untilSent("run:event", 3);

    expect(sentOf("run:event")[0]).toEqual({ type: "run:event", run_id: RUN_ID });
  });

  it("come from a Run between turns as rarely as the server asks, but soon after each turn and each new connection", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { runHeartbeatMs: 100 });
    const settled = async (count: number) => {
      await server.until(() => reports() >= count);
      await sleep(250);
      return reports();
    };
    const welcome = (idle?: number) =>
      server.send({ type: "runner:welcome", live_run_ids: [RUN_ID], ...(idle === undefined ? {} : { idle_report_ms: idle }) });
    start();
    welcome(60_000);
    const first = await settled(1);
    // One heartbeat may have come before the welcome.
    expect(first).toBeLessThanOrEqual(2);

    deliver("work");
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await untilSent("run:turn_end");
    expect(await settled(first + 1)).toBe(first + 1);
    // Also after one so short that nothing was reported of it, with the next summary held back by the throttle.
    deliver("more");
    await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:turn_end", 2);
    expect(await settled(first + 2)).toBe(first + 2);

    // Connected anew, to a server that asks for no less than every heartbeat, as one put back to an older version.
    server.drop();
    await untilSent("runner:ready", 2);
    await server.until(() => reports() >= first + 5);
    welcome();
    await server.until(() => reports() >= first + 7);
    // And to one that asks for less again.
    server.drop();
    await untilSent("runner:ready", 3);
    welcome(60_000);
    const atReturn = reports();
    const after = await settled(atReturn + 1);
    expect(after - atReturn).toBeLessThanOrEqual(2);
  });

  it("come from a Run at work only while its runtime does something", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { runHeartbeatMs: 40 });
    start();
    deliver("work");
    const turn = await runtime.untilTurn(1);
    await sleep(200);
    const whileSilent = sentOf("run:event").length;
    await sleep(200);

    // The start of the turn is one sign of life; a turn that then does nothing gives no more.
    expect(sentOf("run:event").length).toBe(whileSilent);

    turn.say("still thinking");
    await untilSent("run:event", whileSilent + 1);
    await sleep(200);
    expect(sentOf("run:event").length).toBe(whileSilent + 1);
  });

  it("stop with the Run", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { runHeartbeatMs: 40 });
    start();
    await untilSent("run:event");

    server.send({ type: "run:stop", run_id: RUN_ID, reason: "requested" });
    await untilSent("run:stopped");
    const atStop = sentOf("run:event").length;
    await sleep(200);

    expect(sentOf("run:event").length).toBe(atStop);
  });

  it("throttles rapid summary changes, cancels trailing updates when a turn ends, and merges overlapping heartbeats", async () => {
    const { promise: holdFirst, resolve: finishFirst } = Promise.withResolvers<string>();
    const { promise: holdSecond, resolve: finishSecond } = Promise.withResolvers<string>();
    const { promise: holdEnd, resolve: finishEnd } = Promise.withResolvers<void>();
    const driver = scriptedDriver(async (turn) => {
      await turn.tool("Read", JSON.stringify({ file_path: "a.ts" }), () => holdFirst);
      await turn.tool("Bash", JSON.stringify({ command: "pnpm test" }), () => holdSecond);
      await holdEnd;
      turn.say("done");
    });
    await daemon(driver, { runActivityThrottleMs: 120, runHeartbeatMs: 90 });

    start();
    deliver("work");
    await vi.waitFor(() => expect(sentOf("run:event").length).toBeGreaterThanOrEqual(1));
    // Rapid step transitions inside the throttle window coalesce into the latest summary.
    finishFirst("contents");
    await sleep(160);
    const eventsDuringTest = sentOf("run:event");
    expect(eventsDuringTest.at(-1)).toMatchObject({
      type: "run:event",
      run_id: RUN_ID,
      summary: "Running pnpm test",
      last_activity_at: expect.any(String),
    });

    // Ending the turn inside a throttle window must not emit a trailing `run:event` after `run:turn_end`.
    finishSecond("ok");
    finishEnd();
    await untilSent("run:turn_end");
    const countAtTurnEnd = sentOf("run:event").length;
    await sleep(60);
    expect(sentOf("run:event").slice(countAtTurnEnd).every((frame) => frame.summary === undefined)).toBe(true);
  });

  it("carries a silent Run's original last_activity_at across reconnect without refreshing its silent clock", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver, { runHeartbeatMs: 60, runActivityThrottleMs: 40 });
    start();
    deliver("work");
    await runtime.untilTurn(1);
    await untilSent("run:event", 1);
    const firstActivityAt = sentOf("run:event")[0]?.last_activity_at;
    expect(firstActivityAt).toEqual(expect.any(String));

    await sleep(120);
    server.drop();
    await untilSent("runner:ready", 2);

    const reconnected = sentOf("runner:ready")[1];
    expect(reconnected?.run_activities).toEqual({
      [RUN_ID]: { summary: "Thinking…", last_activity_at: firstActivityAt ?? null },
    });
    const eventsAtReconnect = sentOf("run:event").length;
    await sleep(150);
    // Still silent after reconnecting: no new `run:event` is sent to refresh its lease or timestamp.
    expect(sentOf("run:event").length).toBe(eventsAtReconnect);
  });
});

onThisPlatform("a notice", () => {
  it("is added to the turn in flight once; a second one is dropped until the agent has looked", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliver("work");
    const turn = await runtime.untilTurn(1);

    deliver("[Pier inbox notice] one", RUN_ID, "notice", false);
    deliver("[Pier inbox notice] two", RUN_ID, "notice", false);
    await vi.waitFor(() => expect(turn.steered).toEqual(["[Pier inbox notice] one"]));
    await sleep(100);

    expect(turn.steered).toEqual(["[Pier inbox notice] one"]);
    expect(sentOf("run:stopped")).toEqual([]);
  });

  it("that the runtime will not take is let go, where messages it will not take stop the Run as failed", async () => {
    // A runtime in a turn that takes nothing more into it.
    const closedTurn: RuntimeDriver = {
      open: async () => ({
        id: "conversation",
        prompt: async () => ({ accepted: true, landed: "new_turn" }),
        deliverNow: async () => REFUSAL,
        state: () => "running",
        lastActivityAt: () => 0,
        unfinishedTasks: () => 0,
        usage: () => null,
        dispose: async () => {},
      }),
    };
    await daemon(closedTurn);
    start();
    deliver("work");

    deliver("[Pier inbox notice] one", RUN_ID, "notice", false);
    start(OTHER_RUN_ID);
    server.send({ type: "run:stop", run_id: OTHER_RUN_ID, reason: "requested" });
    await untilSent("run:stopped");
    // The other Run came and went after the notice was refused, and this one is still here.
    expect(sentOf("run:stopped")).toMatchObject([{ run_id: OTHER_RUN_ID }]);

    deliver("the messages themselves");
    await untilSent("run:stopped", 2);
    expect(sentOf("run:stopped")[1]).toMatchObject({ run_id: RUN_ID, reason: "failed" });
  });
});

onThisPlatform("a closed Task's worktree", () => {
  it("is settled when the server asks, and the server is told what became of it; not while the Task is at work here", async () => {
    home = await realpath(home);
    const repo = await makeRepository(join(home, "repos", "app"));
    const { workspace } = await ensureTaskWorktree({ pierHome: home, taskRef: "T-42", path: repo, setupEnv: GIT_ENV });
    const settle: ServerFrame = { type: "workspace:settle", task_ref: "T-42", repo_path: repo, path: workspace.path };
    const runtime = heldTurns();
    await daemon(runtime.driver);

    // Its Run is here: the server gets no answer, and asks again later.
    start(RUN_ID, { task_ref: "T-42" });
    deliver("work");
    await runtime.untilTurn(1);
    server.send(settle);
    server.send({ type: "run:stop", run_id: RUN_ID, reason: "requested" });
    await untilSent("run:stopped");
    expect(sentOf("workspace:settled")).toEqual([]);

    server.send(settle);
    await untilSent("workspace:settled");

    expect(sentOf("workspace:settled")).toEqual([{ type: "workspace:settled", task_ref: "T-42", path: workspace.path, outcome: "removed" }]);
    expect(await git(repo, "branch", "--format", "%(refname:short)")).toBe("main\npier/T-42");
  });
});

const SOL = { status: "ok", models: [{ id: "gpt-6.2-sol", effort_levels: ["low", "high"], default: true }] } as const;
const ASTRA = { status: "ok", models: [{ id: "gpt-6.3-astra", effort_levels: ["low", "ultra"] }, ...SOL.models] } as const;
const SIGNED_OUT = { status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true } as const;
const codexOf = (frame: DaemonFrame | undefined) => (frame?.type === "runner:models" ? frame.runtimes.codex : undefined);
const modelsOn = (connection: number) => (server.connections[connection]?.frames ?? []).filter((frame) => frame.type === "runner:models");

/** A daemon whose codex answers from `lists` in turn (the last one for good), and whose other runtimes cannot list. */
async function listing(lists: readonly RuntimeCatalogDto[], options: Partial<DaemonOptions> = {}) {
  const runtime = heldTurns();
  let asked = 0;
  const codex: RuntimeDriver = {
    ...runtime.driver,
    listModels: async (cwd) => {
      asked += 1;
      expect(cwd).toBe(home);
      return lists[Math.min(asked, lists.length) - 1]!;
    },
  };
  await daemon(runtime.driver, {
    loadDriver: async (kind) => {
      if (kind === "antigravity") throw new Error("agy is not installed");
      return kind === "codex" ? codex : runtime.driver;
    },
    ...options,
  });
  return { asked: () => asked };
}

onThisPlatform("what the runtimes here offer", () => {
  it("is asked of each runtime once the server welcomes the daemon, and asked again on each later connection", async () => {
    const codex = await listing([SOL, ASTRA]);

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:models");
    expect(sentOf("runner:models")).toEqual([
      {
        type: "runner:models",
        runtimes: {
          claude: { status: "unavailable", reason: "It cannot list its models." },
          codex: SOL,
          antigravity: { status: "unavailable", reason: "agy is not installed" },
          pi: { status: "unavailable", reason: "It cannot list its models." },
          kimi: { status: "unavailable", reason: "It cannot list its models." },
          dsh: { status: "unavailable", reason: "It cannot list its models." },
          "minimax-code": { status: "unavailable", reason: "It cannot list its models." },
          grok: { status: "unavailable", reason: "It cannot list its models." },
        },
        claude_accounts: { directory: join(home, "runtimes", "claude"), accounts: [] },
      },
    ]);

    // A model the runtime started to offer meanwhile shows on the next connection, without a restart.
    server.drop();
    await untilSent("runner:ready", 2);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await server.until(() => modelsOn(1).length === 1);
    expect(codexOf(modelsOn(1)[0])).toEqual(ASTRA);
    expect(codex.asked()).toBe(2);
  });

  it("is asked again while connected, and sent only when it changed: a new model, or a login that came back", async () => {
    const codex = await listing([SIGNED_OUT, SIGNED_OUT, SOL, SOL, ASTRA], { runtimeModelsMs: 30 });

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await vi.waitFor(() => expect(codex.asked()).toBeGreaterThanOrEqual(6), { timeout: 3_000 });
    expect(sentOf("runner:models").map(codexOf)).toEqual([SIGNED_OUT, SOL, ASTRA]);
    expect(server.connections).toHaveLength(1);
  });

  it("is listed again for a new connection when a listing for the one before is still under way", async () => {
    const runtime = heldTurns();
    const answers: ((catalog: RuntimeCatalogDto) => void)[] = [];
    const codex: RuntimeDriver = { ...runtime.driver, listModels: () => new Promise((resolve) => answers.push(resolve)) };
    await daemon(runtime.driver, { loadDriver: async (kind) => (kind === "codex" ? codex : runtime.driver) });

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    server.drop();
    await untilSent("runner:ready", 2);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await sleep(50);
    // One listing at a time: the new connection waits for the old one's to end.
    expect(answers).toHaveLength(1);

    answers[0]!(SOL);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!(ASTRA);
    await server.until(() => modelsOn(1).length === 1);
    await sleep(50);
    // The old connection's list is not the new one's first: the new one is sent what was asked for it.
    expect(modelsOn(0)).toEqual([]);
    expect(modelsOn(1).map(codexOf)).toEqual([ASTRA]);
  });
});

describe("the start of a daemon", () => {
  it("does not wait for old transcripts to be deleted, nor does its end (T-2376)", async () => {
    vi.mocked(pruneTranscripts).mockReturnValueOnce(new Promise<void>(() => undefined));
    const started = await daemon(scriptedDriver(() => undefined));
    expect(pruneTranscripts).toHaveBeenCalledWith(home);
    await started.close();
  });

  it("says in the log how long each step took (T-2376)", async () => {
    const said = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await daemon(scriptedDriver(() => undefined));
    expect(said.mock.calls.flat().join("\n")).toMatch(/The start took \d+\.\d s \(background processes \d+\.\d s, sign-ins \d+\.\d s, 0 Runs taken over \d+\.\d s, Runs told of sign-ins \d+\.\d s\)\./);
  });
});

describe("the machine's memory and disk", () => {
  it("are read once connected and on each interval after, each failed reading sent as null", async () => {
    const runtime = scriptedDriver(() => {});
    const readings = [
      { device: "mac_mini" as const, memory: { total: 16, available: 7 }, disk: { path: "~/.pier", total: 100, used: 40, free: 60 } },
      { memory: null, disk: { path: "~/.pier", total: 100, used: 41, free: 59 } },
    ];
    const asked: string[] = [];
    await daemon(runtime, {
      machineReportMs: 30,
      readMachine: async (pierHome) => {
        asked.push(pierHome);
        return readings[Math.min(asked.length - 1, readings.length - 1)]!;
      },
    });
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:machine", 2);
    expect(sentOf("runner:machine").slice(0, 2)).toEqual(readings.map((reading) => ({ type: "runner:machine", ...reading, repositories: [] })));
    expect(asked[0]).toBe(home);

    // A new connection hears it too.
    server.drop();
    await untilSent("runner:ready", 2);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await server.until(() => server.connections[1]?.frames.some((frame) => frame.type === "runner:machine") === true);
  });

  it("come with the names of the repositories a Task can start in here, until they are listed no more", async () => {
    const app = await makeRepository(join(home, "space", "app"));
    const list = join(home, TASK_REPOS_FILE);
    await writeFile(list, JSON.stringify({ app, gone: join(home, "space", "gone") }));
    await daemon(scriptedDriver(() => {}), { machineReportMs: 30, readMachine: async () => ({ memory: null, disk: null }) });
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilSent("runner:machine");
    expect(sentOf("runner:machine")[0]).toEqual({ type: "runner:machine", memory: null, disk: null, repositories: ["app"] });
    expect(parseWith(daemonFrameSchema, sentOf("runner:machine")[0])).toEqual({ ok: true, value: sentOf("runner:machine")[0] });

    await rm(list);
    await server.until(() => sentOf("runner:machine").at(-1)?.repositories?.length === 0);
  });
});

describe("an agent's memory between its turns", () => {
  it("is given to the server on each connection, with no Run of the agent here", async () => {
    await mkdir(join(home, "memory", "linus.git"), { recursive: true });
    await mkdir(join(home, "agents", "linus"), { recursive: true });
    const given: string[] = [];
    const reported = changes();
    await daemon(scriptedDriver(() => {}), {
      openMemory: ({ handle, directory }) => ({
        ...fileMemory(directory),
        giveRecorded: async () => {
          given.push(handle);
          reported.notify();
        },
      }),
    });
    expect(given).toEqual([]);

    server.send({ type: "runner:welcome", live_run_ids: [] });
    await reported.until(() => given.length === 1);
    server.drop();
    await untilSent("runner:ready", 2);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await reported.until(() => given.length === 2);
    expect(given).toEqual(["linus", "linus"]);
  });

  onThisPlatform("away from its own computer", () => {
    it("is read before a Run starts, which ends with the reason when it cannot be", async () => {
      const runtime = heldTurns();
      await daemon(runtime.driver, {
        openMemory: ({ directory }) => ({ ...fileMemory(directory), takeIn: () => Promise.reject(new Error("git fetch: no answer")) }),
      });

      start(RUN_ID, { task_ref: "T-42", repo: "app", away: true });
      deliver("fix the clock");
      await untilSent("run:turn_end");

      expect(sentOf("run:turn_end")).toMatchObject([
        { run_id: RUN_ID, outcome: "error", error_class: "start_failed", reason: expect.stringContaining("the agent's memory could not be read from the server (git fetch: no answer)") },
      ]);
      expect(runtime.turns).toHaveLength(0);
    });
  });
});

describe("what a runtime offers, as the daemon sends it", () => {
  it("fits the server's limits, so that one runtime's long error or odd entry does not get the others refused", () => {
    const failed = fitted({ status: "unavailable", reason: "x".repeat(5_000) });
    const many = fitted({
      status: "ok",
      models: [
        { id: "m".repeat(300) },
        ...Array.from({ length: 250 }, (_, i) => ({ id: `model-${i}`, effort_levels: ["low", "e".repeat(60), "high"], default_effort: "e".repeat(60) })),
      ],
    });
    const frame = { type: "runner:models", runtimes: { claude: failed, codex: many } };

    expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
    expect(many.status === "ok" && many.models[0]).toEqual({ id: "model-0", effort_levels: ["low", "high"] });
    // Untrimmed, the server refuses the whole frame.
    expect(parseWith(daemonFrameSchema, { ...frame, runtimes: { claude: { status: "unavailable", reason: "x".repeat(5_000) } } }).ok).toBe(false);
  });

  it("tells one that only needs a sign-in from one that is not there, and the server keeps that", () => {
    const frame = { type: "runner:models", runtimes: { grok: fitted(SIGNED_OUT), kimi: fitted({ status: "unavailable", reason: "It is not installed on this computer." }) } };

    expect(frame.runtimes).toEqual({ grok: SIGNED_OUT, kimi: { status: "unavailable", reason: "It is not installed on this computer." } });
    expect(parseWith(daemonFrameSchema, frame)).toEqual({ ok: true, value: frame });
  });

  it("leaves out codex's persistent effort, which a Pier Run does not run", () => {
    const listed = fitted({
      status: "ok",
      models: [
        { id: "gpt-6.3-astra", effort_levels: ["low", "medium", "ultra", "persistent"], default_effort: "medium" },
        { id: "someday", effort_levels: ["persistent"], default_effort: "persistent" },
      ],
    });
    expect(listed).toEqual({
      status: "ok",
      models: [
        { id: "gpt-6.3-astra", effort_levels: ["low", "medium", "ultra"], default_effort: "medium" },
        { id: "someday", effort_levels: [] },
      ],
    });
  });

  it("offers a runtime's own default effort as Pier's one Default", () => {
    // MiniMax Code 0.8.8 as OAR 0.151.0 lists it: M3.1-Flash takes `default`, M4 does not.
    const listed = fitted({
      status: "ok",
      models: [
        { id: "minimax/MiniMax-M4", display_name: "M4", effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "max" },
        {
          id: "minimax/MiniMax-M3.1-Flash",
          display_name: "M3.1-Flash",
          effort_levels: ["default", "low", "medium", "high", "xhigh", "max"],
          default_effort: "default",
          default: true,
        },
      ],
    });
    expect(listed).toEqual({
      status: "ok",
      models: [
        { id: "minimax/MiniMax-M4", display_name: "M4", effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "max" },
        { id: "minimax/MiniMax-M3.1-Flash", display_name: "M3.1-Flash", effort_levels: ["low", "medium", "high", "xhigh", "max"], default: true },
      ],
    });
  });

  it("says which runtimes can answer a side question", () => {
    expect(fitted({ status: "ok", models: [], side_question: true })).toEqual({ status: "ok", models: [], side_question: true });
    expect(fitted({ status: "ok", models: [] })).toEqual({ status: "ok", models: [] });
  });
});

onThisPlatform("a side question the server asks", () => {
  it("is answered from the Run's conversation, with what it spent, and without a turn of the Run's", async () => {
    const asked: string[] = [];
    const driver: RuntimeDriver = {
      ...scriptedDriver(() => undefined),
      sideQuestion: async ({ question }) => {
        asked.push(question);
        return { ok: true, answer: "Waiting for CI.", usage: { input: 402, cacheRead: 300, cacheWrite: 100, output: 7 } };
      },
    };
    await daemon(driver);
    start();
    deliver("the first delivery");
    await untilSent("run:turn_end");

    server.send({ type: "run:side_question", request_id: "q-1", run_id: RUN_ID, question: "What are you doing?" });
    await untilSent("run:side_answer");

    expect(asked).toEqual(["What are you doing?"]);
    expect(sentOf("run:side_answer")).toEqual([
      {
        type: "run:side_answer",
        request_id: "q-1",
        outcome: "answered",
        answer: "Waiting for CI.",
        truncated: false,
        usage: { input_new: 2, cache_read: 300, cache_write: 100, output: 7, input: 402 },
      },
    ]);
    expect(sentOf("run:turn_start")).toHaveLength(1);
  });

  it("is sent again after a lost connection, since what was sent as the connection went may not have arrived", async () => {
    await daemon(scriptedDriver(() => undefined));
    server.send({ type: "run:side_question", request_id: "q-3", run_id: OTHER_RUN_ID, question: "Hi?" });
    await untilSent("run:side_answer");

    server.drop();
    await untilSent("runner:ready", 2);
    expect(server.connections[1]?.frames).toMatchObject([
      { type: "run:side_answer", request_id: "q-3", outcome: "not_running" },
      { type: "runner:ready" },
    ]);
  });

  it("says why there is no answer for a Run that is not here", async () => {
    await daemon(scriptedDriver(() => undefined));
    server.send({ type: "run:side_question", request_id: "q-2", run_id: OTHER_RUN_ID, question: "Hi?" });
    await untilSent("run:side_answer");

    expect(sentOf("run:side_answer")).toEqual([
      { type: "run:side_answer", request_id: "q-2", outcome: "not_running", reason: "The Run is not running on this computer." },
    ]);
    expect(parseWith(daemonFrameSchema, sentOf("run:side_answer")[0]).ok).toBe(true);
  });
});

describe("a runtime's account usage, when the server asks", () => {
  const usage = { status: "available", rate_limited: false, windows: [{ label: "Codex · 1 week", used_ratio: 0.5 }] } as const;

  it("is read once for requests that come while it is being read, and each request is answered", async () => {
    const releases: (() => void)[] = [];
    const release = (): void => releases.shift()?.();
    const reads: number[] = [];
    await daemon({
      ...scriptedDriver(() => undefined),
      accountUsage: async ({ timeoutMs }) => {
        reads.push(timeoutMs);
        await new Promise<void>((resolve) => releases.push(resolve));
        return usage;
      },
    });

    server.send({ type: "runtime:usage_request", request_id: "u-1", runtime: "codex" });
    server.send({ type: "runtime:usage_request", request_id: "u-2", runtime: "codex" });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    release();
    await untilSent("runtime:usage", 2);

    expect(reads).toEqual([20_000]);
    expect(sentOf("runtime:usage")).toEqual([
      { type: "runtime:usage", request_id: "u-1", runtime: "codex", usage },
      { type: "runtime:usage", request_id: "u-2", runtime: "codex", usage },
    ]);
    expect(parseWith(daemonFrameSchema, sentOf("runtime:usage")[0]).ok).toBe(true);

    // Read again once the last read is over.
    server.send({ type: "runtime:usage_request", request_id: "u-3", runtime: "codex" });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    release();
    await untilSent("runtime:usage", 3);
  });

  it("says why there is none for a runtime that cannot say, or one this daemon does not run", async () => {
    await daemon(scriptedDriver(() => undefined));
    server.send({ type: "runtime:usage_request", request_id: "u-4", runtime: "claude" });
    server.send({ type: "runtime:usage_request", request_id: "u-5", runtime: "opencode" });
    await untilSent("runtime:usage", 2);

    expect(sentOf("runtime:usage")).toEqual(
      expect.arrayContaining([
        { type: "runtime:usage", request_id: "u-4", runtime: "claude", usage: { status: "unsupported", reason: "It cannot report its usage." } },
        {
          type: "runtime:usage",
          request_id: "u-5",
          runtime: "opencode",
          usage: { status: "unavailable", reason: 'This daemon runs claude, codex, antigravity, pi, kimi, dsh, minimax-code, and grok, not "opencode".' },
        },
      ]),
    );
  });
});

describe("a limit reset, when the server asks to spend one", () => {
  it("is spent under the attempt's key, and the outcome is sent again after a lost connection", async () => {
    const asked: unknown[] = [];
    await daemon({
      ...scriptedDriver(() => undefined),
      redeemLimitReset: async (options) => {
        asked.push(options);
        return { outcome: "reset" };
      },
    });

    server.send({ type: "runtime:limit_reset", request_id: "r-1", runtime: "codex", idempotency_key: "key-1", reset_id: "credit-1" });
    await untilSent("runtime:limit_reset_result");

    expect(asked).toEqual([{ idempotencyKey: "key-1", resetId: "credit-1", timeoutMs: 30_000 }]);
    expect(sentOf("runtime:limit_reset_result")).toEqual([{ type: "runtime:limit_reset_result", request_id: "r-1", runtime: "codex", outcome: "reset" }]);

    server.drop();
    await untilSent("runner:ready", 2);
    expect(server.connections[1]?.frames).toMatchObject([{ type: "runtime:limit_reset_result", request_id: "r-1", outcome: "reset" }, { type: "runner:ready" }]);
  });

  it("is spent one at a time for one runtime", async () => {
    let inFlight = 0;
    let most = 0;
    await daemon({
      ...scriptedDriver(() => undefined),
      redeemLimitReset: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await sleep(30);
        inFlight -= 1;
        return { outcome: "nothing_to_reset" };
      },
    });

    server.send({ type: "runtime:limit_reset", request_id: "r-2", runtime: "codex", idempotency_key: "key-2" });
    server.send({ type: "runtime:limit_reset", request_id: "r-3", runtime: "codex", idempotency_key: "key-3" });
    await untilSent("runtime:limit_reset_result", 2);

    expect(most).toBe(1);
  });

  it("is not spent where Pier spends none, and nothing is tried", async () => {
    await daemon(scriptedDriver(() => undefined));
    server.send({ type: "runtime:limit_reset", request_id: "r-4", runtime: "claude", idempotency_key: "key-4" });
    await untilSent("runtime:limit_reset_result");

    expect(sentOf("runtime:limit_reset_result")).toEqual([
      { type: "runtime:limit_reset_result", request_id: "r-4", runtime: "claude", outcome: "unsupported", reason: "Pier does not spend this runtime's limit resets." },
    ]);
  });
});

describe("a Task's pull requests", () => {
  it("are read when the server asks and answered under its request, also when reading them fails", async () => {
    const asked: unknown[] = [];
    let fail = false;
    await daemon(scriptedDriver(() => undefined), {
      readPrs: async (request) => {
        asked.push(request);
        if (fail) throw new Error("gh vanished");
        return { open_prs: [] };
      },
    });
    const request = { type: "task:prs_request", task_ref: "T-12", workspaces: [{ repo_path: "/repo", branch: "pier/T-12" }], links: [] } as const;
    server.send({ ...request, request_id: "p-1" });
    await untilSent("task:prs", 1);
    fail = true;
    server.send({ ...request, request_id: "p-2" });
    await untilSent("task:prs", 2);

    expect(asked).toEqual([
      { ...request, request_id: "p-1" },
      { ...request, request_id: "p-2" },
    ]);
    expect(sentOf("task:prs")).toEqual([
      { type: "task:prs", request_id: "p-1", open_prs: [] },
      { type: "task:prs", request_id: "p-2", open_prs: [], error: "gh vanished" },
    ]);
  });

  it("are watched when the server asks, each Task answered, and a fault answers them all", async () => {
    let fail = false;
    await daemon(scriptedDriver(() => undefined), {
      watchPrs: async (request) => {
        if (fail) throw new Error("gh vanished");
        return request.tasks.map((task) => ({ task_ref: task.task_ref, prs: [] }));
      },
    });
    const tasks = [
      { task_ref: "T-12", since: "2026-12-10T00:00:00.000Z", workspaces: [{ repo_path: "/repo", branch: "pier/T-12" }] },
      { task_ref: "T-13", since: "2026-12-10T00:00:00.000Z", workspaces: [{ repo_path: "/repo", branch: "pier/T-13" }] },
    ];
    server.send({ type: "task:pr_watch_request", request_id: "w-1", tasks });
    await untilSent("task:pr_watch", 1);
    fail = true;
    server.send({ type: "task:pr_watch_request", request_id: "w-2", tasks });
    await untilSent("task:pr_watch", 2);
    expect(sentOf("task:pr_watch")).toEqual([
      { type: "task:pr_watch", request_id: "w-1", tasks: [{ task_ref: "T-12", prs: [] }, { task_ref: "T-13", prs: [] }] },
      {
        type: "task:pr_watch",
        request_id: "w-2",
        tasks: [
          { task_ref: "T-12", prs: [], error: "gh vanished" },
          { task_ref: "T-13", prs: [], error: "gh vanished" },
        ],
      },
    ]);
  });
});

const PAUSE = { id: "upgrade-1", by: "upgrade", reason: "to 0.2.0", since: "2026-12-07T12:00:00.000Z" } as const;
/** Waits until the record the daemon writes for `pier daemon upgrade` says what `holds` looks for. */
async function untilStanding(holds: (status: DrainStatus | undefined) => boolean): Promise<DrainStatus | undefined> {
  for (let tries = 0; tries < 200; tries += 1) {
    const status = await readDrainStatus(home);
    if (holds(status)) return status;
    await sleep(25);
  }
  throw new Error(`runner/drain.json never came to that: ${JSON.stringify(await readDrainStatus(home))}`);
}


onThisPlatform("a daemon whose runner is paused", () => {
  it("is quiet for an upgrade once it has handed on what it was given, while a turn runs on, and stops no Run; resumed, it says nothing more", async () => {
    const runtime = heldTurns();
    const running = await daemon(runtime.driver);
    start();
    deliver("the first delivery");
    await runtime.untilTurn(1);

    server.send({ type: "runner:paused", pause: PAUSE });
    // The Run goes on in a process of its own, which the next daemon takes over (T-1138): quiet once the delivery
    // is handed on, and not named as busy, since nothing waits for it (T-1319).
    const standing = await untilStanding((status) => status?.quiet === true);
    expect(standing).toMatchObject({
      pause_id: "upgrade-1",
      pid: process.pid,
      quiet: true,
      keeps_runs: true,
      busy: [],
      in_flight: { frames: 0, side_questions: 0, limit_resets: 0, settles: 0 },
    });
    expect(standing?.released).toBeUndefined();
    expect(running.pause?.id).toBe("upgrade-1");
    expect(running.quiet()).toBe(true);
    // The server is told too, so that a person sees what the computer waits for: nothing.
    await server.until(() => sentOf("runner:drain").some((frame) => frame.quiet));
    expect(sentOf("runner:drain").filter((frame) => frame.busy.length > 0)).toEqual([]);
    expect(sentOf("runner:drain").find((frame) => frame.quiet)).toEqual({ type: "runner:drain", pause_id: "upgrade-1", busy: [], quiet: true });

    runtime.finishTurn();
    await untilSent("run:turn_end");
    await sleep(1_200);
    expect(sentOf("run:stopped")).toEqual([]);
    expect(running.connected).toBe(true);
    await server.until(() => sentOf("runner:drain").some((frame) => frame.busy.length === 0 && frame.quiet));

    server.send({ type: "runner:resumed" });
    await untilStanding((status) => status === undefined);
    expect(running.pause).toBeUndefined();

    // Resumed, the next message starts a new Run, which works as any.
    start(OTHER_RUN_ID, { resume: "session-1" });
    deliver("after the upgrade", OTHER_RUN_ID);
    const next = await runtime.untilTurn(2);
    expect(next.input).toContain("after the upgrade");
    runtime.finishTurn();
    await server.until(() => sentOf("run:turn_end").some((frame) => frame.run_id === OTHER_RUN_ID));
  });

  it("waits for its Runs and names them when an owner paused it, and leaves them be", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliver("the first delivery");
    await runtime.untilTurn(1);
    server.send({ type: "runner:paused", pause: { ...PAUSE, id: "owner-1", by: "owner" } });
    // The same turn an upgrade's pause does not wait for (above) keeps an owner's from coming to rest, and is named.
    expect(await untilStanding((status) => status?.busy.length === 1)).toMatchObject({ quiet: false, busy: [{ run_id: RUN_ID, agent: "scout", task: null }] });
    await server.until(() => sentOf("runner:drain").some((frame) => frame.busy.length === 1));
    expect(sentOf("runner:drain").find((frame) => frame.busy.length === 1)).toEqual({ type: "runner:drain", pause_id: "owner-1", busy: [{ run_id: RUN_ID, why: expect.stringMatching(/^(turn|input)$/) }], quiet: false });
    runtime.finishTurn();
    await untilSent("run:turn_end");
    await untilStanding((status) => status?.quiet === true);
    await sleep(1_500);
    expect(await readDrainStatus(home)).toMatchObject({ quiet: true, keeps_runs: true });
    expect(sentOf("run:stopped")).toEqual([]);
  });

  it("begins no turn of its own to tidy memory while paused, and does once resumed", async () => {
    const runtime = heldTurns();
    let asked = 0;
    await daemon(runtime.driver, {
      memoryTidyRestMs: 20,
      openMemory: ({ directory }) => ({
        ...fileMemory(directory),
        takeMaintenance: async () => {
          asked += 1;
          return { text: "<memory-reminder>tidy it</memory-reminder>", settle: async () => {} };
        },
      }),
    });
    server.send({ type: "runner:paused", pause: PAUSE });
    await untilStanding((status) => status !== undefined);
    start();
    deliver("the first delivery");
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await untilSent("run:turn_end");
    await sleep(150);
    expect(asked).toBe(0);
    await untilStanding((status) => status?.quiet === true);

    server.send({ type: "runner:resumed" });
    // The rest that ended the turn has run out; the next one is counted from a turn's end, which a delivery gives.
    deliver("the second delivery");
    await runtime.untilTurn(2);
    runtime.finishTurn();
    const tidying = await runtime.untilTurn(3);
    expect(tidying.input).toBe("<memory-reminder>tidy it</memory-reminder>");
    runtime.finishTurn();
  });

  it("drains again when a reconnect's welcome says it is paused, and takes work when one says it is not", async () => {
    const running = await daemon(scriptedDriver(() => undefined));
    server.drop();
    await server.until(() => server.connections.length >= 2 && sentOf("runner:ready").length >= 2);
    server.send({ type: "runner:welcome", live_run_ids: [], pause: PAUSE });
    await untilStanding((status) => status?.pause_id === "upgrade-1" && status.quiet);
    expect(running.pause?.id).toBe("upgrade-1");

    // The pause was lifted while the daemon was away: the next welcome says no pause.
    server.drop();
    await server.until(() => server.connections.length >= 3 && sentOf("runner:ready").length >= 3);
    server.send({ type: "runner:welcome", live_run_ids: [] });
    await untilStanding((status) => status === undefined);
    expect(running.pause).toBeUndefined();
  });

  it("removes what it said for the upgrade when it closes", async () => {
    const running = await daemon(scriptedDriver(() => undefined));
    server.send({ type: "runner:paused", pause: PAUSE });
    await untilStanding((status) => status !== undefined);
    await running.close();
    expect(await readDrainStatus(home)).toBeUndefined();
  });
});

const markPath = (): string => join(home, "runner", "login-codex.json");
const kept = (name: string): Promise<string> => readFile(join(home, name), "utf8").catch(() => "");
const askLogin = (login_id: string): void => server.send({ type: "runtime:login_request", login_id, runtime: "codex", action: "start" });
const loginsSaid = (): string[] => sentOf("runtime:login").map(({ login_id, status }) => `${login_id} ${status}`);

/** What a daemon that was killed left: the mark of L1, and what it had still to send. */
const killed = async (...frames: DaemonFrame[]): Promise<void> => {
  const runner = runnerDigest("pier_rnr_the-daemons-own");
  await mkdir(join(home, "runner"), { recursive: true });
  await writeFile(markPath(), JSON.stringify({ runner, login_id: "L1" }));
  await writeFile(join(home, "outbox.json"), JSON.stringify({ runner, frames: frames.map((frame) => ({ frame, repeatAs: "runtime_login L1" })) }));
};

onThisPlatform("signing Codex in by a code, when the server asks for the owner (T-2265)", () => {
  const LINK = "https://auth.openai.com/codex/device";
  const CODE = "WXYZ-12345";

  /** A runtime whose turns stay open, and whose sign-ins give the code at once and end as the test says. */
  function codex(extra: Partial<RuntimeDriver> = {}) {
    const runtime = heldTurns();
    const signIns: { readonly signal: AbortSignal; answer(answer: SignInAnswer): void }[] = [];
    const driver: RuntimeDriver = {
      ...runtime.driver,
      signIn: ({ signal, onCode }) =>
        new Promise((resolve) => {
          signIns.push({ signal, answer: resolve });
          signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }));
          onCode({ verificationUrl: LINK, userCode: CODE });
        }),
      ...extra,
    };
    return { runtime, driver, signIns };
  }

  it("shows the code while turns go on, and says it is signed in before the turn of a session on the old account ends", async () => {
    const said = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    let asked = 0;
    const { runtime, driver, signIns } = codex({ listModels: async () => ((asked += 1), { status: "unavailable", reason: "none here" }) as never });
    await daemon(driver);
    expect(sentOf("runner:ready")[0]?.features).toContain("runtime_login");
    start(RUN_ID, { runtime: "codex" });
    deliver("work on this");
    await runtime.untilTurn(1);

    askLogin("L1");
    await untilSent("runtime:login");
    expect(sentOf("runtime:login")).toMatchObject([{ login_id: "L1", runtime: "codex", status: "waiting", verification_url: LINK, user_code: CODE }]);
    // A server that restarted hears of it again.
    server.drop();
    await untilSent("runner:ready", 2);
    server.send({ type: "runner:welcome", live_run_ids: [RUN_ID] });
    await untilSent("runtime:login", 2);
    expect(loginsSaid()).toEqual(["L1 waiting", "L1 waiting"]);
    await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
    const before = asked;

    // No reset, which would be of an account nobody can name now.
    server.send({ type: "runtime:limit_reset", request_id: "r-1", runtime: "codex", idempotency_key: "key-1" });
    await untilSent("runtime:limit_reset_result");
    expect(sentOf("runtime:limit_reset_result")).toMatchObject([{ outcome: "not_attempted", reason: expect.stringContaining("signed in") }]);
    const onDisk = `${await kept("outbox.json")}${await readFile(markPath(), "utf8")}`;

    signIns[0]?.answer({ outcome: "signed_in", email: "bob@example.com", plan: "plus" });
    await untilSent("runtime:login", 3);
    runtime.finishTurn();
    await untilSent("run:turn_end");
    expect(sentOf("runtime:login").at(-1)).toEqual({ type: "runtime:login", login_id: "L1", runtime: "codex", status: "signed_in", email: "bob@example.com", plan: "plus" });
    expect(sentOf("run:turn_end")).toMatchObject([{ run_id: RUN_ID, outcome: "ok", account_switched: true }]);
    const order = server.frames().filter(({ type }) => type === "runtime:login" || type === "run:turn_end").map(({ type }) => type);
    expect(order.at(-1)).toBe("run:turn_end");
    await vi.waitFor(() => expect(asked).toBeGreaterThan(before));
    await vi.waitFor(() => expect(existsSync(markPath())).toBe(false));

    // Neither the link nor the code went anywhere but to the server.
    for (const text of [onDisk, await kept("outbox.json"), JSON.stringify(said.flatMap((each) => each.mock.calls))]) {
      expect(text).not.toContain(CODE);
      expect(text).not.toContain(LINK);
    }
    for (const frame of server.frames()) expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
  });

  it("sends the ends of several again after a lost connection in the order they ended, before it announces itself", async () => {
    const { driver, signIns } = codex();
    await daemon(driver);
    askLogin("L1");
    await untilSent("runtime:login");
    signIns[0]?.answer({ outcome: "cancelled" });
    await untilSent("runtime:login", 2);
    askLogin("L2");
    await untilSent("runtime:login", 3);
    signIns[1]?.answer({ outcome: "signed_in" });
    await untilSent("runtime:login", 4);

    server.drop();
    await untilSent("runner:ready", 2);
    const again = server.connections[1]?.frames.map((frame) => (frame.type === "runtime:login" ? `${frame.login_id} ${frame.status}` : frame.type)) ?? [];
    expect(again.slice(0, again.indexOf("runner:ready"))).toEqual(["L1 cancelled", "L2 signed_in"]);
  });

  it("lets an upgrade go on while it waits for the owner, but not while its end is being seen to", async () => {
    const opening = Promise.withResolvers<void>();
    const letOpen = Promise.withResolvers<void>();
    const held = codex();
    const running = await daemon({
      ...held.driver,
      open: async (...given) => {
        opening.resolve();
        await letOpen.promise;
        return held.runtime.driver.open(...given);
      },
    });
    // Also when an assertion fails: the daemon waits for it to close.
    cleanups.push(async () => letOpen.resolve());
    askLogin("L1");
    await untilSent("runtime:login");
    server.send({ type: "runner:paused", pause: PAUSE });
    expect(await untilStanding((status) => status?.quiet === true)).toMatchObject({ in_flight: { accounts: 0 } });

    server.send({ type: "runner:resumed" });
    await untilStanding((status) => status === undefined);
    start(RUN_ID, { runtime: "codex" });
    deliver("work on this");
    await opening.promise;
    server.send({ type: "runner:paused", pause: PAUSE });
    // The session being opened has to be let through first.
    held.signIns[0]?.answer({ outcome: "signed_in" });
    expect(await untilStanding((status) => status?.in_flight.accounts === 1)).toMatchObject({ quiet: false });
    expect(running.quiet()).toBe(false);
    expect(loginsSaid()).toEqual(["L1 waiting"]);
    letOpen.resolve();
    await untilSent("runtime:login", 2);
    await untilStanding((status) => status?.in_flight.accounts === 0);
    await held.runtime.untilTurn(1);
    held.runtime.finishTurn();
  });

  it("cancels it when it closes, and says so before it goes", async () => {
    const { driver, signIns } = codex();
    const running = await daemon(driver);
    askLogin("L1");
    await untilSent("runtime:login");
    await running.close();
    expect(signIns[0]?.signal.aborted).toBe(true);
    expect(loginsSaid()).toEqual(["L1 waiting", "L1 cancelled"]);
    expect(existsSync(markPath())).toBe(false);
  });

  it("says that nobody knows how one ended that a killed daemon had given a code for", async () => {
    await killed();
    await daemon(codex().driver);
    await untilSent("runtime:login");
    expect(sentOf("runtime:login")).toMatchObject([{ login_id: "L1", status: "unknown", reason: expect.stringContaining("stopped before") }]);
    await vi.waitFor(() => expect(existsSync(markPath())).toBe(false));
  });

  it("leaves the report of the end as it is when the daemon was killed between keeping it and removing the mark", async () => {
    await killed({ type: "runtime:login", login_id: "L1", runtime: "codex", status: "signed_in", email: "bob@example.com" });
    await daemon(codex().driver);
    await untilSent("runtime:login");
    await vi.waitFor(() => expect(existsSync(markPath())).toBe(false));
    // Once more to the server's next connection, where the first was not answered: still the same.
    server.drop();
    await untilSent("runner:ready", 2);
    expect(new Set(loginsSaid())).toEqual(new Set(["L1 signed_in"]));
  });
});

/** The server steers a line into the Run's turn (T-1462). */
const steerInto = (steerId: string, runId = RUN_ID): void =>
  server.send({ type: "run:deliver", run_id: runId, mode: "steer", steer_id: steerId, urgent: true, text: "T-7 先别合", seen: [] });

onThisPlatform("a steer (T-1462)", () => {
  const STEER = "5e000000-0000-4000-8000-0000000000d1";
  const LATER = "5e000000-0000-4000-8000-0000000000d2";

  it("goes into the turn in flight, whose end names it; at rest it is refused, and no turn begins", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    const turn = await runtime.untilTurn(1);
    steerInto(STEER);
    await vi.waitFor(() => expect(turn.steered).toEqual(["T-7 先别合"]));
    runtime.finishTurn();
    await untilSent("run:turn_end");
    expect(sentOf("run:turn_end")[0]).toMatchObject({ outcome: "ok", delivered_through: 1, steered: [STEER] });

    steerInto(LATER);
    await untilSent("run:steer_refused");
    expect(sentOf("run:steer_refused")).toEqual([{ type: "run:steer_refused", run_id: RUN_ID, steer_id: LATER }]);
    expect(runtime.turns).toHaveLength(1);
    expect(sentOf("run:stopped")).toEqual([]);
    for (const frame of server.frames()) expect(parseWith(daemonFrameSchema, frame).ok).toBe(true);
  });

  it("for a Run that is not here is answered as any delivery is: the Run is unknown", async () => {
    await daemon(heldTurns().driver);
    steerInto(STEER, OTHER_RUN_ID);
    await untilSent("run:stopped");
    expect(sentOf("run:stopped")).toEqual([{ type: "run:stopped", run_id: OTHER_RUN_ID, reason: "unknown" }]);
  });

  it("is named by a turn's end that the next turn's end does not take the place of, until a server has it", async () => {
    const runtime = heldTurns();
    await daemon(runtime.driver);
    start();
    deliverNumbered(1, "work");
    const turn = await runtime.untilTurn(1);
    steerInto(STEER);
    await vi.waitFor(() => expect(turn.steered).toHaveLength(1));
    runtime.finishTurn();
    await untilSent("run:turn_end");
    deliverNumbered(2, "more");
    await runtime.untilTurn(2);
    runtime.finishTurn();
    await untilSent("run:turn_end", 2);

    server.drop();
    await untilSent("runner:ready", 2);
    const replayed = (server.connections[1]?.frames ?? []).flatMap((frame) => (frame.type === "run:turn_end" ? [frame] : []));
    expect(replayed.map((frame) => [frame.delivered_through, frame.steered ?? []])).toEqual([
      [1, [STEER]],
      [2, []],
    ]);
  });
});
