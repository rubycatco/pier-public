import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BackgroundProcesses } from "../../background/backgroundProcesses.ts";
import { fileMemory, gitMemory, type AgentMemory } from "../../memory/agentMemory.ts";
import { LoginGate, loginGates } from "../../runtime/loginGate.ts";
import type { RunEvent, RunSpec } from "../runSupervisor.ts";
import { runnerDigest } from "../../link/runnerDigest.ts";
import { HOST_PROTOCOLS, line, readMessages, type FromProcess, type ToProcess } from "./hostProtocol.ts";
import { findRunProcesses, killRunProcesses, type SweepOptions, type SweepResult } from "../processSweep.ts";
import { processRecordPath } from "./runProcess.ts";
import { unsentPath } from "./unsent.ts";
import { endRunProcesses } from "./endRunProcesses.ts";
import { startRunProcesses, type RunProcesses, type RunProcessesOptions } from "./runProcesses.ts";

/** The real sweep, unless a test says that something outlives it. */
vi.mock("../processSweep.ts", async (original) => {
  const real = await original<typeof import("../processSweep.ts")>();
  return { ...real, killRunProcesses: vi.fn(real.killRunProcesses) };
});

const RUN_ID = "5e000000-0000-4000-8000-0000000000a1";
const NEXT_RUN_ID = "5e000000-0000-4000-8000-0000000000a2";
const SERVER_URL = "http://127.0.0.1:1";
const RUNNER_TOKEN = "pier_rnr_example";
const SECRET = "a-secret-of-the-process";
const USAGE = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

let home: string;
/** The Runs' processes left behind, in the order the daemon before recorded them. */
let leftProcesses: { readonly runId: string; readonly server: Server; readonly sockets: Set<Socket> }[] = [];
/** Connections to the process that closed, by either side. */
let disconnected = 0;
/** What a test started as a Run's escaped process, killed after it whatever happened. */
const escapes: ChildProcess[] = [];

/** A process the Run started and left behind, which carries its id; `ignoringTerm` takes a sweep's grace period. */
function escapedProcess(ignoringTerm = false): ChildProcess {
  const script = `${ignoringTerm ? "process.on('SIGTERM', () => {}); " : ""}setInterval(() => {}, 1000)`;
  const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, PIER_RUN_ID: RUN_ID }, stdio: "ignore" });
  escapes.push(child);
  return child;
}
const ended = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
let processes: RunProcesses | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-run-processes-"));
  disconnected = 0;
});
afterEach(async () => {
  for (const child of escapes.splice(0)) child.kill("SIGKILL");
  vi.restoreAllMocks();
  vi.mocked(killRunProcesses).mockReset();
  await processes?.close();
  processes = undefined;
  await goAway();
  await rm(home, { recursive: true, force: true });
});

/** A Run's process left by a daemon before, which answers the next one's hello with `answer`. */
async function leftBehind(answer: (socket: Socket) => void, runId = RUN_ID): Promise<ToProcess[]> {
  const heard: ToProcess[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    readMessages<ToProcess>(
      socket,
      (message) => {
        heard.push(message);
        if (message.type === "hello" && message.secret === SECRET) answer(socket);
      },
      () => socket.destroy(),
    );
    socket.on("error", () => undefined);
    socket.on("close", () => (disconnected += 1));
  });
  leftProcesses.push({ runId, server, sockets });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The process listens on no port.");
  await mkdir(join(home, "runs", runId), { recursive: true });
  const record = { run_id: runId, pid: process.pid, port: address.port, secret: SECRET, protocols: HOST_PROTOCOLS, version: "test" };
  await writeFile(processRecordPath(home, runId), JSON.stringify(record));
  await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: leftProcesses.map((left) => left.runId) }));
  return heard;
}

