import { spawn } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SEEN_UP_TO_SEQ_HEADER, SIDE_QUESTION_LIMITS } from "@pier/shared/protocol";

import type { InputResult, OpenSessionOptions, RuntimeDriver, RuntimeEvent, SessionState, SideAnswer, SideQuestionOptions } from "../runtime/runtimeSession.ts";
import { heldTurns, scriptedDriver, type ScriptedTurn } from "../runtime/testing.ts";
import { startBackgroundProcesses } from "../background/backgroundProcesses.ts";
import { fileMemory } from "../memory/agentMemory.ts";
import { pierVersions } from "../release/pierVersions.ts";
import { authorizationOf, changes } from "../testing.ts";
import { ensureTaskWorktree } from "../workspaces/taskWorktree.ts";
import { commitFile, git, makeRepository } from "../workspaces/testing.ts";
import { endRunsInThisProcess, runInThisProcess } from "./host/launchRunProcess.ts";
import { unsentPath } from "./host/unsent.ts";
import { startRunProcesses, type RunProcessesOptions } from "./host/runProcesses.ts";
import { findRunProcesses } from "./processSweep.ts";
import { IDLE_LIMIT_MS, SIDE_QUESTIONS_AT_ONCE, startRunSupervisor, type RunEvent, type RunSpec } from "./runSupervisor.ts";
import { pierSystemPrompt } from "./systemPrompt.ts";

const RUN_ID = "5e000000-0000-4000-8000-0000000000b1";
const OTHER_RUN_ID = "5e000000-0000-4000-8000-0000000000b2";
const THIRD_RUN_ID = "5e000000-0000-4000-8000-0000000000b3";
const CONVERSATION = "c0000000-0000-4000-8000-000000000000";
const MESSAGES = "/api/conversations/%23general/messages";

const onThisPlatform = describe.runIf(process.platform === "linux" || process.platform === "darwin");

let home: string;
let workspace: string;
const cleanups: (() => Promise<unknown>)[] = [];
const spawned: number[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-supervisor-home-"));
  workspace = await mkdtemp(join(tmpdir(), "pier-supervisor-work-"));
  await writeFile(join(workspace, "MEMORY.md"), "- The owner prefers short answers.\n");
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  // A daemon that closes leaves its Runs running for the next one (T-1138).
  await endRunsInThisProcess();
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, as it should be.
    }
  }
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

/** A stand-in for the Pier server that answers every request the same way, and notes the headers of each in `received`. */
async function fakeServer(answer: { status: number; body: unknown }, received: IncomingHttpHeaders[] = []): Promise<string> {
  const server = createServer((request, response) => {
    received.push(request.headers);
    request.resume();
    request.on("end", () => {
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const PAGE = {
  status: 200,
  body: {
    conversation: { id: CONVERSATION, kind: "channel", name: "general", target: "#general" },
    messages: [],
    last_seq: 0,
    last_read_seq: 0,
  },
};
const FENCED = { status: 409, body: { error: { code: "LEASE_FENCED", message: "This Run is no longer live." } } };

const RUNNER_TOKEN = "pier_rnr_the-daemons-own";

/**
 * The machine's Runs as the daemon runs them: its side (`startRunProcesses`), each Run's process and the connection
 * between the two. Only the processes are not of their own: they run in this one, for the scripted runtimes.
 */
async function supervisor(driver: RuntimeDriver, options: Partial<RunProcessesOptions> = {}) {
  const events: { runId: string; event: RunEvent }[] = [];
  /** The Runs whose turns began, a Run for each turn, in order. */
  const began: string[] = [];
  const reported = changes();
  const serverUrl = options.serverUrl ?? (await fakeServer(PAGE));
  const supervising = await startRunProcesses({
    serverUrl,
    runnerToken: RUNNER_TOKEN,
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "test",
    versions: pierVersions({ serverUrl, runnerToken: RUNNER_TOKEN, daemon: { version: "test", sha: undefined }, server: null }),
    launch: runInThisProcess(options.loadDriver ?? (async () => driver)),
    openMemory: ({ directory }) => fileMemory(directory),
    // Not waited for: what these tests start ends when it is told to, on a busy machine somewhat later.
    killGraceMs: 5_000,
    onEvent: (runId, event) => {
      if (event.kind === "turn_began") began.push(runId);
      else events.push({ runId, event });
      reported.notify();
    },
    ...options,
  });
  cleanups.push(() => supervising.close());
  const until = (kind: RunEvent["kind"], count = 1) =>
    reported.until(() => events.filter(({ event }) => event.kind === kind).length >= count);
  return { supervising, events, began, until };
}

const spec = (overrides: Partial<RunSpec> = {}): RunSpec => ({
  runId: RUN_ID,
  runtime: "claude",
  handle: "scout",
  agentDir: workspace,
  ...overrides,
});

/** The environment a process of the Run starts with: the daemon's, with the session's changes applied. */
function environmentOf(turn: ScriptedTurn): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(turn.options.env ?? {})) {
    if (value === null) delete environment[name];
    else environment[name] = value;
  }
  return environment;
}

/**
 * Starts a process the way an agent's tool would, in its own session so that no process group reaches it. Not one of
 * the system's programs: macOS hides their environment, where the sweep finds a Run's processes.
 */
function startEscapedProcess(environment: NodeJS.ProcessEnv): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: environment });
  child.unref();
  spawned.push(child.pid as number);
  return child.pid as number;
}

const NOTHING_SPENT = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const activeRunIds = async (): Promise<unknown> =>
  (JSON.parse(await readFile(join(home, "active-runs.json"), "utf8")) as { run_ids: unknown }).run_ids;

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Settles once the daemon has cleaned up after the Run: it reports a Run stopped first, sweeps what the Run left once
 * its process has gone, and removes the Run's directory and its entry once the reports are kept.
 */
const untilCleanedUp = (runId = RUN_ID): Promise<void> =>
  vi.waitFor(
    async () => {
      expect(await activeRunIds()).not.toContain(runId);
      expect(await exists(join(home, "runs", runId))).toBe(false);
      expect(await findRunProcesses(runId)).toEqual([]);
    },
    { timeout: 10_000 },
  );

/** What a daemon reports is kept, for the next one to find, only once `keep` is called. */
function heldReports() {
  const kept = Promise.withResolvers<void>();
  return { persisted: () => kept.promise, keep: () => kept.resolve() };
}