/** The processes go: they close their connections and listen no more. */
async function goAway(): Promise<void> {
  for (const { server, sockets } of leftProcesses.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Takes over what was left, with `events` collecting what the Runs reported. */
async function takeOver(events: RunEvent[], options: Partial<RunProcessesOptions> = {}): Promise<RunProcesses> {
  processes = await startRunProcesses({
    serverUrl: SERVER_URL,
    runnerToken: RUNNER_TOKEN,
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "test",
    onEvent: (runId, event) => {
      if (runId === RUN_ID) events.push(event);
    },
    persisted: () => Promise.resolve(),
    launch: () => {
      throw new Error("This test starts no Run.");
    },
    ...options,
  });
  return processes;
}

/** A turn that failed, on whichever account its session was opened. */
const turnEnded = (reason: string): RunEvent => ({
  kind: "turn_ended",
  outcome: { kind: "failed", failure: "quota", reason },
  sessionId: "conversation",
  usage: USAGE,
  deliveredThrough: 1,
  contextTokens: null,
  endedAt: 0,
});
const given = (deliverySeq: number): RunEvent => ({ kind: "given", messageIds: [`m${deliverySeq}`], deliverySeq });
type Hello = Extract<FromProcess, { type: "hello" }>;
const hello = (
  events: Hello["events"],
  {
    runId = RUN_ID,
    taskRef,
    runnerToken = RUNNER_TOKEN,
    started = true,
    atWork,
    memoryTurns,
  }: { runId?: string; taskRef?: string; runnerToken?: string; started?: boolean; atWork?: boolean; memoryTurns?: Hello["memory_turns"] } = {},
): FromProcess => ({
  type: "hello",
  protocol: 1,
  run_id: runId,
  version: "test",
  handle: "ada",
  ...(taskRef === undefined ? {} : { task_ref: taskRef }),
  runtime: "claude",
  server_url: SERVER_URL,
  runner: runnerDigest(runnerToken),
  state: {
    started,
    receivedThrough: 1,
    ...(atWork === undefined ? {} : { activity: { atWork, lastActivityAt: 0, summary: null, lastRuntimeEventAt: null } }),
  },
  events,
  ...(memoryTurns === undefined ? {} : { memory_turns: memoryTurns }),
});
const leftRunIds = async (): Promise<unknown> => (JSON.parse(await readFile(join(home, "active-runs.json"), "utf8")) as { run_ids: unknown }).run_ids;
const failed: RunEvent = { kind: "stopped", reason: "failed", usage: USAGE };

describe("a daemon taking over a Run's process (T-1138)", () => {
  it("hears what the process says right after its hello, in the same packet or split across two", async () => {
    const heard = await leftBehind((socket) => {
      const state = line({ type: "state", state: { started: true, receivedThrough: 2 } });
      // All at once, as TCP may hand them over: the hello, a call it still waits on, a report, half a message.
      socket.write(
        line(hello([{ seq: 1, event: given(1) }])) +
          line({ type: "call", id: 7, call: { kind: "debug_record", runId: RUN_ID, code: "E1" } }) +
          line({ type: "event", seq: 2, event: given(2) }) +
          state.slice(0, 10),
      );
      setTimeout(() => socket.write(state.slice(10)), 50);
    });
    const events: RunEvent[] = [];
    const taken = await takeOver(events);

    expect(taken.recoveredRunIds).toEqual([]);
    await vi.waitFor(() => expect(taken.receivedThrough(RUN_ID)).toBe(2));
    expect(events).toEqual([given(1), given(2)]);
    await vi.waitFor(() => {
      expect(heard).toContainEqual({ type: "answer", id: 7, ok: true, value: null });
      expect(heard).toContainEqual({ type: "ack", through: 2 });
    });
    // Not paused here, whatever the daemon before said.
    expect(heard).toContainEqual({ type: "draining", on: false });
  });

  it("says in the log which Run took long to answer, and takes it over all the same (T-2376)", async () => {
    const said = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const now = Date.now;
    await leftBehind((socket) => {
      vi.spyOn(Date, "now").mockImplementation(() => now() + 2_000);
      socket.write(line(hello([])));
    });
    const taken = await takeOver([]);
    expect(taken.recoveredRunIds).toEqual([]);
    expect(said.mock.calls.flat().join("\n")).toMatch(new RegExp(`Run ${RUN_ID}: its process took 2\\.\\d s to answer\\.`));
  });

  it("does not say that a Run answered which refused after as long (T-2376)", async () => {
    const said = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const now = Date.now;
    await leftBehind((socket) => {
      vi.spyOn(Date, "now").mockImplementation(() => now() + 2_000);
      socket.write(line({ type: "refused", reason: "not now" }));
    });
    const taken = await takeOver([]);
    expect(taken.recoveredRunIds).toEqual([RUN_ID]);
    const log = said.mock.calls.flat().join("\n");
    expect(log).toContain("cannot be taken over (not now)");
    expect(log).not.toContain("to answer");
  });

  it("acknowledges no report whose frame could not be kept, so that the process keeps it", async () => {
    const heard = await leftBehind((socket) => socket.write(line(hello([{ seq: 1, event: given(1) }]))));
    const events: RunEvent[] = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await takeOver(events, { persisted: () => Promise.reject(new Error("The disk is full.")) });

    await vi.waitFor(() => expect(events).toEqual([given(1)]));
    await sleep(200);
    expect(heard.filter((message) => message.type === "ack")).toEqual([]);
  });

  it("tries again to keep a report until it can, then acknowledges it, with nothing more said by the process (T-1598)", async () => {
    const stopped: RunEvent = { kind: "stopped", reason: "idle", usage: USAGE };
    const heard = await leftBehind((socket) => socket.write(line(hello([])) + line({ type: "event", seq: 1, event: stopped })));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const events: RunEvent[] = [];
    const persisted = vi.fn(() => Promise.resolve()).mockRejectedValueOnce(new Error("The disk is full."));
    await takeOver(events, { persisted });

    // The process of a Run that stopped waits for just this to exit.
    await vi.waitFor(() => expect(heard).toContainEqual({ type: "ack", through: 1 }), { timeout: 10_000 });
    expect(persisted).toHaveBeenCalledTimes(2);
    expect(events).toEqual([stopped]);
  });

  it("acknowledges one Run's reports while another's are not kept yet (T-1598)", async () => {
    const slow = await leftBehind((socket) => socket.write(line(hello([{ seq: 1, event: given(1) }]))));
    const quick = await leftBehind((socket) => socket.write(line(hello([{ seq: 1, event: given(1) }], { runId: NEXT_RUN_ID }))), NEXT_RUN_ID);
    const kept = Promise.withResolvers<void>();
    // The first Run's come first: they are kept only once `kept` is.
    await takeOver([], { persisted: vi.fn(() => Promise.resolve()).mockReturnValueOnce(kept.promise) });

    await vi.waitFor(() => expect(quick).toContainEqual({ type: "ack", through: 1 }));
    expect(slow.filter((message) => message.type === "ack")).toEqual([]);
    kept.resolve();
    await vi.waitFor(() => expect(slow).toContainEqual({ type: "ack", through: 1 }));
  });

  it("acknowledges again what a process that comes back never heard was kept, and hands it on once (T-1598)", async () => {
    const sockets: Socket[] = [];
    const heard = await leftBehind((socket) => {
      sockets.push(socket);
      socket.write(line(hello([{ seq: 1, event: given(1) }])));
    });
    const events: RunEvent[] = [];
    await takeOver(events);
    const acks = (): number => heard.filter((message) => message.type === "ack").length;
    await vi.waitFor(() => expect(acks()).toBe(1));

    // As if the acknowledgement had gone with the connection.
    sockets[0]?.destroy();
    await vi.waitFor(() => expect(acks()).toBe(2));
    expect(events).toEqual([given(1)]);
  });

  it("says of a turn's end reported before the Runs know of a sign-in an earlier daemon left that the account changed, also from a process that went (T-2265)", async () => {
    let unsettled = true;
    const asked: unknown[] = [];
    const loginUnsettled = (runtime: unknown): boolean => {
      asked.push(runtime);
      return unsettled;
    };
    let live!: Socket;
    await leftBehind((socket) => {
      live = socket;
      socket.write(line(hello([{ seq: 1, event: turnEnded("limit") }])));
    });
    // Its process went before this daemon came, and left what it had not been able to say.
    await mkdir(join(home, "runs", NEXT_RUN_ID), { recursive: true });
    await writeFile(unsentPath(home, NEXT_RUN_ID), JSON.stringify({ runner: runnerDigest(RUNNER_TOKEN), runtime: "codex", events: [given(1), turnEnded("limit")] }));
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_ID, NEXT_RUN_ID] }));

    const heard: [string, RunEvent][] = [];
    await takeOver([], { loginUnsettled, onEvent: (runId: string, event: RunEvent) => void heard.push([runId, event]) });
    const endsOf = (runId: string) => heard.filter(([of, { kind }]) => of === runId && kind === "turn_ended").map(([, event]) => event);
    await vi.waitFor(() => expect([endsOf(RUN_ID).length, endsOf(NEXT_RUN_ID).length]).toEqual([1, 1]));
    expect(endsOf(RUN_ID)).toMatchObject([{ accountSwitched: true }]);
    expect(endsOf(NEXT_RUN_ID)).toMatchObject([{ accountSwitched: true }]);
    expect(asked.toSorted()).toEqual(["claude", "codex"]);
    expect(heard).toContainEqual([NEXT_RUN_ID, given(1)]);

    unsettled = false;
    live.write(line({ type: "event", seq: 2, event: turnEnded("later") }));
    await vi.waitFor(() => expect(endsOf(RUN_ID)).toHaveLength(2));
    expect(endsOf(RUN_ID)[1]).not.toHaveProperty("accountSwitched");
  });

  it("lets go of a sign-in open whose connection went while a switch held it back, so that the next switch begins (T-1598)", async () => {
    const gate = new LoginGate();
    const switching = Promise.withResolvers<void>();
    const first = gate.switch(() => switching.promise);
    const sockets: Socket[] = [];
    const heard = await leftBehind((socket) => {
      sockets.push(socket);
      // Not answered, so asked again as it comes back: the same call, and the same open.
      socket.write(line(hello([])) + line({ type: "call", id: 5, call: { kind: "login_open", runtime: "claude", token: "an-open" } }));
    });
    await takeOver([], { loginOf: () => gate });
    await vi.waitFor(() => expect(heard.some((message) => message.type === "draining")).toBe(true));
    sockets[0]?.destroy();
    await vi.waitFor(() => expect(heard.filter((message) => message.type === "draining" || message.type === "hello")).toHaveLength(3));
    await sleep(100);
    const answers = (): ToProcess[] => heard.filter((message) => message.type === "answer");
    expect(answers()).toEqual([]);

    switching.resolve();
    await first;
    await vi.waitFor(() => expect(answers()).toEqual([{ type: "answer", id: 5, ok: true, value: 0 }]));
    // The open it was told of holds the next switch back, until the process says it opened.
    let begun = false;
    const second = gate.switch(async () => void (begun = true));
    await sleep(100);
    expect(begun).toBe(false);
    sockets[1]?.write(line({ type: "call", id: 6, call: { kind: "login_opened", token: "an-open" } }));
    await second;
    expect(begun).toBe(true);
  });

  it("answers at once a Run that an earlier daemon began, which still asks before it opens a session on Claude (T-2390)", async () => {
    const heard = await leftBehind((socket) => {
      socket.write(line(hello([])) + line({ type: "call", id: 5, call: { kind: "login_open", runtime: "claude", token: "an-open" } }));
      socket.write(line({ type: "call", id: 6, call: { kind: "login_opened", token: "an-open" } }));
    });
    const gates = loginGates();
    await takeOver([], { loginOf: (runtime: string) => gates.get(runtime) });
    await vi.waitFor(() =>
      expect(heard.filter((message) => message.type === "answer")).toEqual([
        { type: "answer", id: 5, ok: true, value: 0 },
        { type: "answer", id: 6, ok: true, value: null },
      ]),
    );
  });

  it("starts the next Run of a Task whose Run stopped itself only once its process has gone", async () => {
    const stopped: RunEvent = { kind: "stopped", reason: "idle", usage: USAGE };
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9" })) + line({ type: "event", seq: 1, event: stopped })));
    const events: RunEvent[] = [];
    const launched = vi.fn(() => {
      throw new Error("launched");
    });
    const taken = await takeOver(events, { launch: launched });
    await vi.waitFor(() => expect(events).toEqual([stopped]));

    // The server heard of the stop and gives the Task to a new Run at once.
    const started = taken
      .start({ runId: NEXT_RUN_ID, runtime: "claude", handle: "ada", agentDir: join(home, "agents", "ada"), taskRef: "T-9" })
      .then(
        () => "started",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    await sleep(300);
    expect(launched).not.toHaveBeenCalled();

    await goAway();
    expect(await started).toBe("launched");
    expect(launched).toHaveBeenCalledOnce();
  });

  it("starts the next Run of a Task whose process went only once what it left is swept, also after a stop", async () => {
    // What the Run started and left behind, which takes the sweep's grace period to end.
    const escaped = escapedProcess(true);
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9", atWork: true }))));
    const order: string[] = [];
    const taken = await takeOver([], {
      killGraceMs: 600,
      onEvent: (_runId, event) => order.push(event.kind),
      launch: () => {
        order.push("launched");
        throw new Error("launched");
      },
    });
    expect(taken.activity().map((each) => each.runId)).toEqual([RUN_ID]);

    // It crashes; the server, which fenced it meanwhile, stops it and gives the Task to a new Run.
    await goAway();
    await vi.waitFor(() => expect(taken.activity()).toEqual([]), { timeout: 5_000, interval: 5 });
    await taken.stop(RUN_ID, "fenced");
    await taken
      .start({ runId: NEXT_RUN_ID, runtime: "claude", handle: "ada", agentDir: join(home, "agents", "ada"), taskRef: "T-9" })
      .catch(() => undefined);
    expect(order).toEqual(["stopped", "launched"]);
    await vi.waitFor(() => expect(ended(escaped)).toBe(true));
  });

  it("answers what a Run asked before it closes, and leaves what is asked later to the next daemon", async () => {
    let socketOfRun: Socket | undefined;
    const heard = await leftBehind((socket) => {
      socketOfRun = socket;
      socket.write(line(hello([])) + line({ type: "call", id: 3, call: { kind: "bg_start", request: { name: "serve", agentHandle: "ada", runId: RUN_ID, command: ["serve"], cwd: home } } }));
    });
    let recorded!: () => void;
    const background = {
      start: vi.fn(() => new Promise((resolve) => (recorded = () => resolve({ id: "bg-1" })))),
    } as unknown as BackgroundProcesses;
    const taken = await takeOver([], { background });
    await vi.waitFor(() => expect(background.start).toHaveBeenCalledOnce());

    let closed = false;
    const closing = taken.close().then(() => (closed = true));
    socketOfRun?.write(line({ type: "call", id: 4, call: { kind: "debug_record", runId: RUN_ID, code: "E1" } }));
    await sleep(100);
    expect(closed).toBe(false);

    recorded();
    await closing;
    await vi.waitFor(() => expect(disconnected).toBe(1));
    expect(heard.filter((message) => message.type === "answer")).toEqual([{ type: "answer", id: 3, ok: true, value: { id: "bg-1" } }]);
  });

  it("sweeps on uninstalling what a Run left running, also when its own process had gone", async () => {
    const escaped = escapedProcess();
    // The Run's process went with no daemon to sweep what it started: only its id is left.
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_ID] }));
    await vi.waitFor(() => expect(escaped.pid).toBeDefined());

    expect(await endRunProcesses(home, 100)).toBe(0);
    await vi.waitFor(() => expect(ended(escaped)).toBe(true), { timeout: 3_000 });
  });

  it("ends a Run of another pairing, and sends nothing of it, not even the reports in its hello", async () => {
    const heard = await leftBehind((socket) => socket.write(line(hello([{ seq: 1, event: given(1) }], { runnerToken: "pier_rnr_paired-before" }))));
    const events: RunEvent[] = [];
    const taken = await takeOver(events);

    expect(taken.recoveredRunIds).toEqual([]);
    expect(events).toEqual([]);
    expect(taken.activity()).toEqual([]);
    expect(heard.filter((message) => message.type !== "hello")).toEqual([]);
    await vi.waitFor(() => expect(disconnected).toBe(1));
    expect(existsSync(join(home, "runs", RUN_ID))).toBe(false);
    expect(await leftRunIds()).toEqual([]);
  });

  it("ends a Run that was still starting when the daemon before went, before it says which Runs it has", async () => {
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9", started: false }))));
    const events: RunEvent[] = [];
    const taken = await takeOver(events);

    // Ended before `startRunProcesses` settles, which is before the daemon announces itself.
    expect(taken.recoveredRunIds).toEqual([RUN_ID]);
    expect(events).toEqual([failed]);
    expect(taken.activity()).toEqual([]);
    await vi.waitFor(() => expect(disconnected).toBe(1));
  });

  it("tells the agent's memory of every turn under way in the Runs it takes over before it serves any memory call", async () => {
    const directory = join(home, "agents", "ada");
    // The first Run's session ended its turn as the daemon before went; in the second Run, the agent's other session
    // is in a turn that began then, and goes on. That process answers last.
    await leftBehind((socket) =>
      socket.write(line(hello([])) + line({ type: "call", id: 1, call: { kind: "memory", handle: "ada", directory, method: "afterTurn", args: ["first", true] } })),
    );
    await leftBehind((socket) => {
      const turns = [{ handle: "ada", directory, session_id: "second", tidying: true }];
      setTimeout(() => socket.write(line(hello([], { runId: NEXT_RUN_ID, memoryTurns: turns }))), 100);
    }, NEXT_RUN_ID);
    const asked: string[] = [];
    const memory: AgentMemory = {
      ...fileMemory(directory),
      afterTurn: async (sessionId) => {
        asked.push(`afterTurn ${sessionId}`);
      },
      turnGoesOn: async (sessionId, tidying) => {
        asked.push(`turnGoesOn ${sessionId}${tidying ? ", a tidy" : ""}`);
      },
    };
    await takeOver([], { openMemory: () => memory });

    // Else the first session's turn would count as one alone, and what the second wrote meanwhile as the first's.
    await vi.waitFor(() => expect(asked).toEqual(["turnGoesOn second, a tidy", "afterTurn first"]));
  });

  it.each([
    ["sends what a process that went left unsent, when it worked for this runner", RUNNER_TOKEN, [given(1), failed]],
    ["sends nothing a process of another pairing left unsent", "pier_rnr_paired-before", []],
  ] as const)("%s", async (_name, runnerToken, expected) => {
    await leftBehind(() => undefined);
    await goAway();
    await writeFile(unsentPath(home, RUN_ID), JSON.stringify({ runner: runnerDigest(runnerToken), events: [given(1)] }));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const events: RunEvent[] = [];
    await takeOver(events);

    expect(events).toEqual(expected);
    await vi.waitFor(async () => expect(await leftRunIds()).toEqual([]));
    expect(existsSync(join(home, "runs", RUN_ID))).toBe(false);
  });
});