describe("starting a Run", () => {
  it("gives the runtime the Run's identity and the agent's prompt, and keeps the daemon's credentials from it", async () => {
    process.env.PIER_TOKEN = "pier_usr_the-owners-own";
    cleanups.push(async () => delete process.env.PIER_TOKEN);
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver);

    await supervising.start(spec({ model: "some-model" }));
    expect(runtime.turns).toHaveLength(0);
    expect(await supervising.deliver(RUN_ID, { text: "@scout hello", urgent: true })).toBe("started_turn");
    const turn = await runtime.untilTurn(1);

    const environment = turn.options.env ?? {};
    expect(turn.options.cwd).toBe(workspace);
    expect(turn.options.model).toBe("some-model");
    expect(turn.options.appendSystemPrompt).toBe(pierSystemPrompt({ handle: "scout", inTask: false }));
    expect(environment.PIER_RUN_ID).toBe(RUN_ID);
    // Its key is in a file only this user reads, and in nothing its processes are given.
    expect(authorizationOf(environment)).toMatch(/^Bearer pier_run_/);
    expect((await stat(join(home, "runs", RUN_ID, "authorization"))).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(turn.options)).not.toContain("pier_run_");
    expect(environment.PIER_PROXY_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(environment.PIER_STATE_DIR).toBe(join(home, "runs", RUN_ID));
    expect(environment.PATH?.split(delimiter)[0]).toBe(join(home, "runs", RUN_ID, "bin"));
    expect(environment.PIER_TOKEN).toBeNull();
    expect(JSON.stringify(turn.options)).not.toContain("pier_rnr_the-daemons-own");
    expect(await exists(join(home, "runs", RUN_ID, "bin", "pier"))).toBe(true);
    expect(await activeRunIds()).toEqual([RUN_ID]);
  });

  it("does not start, and leaves nothing, when the Run's key cannot be written", async () => {
    // Something else is where the file goes, which cannot be taken away as a file.
    await mkdir(join(home, "runs", RUN_ID, "authorization", "in-the-way"), { recursive: true });
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver);
    await expect(supervising.start(spec())).rejects.toThrow();
    expect(await exists(join(home, "runs", RUN_ID))).toBe(false);
    expect(await supervising.deliver(RUN_ID, { text: "@scout hello", urgent: true })).toBe("closed");
  });

  it("shows a new session the MEMORY.md of the agent's directory", async () => {
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver);

    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "@scout hello", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.input).toMatch(/^<memory-index file="[^"]*\/MEMORY\.md" [^>]*>\n- The owner prefers short answers\.\n<\/memory-index>\n\n<pier-version>\n[^<]+\n<\/pier-version>\n\n@scout hello$/);
  });

  it("opens an agent's memory once for all its Runs: they work in the same files, one at a time", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "pier-supervisor-other-"));
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
    const opened: string[] = [];
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver, {
      openMemory: ({ handle, directory }) => {
        opened.push(`@${handle} in ${directory}`);
        return fileMemory(directory);
      },
    });

    await supervising.start(spec());
    await supervising.start(spec({ runId: OTHER_RUN_ID }));
    await supervising.start(spec({ runId: THIRD_RUN_ID, handle: "wren", agentDir: elsewhere }));
    for (const [index, runId] of [RUN_ID, OTHER_RUN_ID, THIRD_RUN_ID].entries()) {
      await supervising.deliver(runId, { text: "hello", urgent: true });
      await runtime.untilTurn(index + 1);
    }

    expect(opened).toEqual([`@scout in ${workspace}`, `@wren in ${elsewhere}`]);
  });

  it("lets a Run in the agent's conversations tidy the agent's memory when it rests, and keeps a Task's Run to its Task", async () => {
    const runtime = heldTurns();
    let due = 2;
    const { supervising, began, until } = await supervisor(runtime.driver, {
      memoryTidyRestMs: 20,
      openMemory: ({ directory }) => ({
        ...fileMemory(directory),
        takeMaintenance: async () => (due-- > 0 ? { text: "<memory-reminder>shorten it</memory-reminder>", settle: async () => {} } : undefined),
      }),
    });
    await supervising.start(spec({ taskRef: "T-42" }));
    await supervising.start(spec({ runId: OTHER_RUN_ID }));

    await supervising.deliver(RUN_ID, { text: "the Task", urgent: true });
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await until("turn_ended");
    await supervising.deliver(OTHER_RUN_ID, { text: "a question", urgent: true });
    await runtime.untilTurn(2);
    runtime.finishTurn();
    const tidying = await runtime.untilTurn(3);

    expect(tidying.input).toBe("<memory-reminder>shorten it</memory-reminder>");
    // The Task's turn, the other Run's, and the note's, given to the other Run only.
    await vi.waitFor(() => expect(began).toEqual([RUN_ID, OTHER_RUN_ID, OTHER_RUN_ID]));
    expect(due).toBe(1);
  });

  it("gives two Runs of one agent the same system prompt, whatever their ids and directories, and two for its Tasks the same longer one (T-1184)", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "pier-supervisor-other-"));
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }));
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver);
    const fourthRunId = "5e000000-0000-4000-8000-0000000000b4";

    await supervising.start(spec());
    await supervising.start(spec({ runId: OTHER_RUN_ID, agentDir: elsewhere }));
    await supervising.start(spec({ runId: THIRD_RUN_ID, taskRef: "T-42" }));
    await supervising.start(spec({ runId: fourthRunId, taskRef: "T-7", agentDir: elsewhere }));
    for (const [runId, text] of [[RUN_ID, "one"], [OTHER_RUN_ID, "two"], [THIRD_RUN_ID, "three"], [fourthRunId, "four"]] as const) {
      await supervising.deliver(runId, { text, urgent: true });
    }
    await runtime.untilTurn(4);

    // Each input as the Run was given it, after anything the daemon puts above it.
    const prompts = Object.fromEntries(runtime.turns.map((turn) => [turn.input.split("\n").at(-1), turn.options.appendSystemPrompt ?? ""]));
    expect(prompts.one).toBe(pierSystemPrompt({ handle: "scout", inTask: false }));
    expect(Buffer.from(prompts.two ?? "")).toEqual(Buffer.from(prompts.one ?? ""));
    expect(prompts.three).toBe(pierSystemPrompt({ handle: "scout", inTask: true }));
    expect(Buffer.from(prompts.four ?? "")).toEqual(Buffer.from(prompts.three ?? ""));
    for (const prompt of Object.values(prompts)) {
      expect(prompt).not.toContain(RUN_ID);
      expect(prompt).not.toContain(workspace);
      expect(prompt).not.toContain("T-7");
    }
  });

  it("refuses to start the same Run twice", async () => {
    const { supervising } = await supervisor(heldTurns().driver);
    await supervising.start(spec());

    await expect(supervising.start(spec())).rejects.toThrow(/already running here/);
  });
});