/** The Run `spec` of `start` names, for the Task. */
const nextRun = (taskRef: string, runId = NEXT_RUN_ID) => ({ runId, runtime: "claude" as const, handle: "ada", agentDir: join(home, "agents", "ada"), taskRef });
/** What became of `work`: "ok", or why it failed. */
const outcomeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "ok",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
const launched = (): never => {
  throw new Error("launched");
};
const callsOf = (heard: ToProcess[]): string[] => heard.flatMap((message) => (message.type === "call" ? [message.call.kind] : []));

describe("what agents' memory signs in to the server with", () => {
  it("is not there from an earlier daemon, is written when there is memory to exchange, and goes as the daemon stops", async () => {
    const [directory, gitDirectory] = [join(home, "agents", "ada"), join(home, "memory", "ada.git")];
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "MEMORY.md"), "never given to the server\n");
    await gitMemory({ handle: "ada", directory, gitDirectory, remoteUrl: `${SERVER_URL}/ada.git`, log: () => {} }).bringUpToDate();
    const signIn = async (): Promise<string[]> => (await readdir(join(home, "memory"))).filter((name) => name !== "ada.git");
    await writeFile(join(home, "memory", "remote.config"), "of an earlier pairing");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { welcomed, close } = await takeOver([]);
    expect(await signIn()).toEqual([]);
    welcomed();
    await vi.waitFor(async () => expect(await signIn()).toEqual(["remote.config"]), { timeout: 10_000, interval: 10 });
    expect(await readFile(join(home, "memory", "remote.config"), "utf8")).toContain(`Authorization: Bearer ${RUNNER_TOKEN}`);
    await close();
    expect(await signIn()).toEqual([]);
  });
});

describe("the limit of a stop (T-1598)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("ends a Run that hears it and never answers, and only that one", async () => {
    const heard = await leftBehind((socket) => socket.write(line(hello([], { atWork: true }))));
    await leftBehind((socket) => socket.write(line(hello([], { runId: NEXT_RUN_ID, atWork: true }))), NEXT_RUN_ID);
    const events: RunEvent[] = [];
    const taken = await takeOver(events, { stopLimits: { stopMs: 300 } });

    await taken.stop(RUN_ID, "requested");
    expect(callsOf(heard)).toEqual(["stop"]);
    // It said nothing of how it stopped.
    expect(events).toEqual([failed]);
    expect(taken.activity().map((each) => each.runId)).toEqual([NEXT_RUN_ID]);
    await vi.waitFor(async () => expect(await leftRunIds()).toEqual([NEXT_RUN_ID]));
  });

  it("counts from when the stop is asked for, not from when a delivery it does not answer lets the stop through", async () => {
    const heard = await leftBehind((socket) => socket.write(line(hello([], { atWork: true }))));
    const events: RunEvent[] = [];
    const taken = await takeOver(events, { stopLimits: { stopMs: 300 } });

    const delivered = taken.deliver(RUN_ID, { text: "hello", urgent: true });
    taken.stopAsked(RUN_ID);
    // As the daemon does, one thing after another for a Run.
    expect(await delivered).toBe("closed");
    await taken.stop(RUN_ID, "requested");
    expect(callsOf(heard)).toEqual(["deliver"]);
    expect(events).toEqual([failed]);
  });

  it("is not moved by asking again", async () => {
    await leftBehind((socket) => socket.write(line(hello([]))));
    const taken = await takeOver([], { stopLimits: { stopMs: 500 } });
    const again = setInterval(() => taken.stopAsked(RUN_ID), 50);
    try {
      await taken.stop(RUN_ID, "requested");
    } finally {
      clearInterval(again);
    }
    expect(taken.activity()).toEqual([]);
  });

  it("lets a Run that is starting start first", async () => {
    // Its worktree is set up for longer than the limit; then it does not answer the stop.
    const heard: ToProcess[][] = [];
    const setUp = Promise.withResolvers<void>();
    const taken = await takeOver([], {
      stopLimits: { stopMs: 200 },
      launch: ({ spec }) =>
        void leftBehind((socket) => {
          socket.write(line(hello([], { runId: spec.runId, taskRef: "T-9" })));
          readMessages<ToProcess>(
            socket,
            (message) => {
              if (message.type === "call" && message.call.kind === "start") void setUp.promise.then(() => socket.write(line({ type: "answer", id: message.id, ok: true, value: null })));
            },
            () => undefined,
          );
        }, spec.runId).then((messages) => heard.push(messages)),
    });
    const started = outcomeOf(taken.start(nextRun("T-9")));
    await vi.waitFor(() => expect(callsOf(heard[0] ?? [])).toEqual(["start"]));
    const stopped = taken.stop(NEXT_RUN_ID, "requested");
    await sleep(600);
    expect(disconnected).toBe(0);

    setUp.resolve();
    expect(await started).toBe("ok");
    await stopped;
    expect(callsOf(heard[0] ?? [])).toEqual(["start", "stop"]);
    expect(disconnected).toBe(1);
  });

  it("ends a Run that never says it started, after a limit of its own", async () => {
    const heard: ToProcess[][] = [];
    const taken = await takeOver([], {
      stopLimits: { stopMs: 100, stopStartingMs: 700 },
      launch: ({ spec }) => void leftBehind((socket) => socket.write(line(hello([], { runId: spec.runId, taskRef: "T-9" }))), spec.runId).then((messages) => heard.push(messages)),
    });
    const started = outcomeOf(taken.start(nextRun("T-9")));
    await vi.waitFor(() => expect(callsOf(heard[0] ?? [])).toEqual(["start"]));
    await taken.stop(NEXT_RUN_ID, "requested");
    expect(await started).toContain("its process went");
    expect(callsOf(heard[0] ?? [])).toEqual(["start"]);
  });

  it("does not pass once the daemon has closed: the Run is left to the next one", async () => {
    const escaped = escapedProcess();
    await leftBehind((socket) => socket.write(line(hello([]))));
    const events: RunEvent[] = [];
    const taken = await takeOver(events, { stopLimits: { stopMs: 300 } });
    taken.stopAsked(RUN_ID);
    await taken.close();

    await sleep(900);
    expect(ended(escaped)).toBe(false);
    expect(events).toEqual([]);
    expect(await leftRunIds()).toEqual([RUN_ID]);
  });
});