onThisPlatform("stopping a Run", () => {
  it("ends its session, kills a process that escaped the runtime, and leaves nothing of the Run behind", async () => {
    const runtime = heldTurns();
    const { supervising, events } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "start a server", urgent: true });
    const turn = await runtime.untilTurn(1);
    const escaped = startEscapedProcess(environmentOf(turn));
    expect(await findRunProcesses(RUN_ID)).toContain(escaped);

    await supervising.stop(RUN_ID, "requested");

    expect(turn.signal.aborted).toBe(true);
    expect(await findRunProcesses(RUN_ID)).toEqual([]);
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([]);
    expect(events).toEqual([
      { runId: RUN_ID, event: { kind: "stopped", reason: "requested", usage: expect.objectContaining({ cacheRead: 0 }) } },
    ]);
    expect(await supervising.deliver(RUN_ID, { text: "anyone?", urgent: true })).toBe("closed");
  });

  it("stops only the Run it was asked to stop, and reports once however often it is asked", async () => {
    const runtime = heldTurns();
    const { supervising, events } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.start(spec({ runId: OTHER_RUN_ID }));
    await supervising.deliver(RUN_ID, { text: "one", urgent: true });
    await supervising.deliver(OTHER_RUN_ID, { text: "two", urgent: true });
    await runtime.untilTurn(2);
    const mine = startEscapedProcess(environmentOf(runtime.turns[0] as ScriptedTurn));
    const theirs = startEscapedProcess(environmentOf(runtime.turns[1] as ScriptedTurn));

    await Promise.all([supervising.stop(RUN_ID, "requested"), supervising.stop(RUN_ID, "requested")]);
    await supervising.stop(RUN_ID, "requested");

    expect(await findRunProcesses(RUN_ID)).not.toContain(mine);
    expect(await findRunProcesses(OTHER_RUN_ID)).toContain(theirs);
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([OTHER_RUN_ID]);
    expect(events.map(({ runId, event }) => [runId, event.kind])).toEqual([[RUN_ID, "stopped"]]);
    expect(await supervising.deliver(OTHER_RUN_ID, { text: "still there?", urgent: true })).toBe("added_to_turn");
  });

  it("happens by itself when the server fences the Run", async () => {
    const runtime = heldTurns();
    const { supervising, events, until } = await supervisor(runtime.driver, { serverUrl: await fakeServer(FENCED) });
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "post the result", urgent: true });
    const turn = await runtime.untilTurn(1);
    const environment = environmentOf(turn);
    const escaped = startEscapedProcess(environment);
    expect(await findRunProcesses(RUN_ID)).toContain(escaped);

    // What `pier send` does from inside the Run.
    const response = await fetch(`${environment.PIER_PROXY_URL}${MESSAGES}`, {
      method: "POST",
      headers: { authorization: authorizationOf(environment), "content-type": "application/json" },
      body: JSON.stringify({ content: "done" }),
    });
    await until("stopped");

    expect(response.status).toBe(409);
    expect(events).toEqual([{ runId: RUN_ID, event: expect.objectContaining({ kind: "stopped", reason: "fenced" }) }]);
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([]);
  });

  it("does not happen when the daemon closes: its turn goes on, and what it started, for the next daemon", async () => {
    const runtime = heldTurns();
    const { supervising, events } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "one", urgent: true });
    const turn = await runtime.untilTurn(1);
    const escaped = startEscapedProcess(environmentOf(turn));

    await supervising.close();

    expect(turn.signal.aborted).toBe(false);
    expect(await findRunProcesses(RUN_ID)).toContain(escaped);
    expect(await activeRunIds()).toEqual([RUN_ID]);
    expect(await exists(join(home, "runs", RUN_ID))).toBe(true);
    expect(events).toEqual([]);
  });
});

onThisPlatform("a daemon that starts after one that died", () => {
  it("kills what the dead daemon's Runs left running, before it does anything else", async () => {
    await mkdir(join(home, "runs", RUN_ID), { recursive: true });
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_ID] }));
    const orphan = startEscapedProcess({ ...process.env, PIER_RUN_ID: RUN_ID });
    const unrelated = startEscapedProcess({ ...process.env, PIER_RUN_ID: OTHER_RUN_ID });

    expect(await findRunProcesses(RUN_ID)).toContain(orphan);

    const { persisted, keep } = heldReports();
    const { supervising, events } = await supervisor(heldTurns().driver, { persisted });
    cleanups.push(async () => keep());

    expect(supervising.recoveredRunIds).toEqual([RUN_ID]);
    expect(await findRunProcesses(RUN_ID)).toEqual([]);
    expect(await findRunProcesses(OTHER_RUN_ID)).toContain(unrelated);
    // Nothing is left to say how the Run ended: the daemon says it, once.
    expect(events).toEqual([{ runId: RUN_ID, event: { kind: "stopped", reason: "failed", usage: NOTHING_SPENT } }]);
    // Until that is kept, a daemon that dies now leaves the Run to the next one.
    expect(await activeRunIds()).toEqual([RUN_ID]);
    expect(await exists(join(home, "runs", RUN_ID))).toBe(true);
    keep();
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([]);
  });

  it("kills what a Run left running that stopped with no daemon there, and hands on the stop it left, as it was", async () => {
    const runtime = heldTurns();
    const before = await supervisor(runtime.driver, { orphanLimitMs: 200 });
    await before.supervising.start(spec());
    await before.supervising.deliver(RUN_ID, { text: "one", urgent: true });
    const turn = await runtime.untilTurn(1);
    const escaped = startEscapedProcess(environmentOf(turn));
    await before.supervising.close();
    // No daemon for longer than the limit: the Run's process stops the Run, and leaves its report and the sweep.
    await vi.waitFor(async () => expect(await exists(unsentPath(home, RUN_ID))).toBe(true), { timeout: 10_000 });
    expect(turn.signal.aborted).toBe(true);
    expect(await findRunProcesses(RUN_ID)).toContain(escaped);
    expect(before.events).toEqual([]);

    const { persisted, keep } = heldReports();
    const { supervising, events } = await supervisor(runtime.driver, { persisted });
    cleanups.push(async () => keep());

    expect(supervising.recoveredRunIds).toEqual([RUN_ID]);
    expect(await findRunProcesses(RUN_ID)).toEqual([]);
    // The Run's own report, and no "failed" of the daemon's in its place or after it.
    expect(events).toEqual([{ runId: RUN_ID, event: expect.objectContaining({ kind: "stopped", reason: "requested" }) }]);
    expect(await activeRunIds()).toEqual([RUN_ID]);
    expect(await exists(unsentPath(home, RUN_ID))).toBe(true);
    keep();
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([]);
  });
});