/** The start of the next Run, in a Task or not, and whether its process was launched. */
function next(taken: RunProcesses, launches: string[], taskRef: string | undefined, extra: Partial<RunSpec> = {}) {
  const { taskRef: _none, ...conversation } = nextRun("T-9");
  const work = outcomeOf(taken.start({ ...conversation, ...(taskRef === undefined ? {} : { taskRef }), ...extra }));
  return { work, launched: () => launches.length > 0 };
}

describe("a Run that goes on with a session of another account (T-2322)", () => {
  const OTHER_RUN_ID = "5e000000-0000-4000-8000-0000000000a3";
  const FROM = { name: "team-1", who: "bob" };
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it.each([undefined, "T-9"])("starts only once the process that had it is gone, whether it was stopped, ended itself or was never told to (%s)", async (taskRef) => {
    const of = taskRef === undefined ? {} : { taskRef };
    const heard = await leftBehind((socket) => socket.write(line(hello([], of))));
    const launches: string[] = [];
    const taken = await takeOver([], { stopLimits: { stopMs: 60_000 }, launch: ({ spec }) => (launches.push(spec.runId), launched()) });
    // It says it stopped, and its process is still there.
    const { work, launched: begun } = next(taken, launches, taskRef, { resume: "of-team-1", resumeAccount: FROM });
    await vi.waitFor(() => expect(callsOf(heard)).toEqual(["stop"]));
    await sleep(100);
    expect(begun()).toBe(false);

    await goAway();
    expect(await work).toBe("launched");
    expect(launches).toEqual([NEXT_RUN_ID]);
  });

  it("waits for no other agent's, for none of the agent's other work, and not at all when it goes on where it was", async () => {
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9" }))));
    await leftBehind((socket) => socket.write(line(hello([], { runId: OTHER_RUN_ID }))), OTHER_RUN_ID);
    const launches: string[] = [];
    const taken = await takeOver([], { launch: ({ spec }) => (launches.push(spec.runId), launched()) });

    expect(await next(taken, launches, "T-10", { resume: "of-team-1", resumeAccount: FROM }).work).toBe("launched");
    expect(await next(taken, launches, undefined, { handle: "keel", resume: "of-team-1", resumeAccount: FROM }).work).toBe("launched");
    expect(await next(taken, launches, undefined, { resume: "its-own" }).work).toBe("launched");
    expect(disconnected).toBe(0);
  });
});