/**
 * A runtime made by hand that can compact: its one session takes every prompt, and what it is handed
 * during a turn meets the fate `onDeliverNow` gives it.
 */
function compactingRuntime() {
  const runtime = {
    state: "idle" as SessionState,
    delivered: [] as string[],
    /** The id Pier gave each input it handed into a turn. */
    inputIds: [] as string[],
    options: undefined as OpenSessionOptions | undefined,
    onDeliverNow: (): InputResult => ({ accepted: true, landed: "running_turn" }),
    emit: (_event: RuntimeEvent): void => {},
  };
  const driver: RuntimeDriver = {
    async open(options, onEvent) {
      runtime.options = options;
      runtime.emit = onEvent;
      return {
        id: "conversation",
        async prompt() {
          runtime.state = "running";
          return { accepted: true, landed: "new_turn" };
        },
        async deliverNow(input, given) {
          runtime.delivered.push(input);
          runtime.inputIds.push(given?.inputId ?? "");
          return runtime.onDeliverNow();
        },
        state: () => runtime.state,
        lastActivityAt: () => 0,
        unfinishedTasks: () => 0,
        usage: () => null,
        dispose: async () => {},
      };
    },
  };
  return Object.assign(runtime, { driver });
}

describe("starting", () => {
  it("closes to other users what an earlier version kept of each session's guide", async () => {
    await mkdir(join(home, "guides"));
    await chmod(join(home, "guides"), 0o755);
    const supervising = await startRunSupervisor({
      serverUrl: "http://127.0.0.1:9", runnerToken: RUNNER_TOKEN, pierHome: home, cliEntry: join(home, "pier.js"),
      openMemory: ({ directory }) => fileMemory(directory), onEvent: () => undefined,
    });
    cleanups.push(() => supervising.close());
    expect((await stat(join(home, "guides"))).mode & 0o777).toBe(0o700);
  });
});

describe("a running Run", () => {
  it.each([
    ["starts its runtime in a sandbox of the Run's own where there is one (T-1138)", true],
    ["starts its runtime as installed where there is no sandbox", false],
  ] as const)("%s", async (_name, signalSandbox) => {
    const runtime = compactingRuntime();
    // The Run's process alone, which is told whether there is one; it asks the machine when the daemon starts it.
    const supervising = await startRunSupervisor({
      signalSandbox,
      serverUrl: await fakeServer(PAGE),
      runnerToken: RUNNER_TOKEN,
      pierHome: home,
      cliEntry: join(home, "pier.js"),
      loadDriver: async () => runtime.driver,
      openMemory: ({ directory }) => fileMemory(directory),
      onEvent: () => undefined,
    });
    cleanups.push(() => supervising.close());
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true, deliverySeq: 1 });
    expect(runtime.options?.signalSandbox).toEqual(signalSandbox ? { directory: join(home, "runs", RUN_ID), pierHome: home } : undefined);
  });

  it("has seen the messages of a delivery once a turn of its has them, and not while they are held for it", async () => {
    const received: IncomingHttpHeaders[] = [];
    const runtime = compactingRuntime();
    const { supervising } = await supervisor(runtime.driver, { serverUrl: await fakeServer(PAGE, received) });
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true, deliverySeq: 1 });
    const { env } = runtime.options as OpenSessionOptions;
    // What `pier send '#general' ...` does from inside the Run.
    const send = () =>
      fetch(`${env.PIER_PROXY_URL}${MESSAGES}`, {
        method: "POST",
        headers: { authorization: authorizationOf(env), "content-type": "application/json" },
        body: JSON.stringify({ content: "done" }),
      });

    runtime.state = "compacting";
    const shows = [
      {
        conversation_id: CONVERSATION,
        target: "#general",
        read_seq: 0,
        continuous: { from_seq: 0, up_to_seq: 3 },
        messages: [{ id: "30000000-0000-4000-8000-000000000003", conv_seq: 3 }],
      },
    ];
    expect(await supervising.deliver(RUN_ID, { text: "@scout wait, not that branch", urgent: true, deliverySeq: 3 }, shows)).toBe("held");
    // The turn in flight has not been given the message: what it sends now must not pass for an answer to it.
    await send();
    expect(received.at(-1)).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);

    runtime.state = "running";
    runtime.emit({ kind: "compaction_ended" });
    while (runtime.delivered.length === 0) await sleep(5);
    await send();
    expect(received.at(-1)).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3" });
  });

  it("has seen what was handed into its turn once its runtime read it, where that says so, and reports it only then (T-1800)", async () => {
    const received: IncomingHttpHeaders[] = [];
    const runtime = compactingRuntime();
    runtime.onDeliverNow = () => ({ accepted: true, landed: "running_turn", saysWhenRead: true });
    const { supervising, events, until } = await supervisor(runtime.driver, { serverUrl: await fakeServer(PAGE, received) });
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true, deliverySeq: 1 });
    await until("given");
    const { env } = runtime.options as OpenSessionOptions;
    // What a command that takes long does at its end, with the message waiting for the command to finish.
    const send = () =>
      fetch(`${env.PIER_PROXY_URL}${MESSAGES}`, {
        method: "POST",
        headers: { authorization: authorizationOf(env), "content-type": "application/json" },
        body: JSON.stringify({ content: "done" }),
      });
    const id = "30000000-0000-4000-8000-000000000003";
    const shows = [{ conversation_id: CONVERSATION, target: "#general", read_seq: 0, continuous: { from_seq: 0, up_to_seq: 3 }, messages: [{ id, conv_seq: 3 }] }];
    expect(await supervising.deliver(RUN_ID, { text: "@scout wait, look at the backup first", urgent: true, deliverySeq: 3 }, shows)).toBe("added_to_turn");
    await send();
    expect(received.at(-1)).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);
    expect(events).toHaveLength(1);

    runtime.emit({ kind: "input_read", inputId: runtime.inputIds.at(-1) as string });
    await until("given", 2);
    await send();
    expect(received.at(-1)).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3" });
    expect(events.at(-1)?.event).toEqual({ kind: "given", messageIds: [id], deliverySeq: 3 });
  });

  it("gets one notice for many deliveries, and another only after it has read its conversations", async () => {
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true });
    const turn = await runtime.untilTurn(1);
    const environment = environmentOf(turn);

    await supervising.deliver(RUN_ID, { text: "notice 1", urgent: false });
    expect(await supervising.deliver(RUN_ID, { text: "notice 2", urgent: false })).toBe("folded");
    // What `pier read '#general'` does from inside the Run.
    const read = await fetch(`${environment.PIER_PROXY_URL}${MESSAGES}`, {
      headers: { authorization: authorizationOf(environment) },
    });
    expect(read.status).toBe(200);
    expect(await supervising.deliver(RUN_ID, { text: "notice 3", urgent: false })).toBe("added_to_turn");

    expect(turn.steered).toEqual(["notice 1", "notice 3"]);
  });

  it("reports each turn's end with the session to resume and the usage so far", async () => {
    const runtime = heldTurns();
    const { supervising, events, until } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true });
    (await runtime.untilTurn(1)).say("done, in four words");
    runtime.finishTurn();
    await until("turn_ended");

    expect(events).toHaveLength(1);
    const { event } = events[0] as { event: Extract<RunEvent, { kind: "turn_ended" }> };
    expect(event.outcome).toEqual({ kind: "completed" });
    expect(event.sessionId).toMatch(/\S/);
    expect(event.usage.output).toBeGreaterThan(0);
    expect(event.usage.input).toBeGreaterThan(0);
  });

  it("answers closed for a Run that was never started here", async () => {
    const { supervising } = await supervisor(heldTurns().driver);

    expect(await supervising.deliver(RUN_ID, { text: "hello", urgent: true })).toBe("closed");
    await expect(supervising.stop(RUN_ID, "requested")).resolves.toBeUndefined();
  });
});

onThisPlatform("a Run that cannot go on", () => {
  it("is stopped as failed when its runtime takes no input", async () => {
    const refusing: RuntimeDriver = {
      open: async () => ({
        id: "conversation",
        prompt: async () => ({ accepted: false, code: "runtime_refused", reason: "not signed in", reopenMayHelp: true }),
        deliverNow: async () => ({ accepted: false, code: "runtime_refused", reason: "not signed in", reopenMayHelp: true }),
        state: () => "idle",
        lastActivityAt: () => 0,
        unfinishedTasks: () => 0,
        usage: () => null,
        dispose: async () => {},
      }),
    };
    const { supervising, events, until } = await supervisor(refusing);
    await supervising.start(spec());

    expect(await supervising.deliver(RUN_ID, { text: "hello", urgent: true })).toBe("refused");
    await until("stopped");

    expect(events.map(({ event }) => event)).toEqual([
      expect.objectContaining({ kind: "start_failed", code: "runtime_refused", reason: "not signed in" }),
      expect.objectContaining({ kind: "stopped", reason: "failed" }),
    ]);
    await untilCleanedUp();
    expect(await activeRunIds()).toEqual([]);
  });

  it("is stopped as failed when its runtime refuses messages that were held for it during a compaction", async () => {
    const runtime = compactingRuntime();
    const { supervising, events, until } = await supervisor(runtime.driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "work", urgent: true, deliverySeq: 1 });
    runtime.state = "compacting";
    await supervising.deliver(RUN_ID, { text: "@scout stop", urgent: true, deliverySeq: 2 });
    runtime.onDeliverNow = () => ({ accepted: false, code: "busy", reason: "not now", reopenMayHelp: false });

    runtime.state = "running";
    runtime.emit({ kind: "compaction_ended" });
    await until("stopped");

    // Only the first was taken: the one held and then refused is not said to be.
    expect(events.map(({ event }) => event)).toEqual([
      { kind: "given", messageIds: [], deliverySeq: 1 },
      expect.objectContaining({ kind: "stopped", reason: "failed" }),
    ]);
  });

  it("is stopped when it has sat idle past the limit, whatever its runtime", async () => {
    const runtime = heldTurns();
    const { supervising, events, until } = await supervisor(runtime.driver, { idleLimitMs: 100 });
    const runIds = [RUN_ID, OTHER_RUN_ID, THIRD_RUN_ID];
    const runtimes = ["claude", "codex", "antigravity"] as const;
    for (const [index, kind] of runtimes.entries()) {
      await supervising.start(spec({ runId: runIds[index] as string, runtime: kind }));
      await supervising.deliver(runIds[index] as string, { text: `hello ${kind}`, urgent: true });
      await runtime.untilTurn(index + 1);
      runtime.finishTurn();
    }

    await until("stopped", 3);

    const stopped = events.flatMap(({ runId, event }) => (event.kind === "stopped" ? [[runId, event.reason]] : []));
    expect(stopped.toSorted()).toEqual(runIds.map((runId) => [runId, "idle"]).toSorted());
    for (const runId of runIds) await untilCleanedUp(runId);
    expect(await activeRunIds()).toEqual([]);
  });

  it("is never stopped for being idle when the limit is 0", async () => {
    const runtime = heldTurns();
    const { supervising, events, until } = await supervisor(runtime.driver, { idleLimitMs: 0 });
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "hello", urgent: true });
    await runtime.untilTurn(1);
    runtime.finishTurn();
    await until("turn_ended");

    await sleep(300);

    expect(events.filter(({ event }) => event.kind === "stopped")).toEqual([]);
    expect(await activeRunIds()).toEqual([RUN_ID]);
  });

  it("uses an hour as the limit unless told otherwise", () => {
    expect(IDLE_LIMIT_MS).toBe(3_600_000);
  });
});