describe("what a Run leaves running (T-1598)", () => {
  /** Pids nobody has: were one signalled, `process.kill` would be called with it. */
  const OUTLIVING = [2 ** 30, 2 ** 30 + 1];
  /** Has something of RUN_ID outlive each sweep, until it is called off. */
  async function outliving(): Promise<() => void> {
    const { killRunProcesses: real } = await vi.importActual<typeof import("../processSweep.ts")>("../processSweep.ts");
    let outlives = true;
    vi.mocked(killRunProcesses).mockImplementation(
      (runId: string, options?: SweepOptions): Promise<SweepResult> => (outlives && runId === RUN_ID ? Promise.resolve({ killed: [], survivors: OUTLIVING }) : real(runId, options)),
    );
    return () => (outlives = false);
  }
  beforeEach(() => {
    for (const method of ["error", "info"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  });

  it("is looked for again until it is gone, and only then is the Run forgotten; it is reported stopped at once", async () => {
    const callOff = await outliving();
    const kill = vi.spyOn(process, "kill");
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_ID] }));
    const events: RunEvent[] = [];
    await takeOver(events);
    expect(events).toEqual([failed]);
    await vi.waitFor(() => expect(vi.mocked(killRunProcesses).mock.calls.filter(([runId]) => runId === RUN_ID).length).toBeGreaterThan(1), { timeout: 10_000 });
    expect(await leftRunIds()).toEqual([RUN_ID]);

    callOff();
    await vi.waitFor(async () => expect(await leftRunIds()).toEqual([]), { timeout: 10_000 });
    expect(events).toEqual([failed]);
    // Found by the Run's id each time, never by a pid seen before.
    expect(kill.mock.calls.filter(([pid]) => OUTLIVING.includes(Math.abs(pid)))).toEqual([]);
  });

  it("is seen to by the next daemon when this one closes before it is gone", async () => {
    const callOff = await outliving();
    await writeFile(join(home, "active-runs.json"), JSON.stringify({ run_ids: [RUN_ID] }));
    const first = await takeOver([]);
    await first.close();
    expect(await leftRunIds()).toEqual([RUN_ID]);

    callOff();
    await takeOver([]);
    await vi.waitFor(async () => expect(await leftRunIds()).toEqual([]));
  });

  it("keeps its Task's next Run waiting, then has it refused by name, and holds up no other Task", async () => {
    const callOff = await outliving();
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9" }))));
    const taken = await takeOver([], { launch: launched, stopLimits: { leftoversMs: 300 } });
    await goAway();
    await taken.stop(RUN_ID, "requested");

    const refused = await outcomeOf(taken.start(nextRun("T-9")));
    for (const said of ["T-9", RUN_ID, ...OUTLIVING.map(String)]) expect(refused).toContain(said);
    expect(await outcomeOf(taken.start(nextRun("T-10")))).toBe("launched");
    // Nor is the worktree it may still work in removed.
    expect(await taken.settleWorkspace({ taskRef: "T-9", repoPath: home, path: join(home, "worktrees", "T-9") })).toBeUndefined();

    callOff();
    await vi.waitFor(async () => expect(await outcomeOf(taken.start(nextRun("T-9")))).toBe("launched"), { timeout: 10_000 });
  });

  it("keeps its Task's next Run waiting also when the Run went by itself and nobody asked to stop it", async () => {
    // It takes the sweep's grace period to end.
    const escaped = escapedProcess(true);
    await leftBehind((socket) => socket.write(line(hello([], { taskRef: "T-9", atWork: true }))));
    const order: string[] = [];
    const taken = await takeOver([], {
      killGraceMs: 600,
      onEvent: (_runId, event) => order.push(event.kind),
      launch: () => {
        order.push("launched");
        launched();
      },
    });
    await vi.waitFor(async () => expect(await findRunProcesses(RUN_ID)).toContain(escaped.pid), { timeout: 10_000 });

    // A delivery under way is lost with it, which the server hears first, and gives the Task to a new Run.
    const delivered = taken.deliver(RUN_ID, { text: "hello", urgent: true });
    await goAway();
    expect(await delivered).toBe("closed");
    expect(await outcomeOf(taken.start(nextRun("T-9")))).toBe("launched");
    expect(order).toEqual(["stopped", "launched"]);
  });
});

/** A process that answers each call `steer` as told: as one from before steers does, with no value (left out of the line), or with one. */
async function answeringSteers(value?: unknown): Promise<RunProcesses> {
  await leftBehind((socket) => {
    socket.write(line(hello([], { atWork: true })));
    readMessages<ToProcess>(
      socket,
      (message) => {
        if (message.type === "call" && message.call.kind === "steer") socket.write(line({ type: "answer", id: message.id, ok: true, value }));
      },
      () => undefined,
    );
  });
  const taken = await takeOver([]);
  await vi.waitFor(async () => expect(await leftRunIds()).toEqual([RUN_ID]));
  return taken;
}

describe("a steer handed to a Run's process (T-1462)", () => {
  it("counts as refused by a process of a version from before steers, which answers the call with nothing", async () => {
    const taken = await answeringSteers();
    expect(await taken.steer(RUN_ID, "T-7 先别合", "5e000000-0000-4000-8000-0000000000e1")).toBe("refused");
  });

  it("is what a process that steers says became of it", async () => {
    const taken = await answeringSteers("steered");
    expect(await taken.steer(RUN_ID, "T-7 先别合", "5e000000-0000-4000-8000-0000000000e1")).toBe("steered");
    expect(await taken.steer(NEXT_RUN_ID, "T-7 先别合", "5e000000-0000-4000-8000-0000000000e2")).toBe("closed");
  });
});