/** A stand-in for the Pier server that records what it is asked and answers each request the same way. */
async function recordingServer(answer: { status: number; body: unknown }) {
  const asked: { method: string; path: string; runId: string | undefined; body: unknown }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      asked.push({
        method: request.method ?? "",
        path: request.url ?? "",
        runId: request.headers["x-pier-run-id"] as string | undefined,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      });
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

/** A Run at work, and what `pier task workspace <path>` does from inside it. */
async function atWork(runSpec: RunSpec, server: { status: number; body: unknown } = { status: 200, body: { task: {} } }) {
  const runtime = heldTurns();
  const { url, asked } = await recordingServer(server);
  const started = await supervisor(runtime.driver, { serverUrl: url });
  await started.supervising.start(runSpec);
  await started.supervising.deliver(runSpec.runId, { text: "fix the clock", urgent: true });
  const environment = environmentOf(await runtime.untilTurn(1));
  const ask = async (path: unknown, method = "POST", route = "/local/task/workspace") => {
    const response = await fetch(`${environment.PIER_PROXY_URL}${route}`, {
      method,
      headers: { authorization: authorizationOf(environment), "content-type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify({ path }) } : {}),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { ...started, asked, ask };
}

onThisPlatform("a Run asking for its Task's workspace", () => {
  let repo: string;
  beforeEach(async () => {
    // As git prints paths: with symbolic links resolved.
    home = await realpath(home);
    repo = await makeRepository(join(await realpath(workspace), "app"));
  });

  it("makes the worktree under the Task's name, and tells the server where it is as that Run", async () => {
    const { ask, asked } = await atWork(spec({ taskRef: "T-42" }));

    const answer = await ask(join(repo, "src"));

    const made = { repo_path: repo, path: join(home, "worktrees", "T-42", "app"), branch: "pier/T-42" };
    expect(answer).toEqual({
      status: 200,
      body: { task_ref: "T-42", workspace: made, created: true, setup: null, started_from: expect.objectContaining({ from: "local", name: "HEAD" }), setup_skipped: null },
    });
    expect(await git(made.path, "symbolic-ref", "--short", "HEAD")).toBe("pier/T-42");
    expect(asked).toEqual([{ method: "PUT", path: "/api/tasks/T-42/workspaces", runId: RUN_ID, body: made }]);

    // Asked again, the Task has it already; the server hears again, in case it missed the first time.
    expect((await ask(repo)).body).toEqual({ task_ref: "T-42", workspace: made, created: false, setup: null, started_from: null, setup_skipped: null });
    expect(asked).toHaveLength(2);
  });

  it("runs the repository's setup script without the daemon's credentials, as part of the Run", async () => {
    process.env.PIER_TOKEN = "pier_usr_the-owners-own";
    cleanups.push(async () => delete process.env.PIER_TOKEN);
    await mkdir(join(repo, ".pier"));
    await writeFile(join(repo, ".pier", "worktree-setup"), '#!/bin/sh\necho "token=${PIER_TOKEN:-none} run=$PIER_RUN_ID"\n', { mode: 0o755 });
    await git(repo, "add", ".pier");
    await git(repo, "commit", "--quiet", "-m", "setup");
    const { ask } = await atWork(spec({ taskRef: "T-42" }));

    expect((await ask(repo)).body.setup).toEqual({ exit_code: 0, output: `token=none run=${RUN_ID}` });
  });

  it("is refused for a Run that is not a Task's, and nothing is made", async () => {
    const { ask, asked } = await atWork(spec());

    const answer = await ask(repo);

    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: { code: "WORKSPACE_UNAVAILABLE", message: expect.stringContaining("This session is not one") } });
    expect(asked).toEqual([]);
    expect(await exists(join(home, "worktrees"))).toBe(false);
  });

  it("is refused, in words the agent can act on, for what no worktree can be made of; the server is not told", async () => {
    const { ask, asked } = await atWork(spec({ taskRef: "T-42" }));

    expect(await ask(home)).toEqual({
      status: 409,
      body: { error: { code: "WORKSPACE_UNAVAILABLE", message: `${home} is not in a git repository, so no worktree can be made of it.` } },
    });
    expect((await ask("app")).status).toBe(400);
    expect((await ask(undefined)).status).toBe(400);
    expect((await ask(repo, "GET")).status).toBe(404);
    // Nothing else on this machine is to be had by asking.
    expect((await ask(repo, "POST", "/local/task/workspaces")).status).toBe(404);
    expect((await ask(repo, "POST", "/local/shell")).status).toBe(404);
    expect(asked).toEqual([]);
    expect(await exists(join(home, "worktrees", "T-42", "app"))).toBe(false);
  });

  it("stops the Run when the server answers that the Run is over, and takes away the worktree the server never heard of", async () => {
    await mkdir(join(repo, ".pier"));
    await writeFile(join(repo, ".pier", "worktree-setup"), "#!/bin/sh\necho made > made-by-setup.txt\n", { mode: 0o755 });
    await git(repo, "add", ".pier");
    await git(repo, "commit", "--quiet", "-m", "setup");
    const { ask, until, events } = await atWork(spec({ taskRef: "T-42" }), FENCED);

    const answer = await ask(repo);
    await until("stopped");

    expect(answer).toEqual({ status: 409, body: FENCED.body });
    expect(events).toEqual([{ runId: RUN_ID, event: expect.objectContaining({ kind: "stopped", reason: "fenced" }) }]);
    // Nothing would ever settle it: the server settles the worktrees it knows of. Only what setup made was in it,
    // and the branch stays, so the Task's next Run makes it again from there.
    expect(await exists(join(home, "worktrees", "T-42", "app"))).toBe(false);
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
    expect(await git(repo, "rev-parse", "--verify", "--quiet", "pier/T-42")).not.toBe("");
  });

  it("makes it once when the Task asks several times at the same moment", async () => {
    const { ask } = await atWork(spec({ taskRef: "T-1" }));

    const answers = await Promise.all([ask(repo), ask(join(repo, "src")), ask(repo)]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(answers.map((answer) => answer.body.created).toSorted()).toEqual([false, false, true]);
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(2);
  });
});

onThisPlatform("the worktree of a closed Task", () => {
  it("is left alone when a Run of the Task is starting here as it is to be settled", async () => {
    home = await realpath(home);
    const repo = await makeRepository(join(await realpath(workspace), "app"));
    const { workspace: made } = await ensureTaskWorktree({ pierHome: home, taskRef: "T-42", path: repo, setupEnv: {} });
    const runtime = heldTurns();
    const loading = Promise.withResolvers<void>();
    const { supervising } = await supervisor(runtime.driver, {
      loadDriver: async () => {
        await loading.promise;
        return runtime.driver;
      },
    });

    // The Task was taken up again: its new Run is still being started when the daemon is asked to settle the old worktree.
    const starting = supervising.start(spec({ taskRef: "T-42" }));
    const settling = supervising.settleWorkspace({ taskRef: "T-42", repoPath: repo, path: made.path });
    loading.resolve();
    await starting;

    expect(await settling).toBeUndefined();
    expect(await exists(made.path)).toBe(true);
  });

  it("is left alone while a Run of the Task is running here, and settled once none is", async () => {
    home = await realpath(home);
    const repo = await makeRepository(join(await realpath(workspace), "app"));
    const runtime = heldTurns();
    const { url } = await recordingServer({ status: 200, body: { task: {} } });
    const { supervising } = await supervisor(runtime.driver, { serverUrl: url });
    await supervising.start(spec({ taskRef: "T-42" }));
    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    const environment = environmentOf(await runtime.untilTurn(1));
    await fetch(`${environment.PIER_PROXY_URL}/local/task/workspace`, {
      method: "POST",
      headers: { authorization: authorizationOf(environment), "content-type": "application/json" },
      body: JSON.stringify({ path: repo }),
    });
    const path = join(home, "worktrees", "T-42", "app");
    const done = await commitFile(path, "src/clock.ts", "export const now = () => 1;\n");
    const settle = () => supervising.settleWorkspace({ taskRef: "T-42", repoPath: repo, path });

    expect(await settle()).toBeUndefined();
    expect(await exists(path)).toBe(true);
    // Another Task's Run does not stand in the way of this one's.
    expect(await supervising.settleWorkspace({ taskRef: "T-7", repoPath: repo, path })).toEqual({
      outcome: "kept",
      reason: "it is not a worktree Pier made for this Task",
    });

    await supervising.stop(RUN_ID, "requested");

    expect(await settle()).toEqual({ outcome: "removed" });
    expect(await exists(path)).toBe(false);
    expect(await git(repo, "rev-parse", "pier/T-42")).toBe(done);
  });
});

onThisPlatform("a Run's pier bg", () => {
  it("starts, lists and stops only its own agent's processes", async () => {
    const background = await startBackgroundProcesses({ pierHome: home, onChange: () => undefined, graceMs: 500 });
    cleanups.push(async () => {
      await Promise.all(background.list().map((entry) => background.stop(entry.id)));
      await background.close();
    });
    const theirs = await background.start({ name: "web", agentHandle: "wren", runId: RUN_ID, command: ["sleep", "30"], cwd: workspace });
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver, { serverUrl: (await recordingServer({ status: 200, body: {} })).url, background });
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "serve the site", urgent: true });
    const environment = environmentOf(await runtime.untilTurn(1));
    const ask = async (route: string, body: unknown) => {
      const response = await fetch(`${environment.PIER_PROXY_URL}/local/bg/${route}`, {
        method: "POST",
        headers: { authorization: authorizationOf(environment), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as { processes?: { name: string; agent_handle: string }[] } };
    };

    // The same name as @wren's: names are each agent's own.
    const started = await ask("start", { name: "web", command: ["sleep", "30"], cwd: workspace });
    expect(started.status).toBe(201);
    expect(started.body.processes?.map((entry) => `${entry.agent_handle}/${entry.name}`)).toEqual(["scout/web"]);
    expect((await ask("list", {})).body.processes).toHaveLength(1);
    // The Run that asked: the conversation it works in shows the process (T-1055).
    expect(background.list().find((entry) => entry.agent_handle === "scout")?.run_id).toBe(RUN_ID);

    expect((await ask("stop", { name: "web" })).status).toBe(200);
    expect((await ask("stop", { name: "web" })).status).toBe(404);
    // @wren's process is not @scout's to stop.
    expect(background.list().map((entry) => entry.id)).toEqual([theirs.id]);
  });
});

onThisPlatform("a renamed agent's pier bg", () => {
  it("lists, keeps the name of and stops a process started before the rename, from a Run started after it (T-752)", async () => {
    const background = await startBackgroundProcesses({ pierHome: home, onChange: () => undefined, graceMs: 500 });
    cleanups.push(async () => {
      await Promise.all(background.list().map((entry) => background.stop(entry.id)));
      await background.close();
    });
    // Started by a Run of @scout, which is @ranger now: its first handle stays its key here.
    const before = await background.start({ name: "web", agentHandle: "scout", runId: RUN_ID, command: ["sleep", "30"], cwd: workspace });
    const runtime = heldTurns();
    const { supervising } = await supervisor(runtime.driver, { serverUrl: (await recordingServer({ status: 200, body: {} })).url, background });
    await supervising.start(spec({ currentHandle: "ranger" }));
    await supervising.deliver(RUN_ID, { text: "look after the site", urgent: true });
    const environment = environmentOf(await runtime.untilTurn(1));
    const ask = async (route: string, body: unknown) => {
      const response = await fetch(`${environment.PIER_PROXY_URL}/local/bg/${route}`, {
        method: "POST",
        headers: { authorization: authorizationOf(environment), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as { processes?: { id: string }[] } };
    };

    expect((await ask("list", {})).body.processes?.map((entry) => entry.id)).toEqual([before.id]);
    expect((await ask("start", { name: "web", command: ["sleep", "30"], cwd: workspace })).status).toBe(409);
    expect((await ask("stop", { name: "web" })).status).toBe(200);
    expect(background.list()).toEqual([]);
  });
});

/** A scripted runtime that also answers side questions, as `answer` says, and notes what each was asked. */
function sideQuestionDriver(answer: (options: SideQuestionOptions) => Promise<SideAnswer>) {
  const asked: SideQuestionOptions[] = [];
  const driver: RuntimeDriver = {
    ...scriptedDriver(() => undefined),
    sideQuestion: (options) => {
      asked.push(options);
      return answer(options);
    },
  };
  return { driver, asked };
}

const SPENT = { input: 19_302, cacheRead: 19_000, cacheWrite: 300, output: 120 };

describe("a side question", () => {
  it("is answered from the Run's conversation, in its directory, with its model and without Pier's credentials", async () => {
    process.env.PIER_TOKEN = "pier_usr_the-owners-own";
    process.env.PIER_RUN_TOKEN = "pier_run_inherited";
    cleanups.push(async () => {
      delete process.env.PIER_TOKEN;
      delete process.env.PIER_RUN_TOKEN;
    });
    const { driver, asked } = sideQuestionDriver(async () => ({ ok: true, answer: "Waiting for CI.", usage: SPENT }));
    const { supervising, events, until } = await supervisor(driver);
    await supervising.start(spec({ model: "some-model" }));
    await supervising.deliver(RUN_ID, { text: "@scout hello", urgent: true });
    await until("turn_ended");
    const ended = events.find(({ event }) => event.kind === "turn_ended")?.event;

    expect(await supervising.askSideQuestion(RUN_ID, "What are you doing?")).toEqual({ outcome: "answered", answer: "Waiting for CI.", truncated: false, usage: SPENT });
    const [options] = asked;
    expect(options).toMatchObject({
      sessionId: ended?.kind === "turn_ended" ? ended.sessionId : "?",
      cwd: workspace,
      question: "What are you doing?",
      model: "some-model",
      timeoutMs: SIDE_QUESTION_LIMITS.answerTimeoutMs,
    });
    // The daemon's own environment, as before the Run's changes: every PIER_ variable it has is taken away, and
    // PATH is the daemon's, not the one with the Run's pier first.
    expect(options?.env.PIER_TOKEN).toBeNull();
    expect(options?.env.PIER_RUN_TOKEN).toBeNull();
    expect(Object.values(options?.env ?? {}).every((value) => value === null)).toBe(true);
    expect(options?.env.PATH).toBeUndefined();
    expect(JSON.stringify(options)).not.toContain("pier_run_");
    expect(JSON.stringify(options)).not.toContain("pier_rnr_the-daemons-own");
  });

  it("is not asked of a Run that is not here, has no conversation yet, or whose runtime cannot", async () => {
    const { driver, asked } = sideQuestionDriver(async () => ({ ok: true, answer: "?", usage: null }));
    const { supervising } = await supervisor(driver);

    expect(await supervising.askSideQuestion(RUN_ID, "Hi?")).toMatchObject({ outcome: "not_running" });
    await supervising.start(spec());
    expect(await supervising.askSideQuestion(RUN_ID, "Hi?")).toMatchObject({ outcome: "no_conversation" });
    expect(asked).toHaveLength(0);

    const plain = await supervisor(scriptedDriver(() => undefined));
    await plain.supervising.start(spec({ runId: OTHER_RUN_ID }));
    await plain.supervising.deliver(OTHER_RUN_ID, { text: "hello", urgent: true });
    await plain.until("turn_ended");
    expect(await plain.supervising.askSideQuestion(OTHER_RUN_ID, "Hi?")).toMatchObject({ outcome: "unsupported", usage: null });
  });

  it("is not asked once somebody else has signed in where its account was", async () => {
    let who = "ada";
    const { driver, asked } = sideQuestionDriver(async () => ({ ok: true, answer: `Asked of ${who}.`, usage: null }));
    const { supervising, until } = await supervisor({ ...driver, signedIn: async () => ({ ok: true, who }) });
    await supervising.start(spec({ account: { name: "computer", who: "ada" } }));
    await supervising.deliver(RUN_ID, { text: "hello", urgent: true });
    await until("turn_ended");

    expect(await supervising.askSideQuestion(RUN_ID, "Whose are you?")).toMatchObject({ outcome: "answered", answer: "Asked of ada." });
    who = "eve";
    expect(await supervising.askSideQuestion(RUN_ID, "And now?")).toMatchObject({ outcome: "failed", reason: "Another account is signed in to the computer's own Claude sign-in now." });
    expect(asked).toHaveLength(1);
  });

  it("is one at a time for a Run, and a few at a time for the machine", async () => {
    const pending: ((answer: SideAnswer) => void)[] = [];
    const { driver } = sideQuestionDriver(() => new Promise((resolve) => pending.push(resolve)));
    const { supervising, until } = await supervisor(driver);
    const runIds = [RUN_ID, OTHER_RUN_ID, THIRD_RUN_ID];
    for (const [index, runId] of runIds.entries()) {
      await supervising.start(spec({ runId }));
      await supervising.deliver(runId, { text: "hello", urgent: true });
      await until("turn_ended", index + 1);
    }

    const first = supervising.askSideQuestion(RUN_ID, "One?");
    expect(await supervising.askSideQuestion(RUN_ID, "Two?")).toMatchObject({ outcome: "busy", reason: expect.stringMatching(/already answering/) });
    const second = supervising.askSideQuestion(OTHER_RUN_ID, "Three?");
    expect(SIDE_QUESTIONS_AT_ONCE).toBe(2);
    expect(await supervising.askSideQuestion(THIRD_RUN_ID, "Four?")).toMatchObject({ outcome: "busy", reason: expect.stringMatching(/this computer/i) });
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    for (const resolve of pending.splice(0)) resolve({ ok: true, answer: "Done.", usage: null });
    expect(await first).toMatchObject({ outcome: "answered" });
    expect(await second).toMatchObject({ outcome: "answered" });
    const third = supervising.askSideQuestion(THIRD_RUN_ID, "Four?");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.splice(0).forEach((resolve) => resolve({ ok: false, failure: "timed_out", reason: "Too slow.", usage: SPENT }));
    expect(await third).toEqual({ outcome: "timed_out", reason: "Too slow.", usage: SPENT });
  });

  it("passes on why a question failed, and what it spent", async () => {
    const { driver } = sideQuestionDriver(async () => ({ ok: false, failure: "failed", reason: "The fork ran out of turns.", usage: SPENT }));
    const { supervising, until } = await supervisor(driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "hello", urgent: true });
    await until("turn_ended");

    expect(await supervising.askSideQuestion(RUN_ID, "What are you doing?")).toEqual({ outcome: "failed", reason: "The fork ran out of turns.", usage: SPENT });
  });

  it("cuts a long answer short, and says so", async () => {
    const long = "x".repeat(SIDE_QUESTION_LIMITS.answerLength + 5);
    const { driver } = sideQuestionDriver(async () => ({ ok: true, answer: long, usage: SPENT }));
    const { supervising, until } = await supervisor(driver);
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "hello", urgent: true });
    await until("turn_ended");

    const answered = await supervising.askSideQuestion(RUN_ID, "Everything?");
    expect(answered).toMatchObject({ outcome: "answered", truncated: true, usage: SPENT });
    expect(answered.outcome === "answered" ? answered.answer.length : 0).toBe(SIDE_QUESTION_LIMITS.answerLength);
  });
});
