/**
 * The daemon's side of Runs that run in processes of their own (T-1138): the same `RunSupervisor` the daemon
 * always had, with each Run in a process that outlives the daemon (`runProcess.ts`).
 *
 * - Starting a Run starts its process, detached in a process group of its own, from this daemon's version, and asks
 *   it to start the Run. `active-runs.json` lists it from before the process exists until what is left of it is gone.
 * - Closing the daemon leaves the processes running. The next daemon reads `active-runs.json`, connects to each
 *   process it lists, and hands on, before it tells the server anything, what the process reports and no daemon
 *   acknowledged. A process it cannot reach, or whose protocol it does not speak, is ended for certain (every
 *   process carrying the Run's id is killed and seen gone) before the Run is reported lost, so that no other Run
 *   takes the Task over while it still works there.
 * - A process of another version is asked to stop its Run once at rest, so that the next delivery resumes the
 *   session in this version.
 * - Each report is acknowledged once `persisted` says the frame made of it is kept where the next daemon finds it.
 * - The process asks here for what the machine's Runs share: the agent's memory, `pier bg`, the sign-in gate.
 * - Once a process has gone, everything still carrying its Run's id is killed (`processSweep.ts`), and its
 *   directory removed.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { SIDE_QUESTION_LIMITS } from "@pier/shared/protocol";

import type { MaintenanceNote } from "../../memory/agentMemory.ts";
import type { DebugLog } from "../debugLog.ts";
import type { BackgroundProcesses } from "../../background/backgroundProcesses.ts";
import { runnerDigest } from "../../link/runnerDigest.ts";
import type { ServerRelease } from "../../release/pierVersions.ts";
import type { LoginGate } from "../../runtime/loginGate.ts";
import type { RuntimeDriver, RuntimeKind } from "../../runtime/runtimeSession.ts";
import { signalSandboxAvailable } from "../../runtime/signalSandbox.ts";
import { settleTaskWorktree } from "../../workspaces/taskWorktree.ts";
import { loadActiveRuns } from "../activeRuns.ts";
import { findRunProcesses, killRunProcesses } from "../processSweep.ts";
import { pruneTranscripts } from "../transcripts.ts";
import {
  agentMemories,
  SIDE_QUESTIONS_AT_ONCE,
  type RunBusy,
  type RunEvent,
  type RunSpec,
  type RunSupervisor,
  type RunSupervisorOptions,
  type SideQuestionResult,
} from "../runSupervisor.ts";
import type { DeliveryResult, SteerResult } from "../runSessionTypes.ts";
import {
  HOST_PROTOCOLS,
  line,
  readMessages,
  type DaemonCall,
  type FromProcess,
  type ProcessCall,
  type RunProcessConfig,
  type RunProcessRecord,
  type RunProcessState,
  type ToProcess,
} from "./hostProtocol.ts";
import { processRecordPath, startRunProcess, unsentPath, type RunProcess } from "./runProcess.ts";

/** How long a process may take to listen once started, and a connection to say hello. */
const READY_WITHIN_MS = 30_000;
const HELLO_WITHIN_MS = 5_000;
/** How long a switch of a sign-in waits for each Run's process to say it knows, before it says how it went. */
const LOGIN_TOLD_WITHIN_MS = 2_000;
/** How long stopping a Run may take before what is left of it is killed. */
const STOP_WITHIN_MS = 60_000;
/** How long closing waits for what Runs asked to be done and answered, such as a background process being recorded. */
const SERVED_WITHIN_MS = 10_000;

/** Starts a Run's process for `config`; tests start one in this process instead. */
export type LaunchRunProcess = (config: RunProcessConfig) => void;

export interface RunProcessesOptions extends Omit<RunSupervisorOptions, "loginOf" | "inRunProcess" | "debug" | "background"> {
  readonly version: string;
  readonly buildSha?: string | undefined;
  /** The daemon's own sign-in gates (runtime/loginGate.ts). */
  readonly loginOf?: (kind: RuntimeKind) => LoginGate | undefined;
  /** The machine's `pier bg` processes. */
  readonly background?: BackgroundProcesses;
  /** The daemon's debug log, which Runs' processes record in and read (runs/debugLog.ts). */
  readonly debugLog?: DebugLog;
  /** Settles once every frame handed to the server link so far is kept where the next daemon finds it. */
  readonly persisted?: () => Promise<void>;
  /** Where a Run's process starts from: `dist/run.js` in the package, `runs/host/main.ts` in a checkout. */
  readonly processEntry?: string;
  /** How a Run's process is started. Default: `node <processEntry>` in a detached process group. */
  readonly launch?: LaunchRunProcess;
  readonly orphanLimitMs?: number;
  /** Tests only: the module a Run's process loads its scripted runtime from. */
  readonly driverModule?: string;
}

export interface RunProcesses extends RunSupervisor {
  /** The `delivery_seq` of the last delivery the Run's process received. */
  receivedThrough(runId: string): number;
  /** The server welcomed the daemon: it may run another release now. */
  welcomed(): void;
}

/** A Run's process that answered its hello. `listen` hears what it said next, from the first word after the hello. */
interface Reached {
  readonly socket: Socket;
  readonly hello: Extract<FromProcess, { type: "hello" }>;
  listen(onMessage: (message: FromProcess) => void): void;
}

interface Attached {
  readonly runId: string;
  readonly handle: string;
  readonly taskRef: string | undefined;
  readonly runtime: RuntimeKind;
  readonly version: string;
  readonly record: RunProcessRecord;
  socket: Socket | undefined;
  state: RunProcessState;
  /** The last report handed on. */
  seenThrough: number;
  stopped: boolean;
  stopping: boolean;
  readonly calls: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
  nextCall: number;
  /** Sign-in opens under way for the process, held until it says it opened. */
  readonly opens: Map<string, () => void>;
  readonly gone: Promise<void>;
  markGone(): void;
}

const isRunId = (id: string): boolean => /^[0-9a-f-]{36}$/i.test(id);

/** The daemon's environment for a Run's process: without its own `PIER_*`, with the Run's id so that a sweep finds it. */
function processEnvironment(runId: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIER_"))), PIER_RUN_ID: runId };
}

/** Starts `node <entry>` for the Run, in a process group of its own, writing to the daemon's log. */
function spawnRunProcess(entry: string, logPath: string): LaunchRunProcess {
  return (config) => {
    void (async () => {
      const log = await open(logPath, "a", 0o600);
      try {
        // The daemon's own flags, such as its memory limit, but not a debugger's port.
        const flags = process.execArgv.filter((flag) => !flag.startsWith("--inspect"));
        const child = spawn(process.execPath, [...flags, entry], {
          detached: true,
          stdio: ["pipe", log.fd, log.fd],
          env: processEnvironment(config.spec.runId),
        });
        child.stdin?.end(JSON.stringify(config));
        child.on("error", (error) => console.error(`Run ${config.spec.runId}: its process could not start.`, error));
        child.unref();
      } finally {
        await log.close();
      }
    })().catch((error: unknown) => console.error(`Run ${config.spec.runId}: its process could not start.`, error));
  };
}

/** The Run processes `runInThisProcess` started that have not ended. */
const inThisProcess = new Set<Promise<RunProcess | undefined>>();

/** Runs each Run's process in this one, the same in every other way: for tests, with their scripted runtimes. */
export function runInThisProcess(loadDriver?: (kind: RuntimeKind) => Promise<RuntimeDriver>): LaunchRunProcess {
  return (config) => {
    const started: Promise<RunProcess | undefined> = startRunProcess({
      config,
      ...(loadDriver === undefined ? {} : { loadDriver }),
      onExit: () => void inThisProcess.delete(started),
    }).catch((error: unknown) => {
      console.error(`Run ${config.spec.runId}: its process could not start.`, error);
      inThisProcess.delete(started);
      return undefined;
    });
    inThisProcess.add(started);
  };
}

/** Tests: ends the Runs `runInThisProcess` left running, as SIGTERM to their processes would. */
export async function endRunsInThisProcess(): Promise<void> {
  await Promise.all([...inThisProcess].map(async (started) => (await started)?.terminate()));
  inThisProcess.clear();
}

/**
 * Ends the Runs left running in their processes when no daemon is to take them over, as `pier daemon uninstall`
 * does: each is asked to stop as SIGTERM asks, which stops its Run and leaves its reports for a later daemon. Only a
 * process that still carries the Run's id is signalled. Then what every Run recorded here left running is swept, also
 * of one whose process had gone: a Run's process leaves that to its daemon, and none comes. Says how many were asked.
 */
export async function endRunProcesses(pierHome: string, waitMs = 10_000): Promise<number> {
  const runIds = (await loadActiveRuns(pierHome)).leftBehind.filter(isRunId);
  const asked: number[] = [];
  for (const runId of runIds) {
    const record = await readRecord(pierHome, runId);
    if (record === undefined || !(await findRunProcesses(runId)).includes(record.pid)) continue;
    try {
      process.kill(record.pid, "SIGTERM");
      asked.push(record.pid);
    } catch {
      // Gone meanwhile.
    }
  }
  for (const until = Date.now() + waitMs; asked.some(isAlive) && Date.now() < until; ) await sleep(50);
  for (const runId of runIds) {
    const { survivors } = await killRunProcesses(runId);
    if (survivors.length > 0) console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
  }
  return asked.length;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What a Run's process left unsent (runProcess.ts `leaveUnsent`): undefined when it worked for another runner. */
async function readUnsent(pierHome: string, runId: string, runner: string): Promise<RunEvent[] | undefined> {
  let left: { readonly runner?: string; readonly events?: RunEvent[] };
  try {
    left = JSON.parse(await readFile(unsentPath(pierHome, runId), "utf8")) as typeof left;
  } catch {
    return [];
  }
  return left.runner === runner && Array.isArray(left.events) ? left.events : undefined;
}

async function readRecord(pierHome: string, runId: string): Promise<RunProcessRecord | undefined> {
  try {
    return JSON.parse(await readFile(processRecordPath(pierHome, runId), "utf8")) as RunProcessRecord;
  } catch {
    return undefined;
  }
}

export async function startRunProcesses(options: RunProcessesOptions): Promise<RunProcesses> {
  const { pierHome } = options;
  if (options.launch === undefined && options.processEntry === undefined) throw new Error("Runs' processes need an entry or a launch.");
  const launch = options.launch ?? spawnRunProcess(options.processEntry ?? "", join(pierHome, "daemon.log"));
  if (options.launch === undefined && !signalSandboxAvailable()) {
    console.info("Runs here have processes of their own but no sandbox: a Run can still signal another Run's processes (macOS only).");
  }
  const memoryOf = agentMemories(options);
  /**
   * Once every Run left behind is taken over, or ended: only then does each agent's memory know every turn under
   * way, and memory calls are served. A turn that ends and is taken for one that ran alone would count what another
   * session wrote meanwhile as its own.
   */
  let markTakenOver!: () => void;
  const takenOver = new Promise<void>((resolve) => {
    markTakenOver = resolve;
  });
  const notes = new Map<string, MaintenanceNote>();
  const attached = new Map<string, Attached>();
  /** Runs being started here: their processes may not be listening yet. */
  const starting = new Set<string>();
  let draining = false;
  let closed = false;
  let sideQuestions = 0;
  const lostRunIds: string[] = [];
  /** Work on Runs whose processes went, which closing waits for: it writes in the daemon's home. */
  const tidying = new Set<Promise<unknown>>();
  const tidy = (work: Promise<unknown>): void => {
    tidying.add(work);
    void work.finally(() => tidying.delete(work));
  };

  await pruneTranscripts(pierHome);
  const activeRuns = await loadActiveRuns(pierHome);
  /** What this daemon's Runs, and what they leave, are bound to: a Run of another pairing is not taken over. */
  const runner = runnerDigest(options.runnerToken);

  /** What is done to a Task's worktrees and the start of its Runs happens one thing at a time. */
  const workByTask = new Map<string, Promise<unknown>>();
  const inTaskOrder = <T>(taskRef: string, work: () => Promise<T>): Promise<T> => {
    const done = (workByTask.get(taskRef) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => undefined);
    workByTask.set(taskRef, settled);
    void settled.then(() => {
      if (workByTask.get(taskRef) === settled) workByTask.delete(taskRef);
    });
    return done;
  };

  const send = (run: Attached, message: ToProcess): void => {
    if (run.socket !== undefined && !run.socket.destroyed) run.socket.write(line(message));
  };

  const call = <T>(run: Attached, daemonCall: DaemonCall): Promise<T> =>
    new Promise((resolve, reject) => {
      if (run.socket === undefined || run.socket.destroyed) return reject(new Error(`Run ${run.runId}: its process is not connected.`));
      const id = run.nextCall++;
      run.calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
      send(run, { type: "call", id, call: daemonCall });
    });

  /** Hands a report on, then acknowledges it once the frame made of it is kept. */
  let acks: Promise<void> = Promise.resolve();
  const handOn = (run: Attached, seq: number, event: RunEvent): void => {
    // Once the daemon is closing, the process keeps what it reports for the next one.
    if (closed || seq <= run.seenThrough) return;
    run.seenThrough = seq;
    if (event.kind === "stopped") {
      run.stopped = true;
      // The server may start the Task's next Run as soon as it hears of this stop, also of one the Run made itself
      // (its idle limit, a retirement): that start waits until this process has gone and what it left is swept.
      if (run.taskRef !== undefined) {
        void inTaskOrder(run.taskRef, () => untilGone(run)).catch((error: unknown) => console.error(`Run ${run.runId}: waiting for its process to go failed.`, error));
      }
    }
    options.onEvent(run.runId, event);
    acks = acks
      .then(() => options.persisted?.())
      .then(() => send(run, { type: "ack", through: seq }))
      .catch((error: unknown) => console.error(`Run ${run.runId}: keeping its report failed; it is reported again.`, error));
  };

  /** Settles once a stopping Run's process has gone and what it left is swept; killed when it takes too long. */
  const untilGone = async (run: Attached): Promise<void> => {
    const late = sleep(STOP_WITHIN_MS, "late" as const, { ref: false });
    // A closing daemon leaves the process to the next one.
    if ((await Promise.race([run.gone.then(() => "gone" as const), late])) === "gone" || closed) return;
    console.error(`Run ${run.runId}: its process did not end within ${STOP_WITHIN_MS / 1_000} seconds; killing it.`);
    await killRunProcesses(run.runId, options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs });
    run.socket?.destroy();
    await run.gone;
  };

  /** Calls from Runs' processes being served, which closing waits for. */
  const serving = new Set<Promise<void>>();

  /** What the process asks of the machine. */
  const serve = async (run: Attached, asked: ProcessCall): Promise<unknown> => {
    switch (asked.kind) {
      case "memory": {
        await takenOver;
        const memory = memoryOf(asked.handle, asked.directory);
        // JSON has no undefined: an argument left out comes as null.
        const args = asked.args.map((arg) => (arg === null ? undefined : arg)) as [string, never];
        if (asked.method === "takeMaintenance") {
          const note = await memory.takeMaintenance(args[0]);
          if (note === undefined) return null;
          const id = randomUUID();
          notes.set(id, note);
          return { text: note.text, note: id };
        }
        return (await (memory[asked.method] as (...given: unknown[]) => Promise<unknown>).apply(memory, args)) ?? null;
      }
      case "memory_settle": {
        const note = notes.get(asked.note);
        notes.delete(asked.note);
        await note?.settle(asked.outcome);
        return null;
      }
      case "bg_list":
        return options.background?.list() ?? [];
      case "bg_start":
        if (options.background === undefined) throw new Error("This daemon starts no background processes.");
        return options.background.start(asked.request);
      case "bg_stop":
        return options.background?.stop(asked.id) ?? false;
      case "login_open": {
        const gate = options.loginOf?.(asked.runtime);
        if (gate === undefined) return 0;
        return new Promise<number>((resolve, reject) => {
          gate
            .open(
              () =>
                new Promise<void>((opened) => {
                  // No switch begins while this open is under way.
                  resolve(0);
                  run.opens.set(asked.token, opened);
                }),
            )
            .catch(reject);
        });
      }
      case "login_opened":
        run.opens.get(asked.token)?.();
        run.opens.delete(asked.token);
        return null;
      case "debug_record":
        options.debugLog?.record(asked.runId, asked.code);
        return null;
      case "debug_run":
        return options.debugLog?.run(asked.runId) ?? null;
      case "debug_errors":
        return options.debugLog?.errorsOf(asked.handle) ?? [];
    }
  };

  const fromProcess = (run: Attached, message: FromProcess): void => {
    switch (message.type) {
      case "event":
        handOn(run, message.seq, message.event);
        break;
      case "state": {
        const before = run.state;
        run.state = message.state;
        if (before.activity?.summary !== message.state.activity?.summary || before.activity?.atWork !== message.state.activity?.atWork) {
          options.onActivityChanged?.(run.runId);
        }
        break;
      }
      case "answer": {
        const pending = run.calls.get(message.id);
        run.calls.delete(message.id);
        if (message.ok) pending?.resolve(message.value);
        else pending?.reject(new Error(message.message));
        break;
      }
      case "call": {
        // Once closing, a call is left to the next daemon, which the process asks again.
        if (closed) break;
        const work = serve(run, message.call).then(
          (value) => send(run, { type: "answer", id: message.id, ok: true, value: value ?? null }),
          (error: unknown) => send(run, { type: "answer", id: message.id, ok: false, message: error instanceof Error ? error.message : String(error) }),
        );
        serving.add(work);
        void work.finally(() => serving.delete(work));
        break;
      }
      case "hello":
      case "refused":
        break;
    }
  };

  /**
   * Connects to a Run's process and says hello: its answer, or why there is none. What the process says after its
   * hello, even in the same packet (the calls it still waits on, a report), is kept for `listen`, by the same parser.
   */
  const reach = (record: RunProcessRecord): Promise<Reached | { refused: string }> =>
    new Promise((resolve) => {
      const socket = connect(record.port, "127.0.0.1");
      socket.setNoDelay(true);
      let answered = false;
      let heard: ((message: FromProcess) => void) | undefined;
      const early: FromProcess[] = [];
      const done = (result: Awaited<ReturnType<typeof reach>>): void => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        if ("refused" in result) socket.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => done({ refused: "it did not answer" }), HELLO_WITHIN_MS);
      socket.on("error", (error) => done({ refused: error.message }));
      socket.on("close", () => done({ refused: "it closed the connection" }));
      socket.on("connect", () => socket.write(line({ type: "hello", secret: record.secret, protocols: HOST_PROTOCOLS, version: options.version })));
      readMessages<FromProcess>(
        socket,
        (message) => {
          if (answered) {
            if (heard === undefined) early.push(message);
            else heard(message);
          } else if (message.type === "hello" && message.run_id === record.run_id) {
            const listen = (onMessage: (message: FromProcess) => void): void => {
              heard = onMessage;
              for (const each of early.splice(0)) onMessage(each);
            };
            done({ socket, hello: message, listen });
          } else {
            done({ refused: message.type === "refused" ? message.reason : "it said something else" });
          }
        },
        (reason) => {
          if (answered) socket.destroy();
          else done({ refused: reason });
        },
      );
    });

  /** What is left of a Run whose process has gone: killed, removed, and the Run reported stopped if it was not. */
  const cleanUp = async (runId: string, stoppedAlready: boolean): Promise<void> => {
    const { survivors } = await killRunProcesses(runId, options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs });
    if (survivors.length > 0) console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
    const unsent = await readUnsent(pierHome, runId, runner);
    if (unsent === undefined) {
      console.info(`Run ${runId}: it worked for another runner; nothing it left is sent.`);
      await rm(join(pierHome, "runs", runId), { recursive: true, force: true });
      await activeRuns.remove(runId);
      return;
    }
    let stopped = stoppedAlready;
    for (const event of unsent) {
      if (event.kind === "stopped") stopped = true;
      options.onEvent(runId, event);
    }
    if (!stopped) options.onEvent(runId, { kind: "stopped", reason: "failed", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
    // What it left is removed once its reports are kept: at the start, that is once the daemon has its link.
    const removed = Promise.resolve(options.persisted?.())
      .then(async () => {
        await rm(join(pierHome, "runs", runId), { recursive: true, force: true });
        await activeRuns.remove(runId);
      })
      .catch((error: unknown) => console.error(`Run ${runId}: removing what was left of it failed.`, error));
    tidy(removed);
  };

  /** A Run of another pairing: killed, and what it left removed, with nothing of it sent to this daemon's server. */
  const forget = async (runId: string): Promise<void> => {
    const { survivors } = await killRunProcesses(runId, options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs });
    if (survivors.length > 0) console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
    await rm(join(pierHome, "runs", runId), { recursive: true, force: true });
    await activeRuns.remove(runId);
  };

  /** A switch of a runtime's sign-in is told to the processes of its Runs at once, before it says how it went. */
  const loginWatches: (() => void)[] = [];
  const watched = new Set<RuntimeKind>();
  const watchLogin = (runtime: RuntimeKind): void => {
    const gate = options.loginOf?.(runtime);
    if (gate === undefined || watched.has(runtime)) return;
    watched.add(runtime);
    loginWatches.push(
      gate.onMove(() =>
        Promise.all(
          [...attached.values()]
            .filter((run) => run.runtime === runtime)
            .map((run) => Promise.race([call(run, { kind: "login_moved" }).catch(() => undefined), sleep(LOGIN_TOLD_WITHIN_MS, undefined, { ref: false })])),
        ),
      ),
    );
  };

  const attach = (record: RunProcessRecord, { socket, hello, listen }: Reached): Attached => {
    let markGone!: () => void;
    const gone = new Promise<void>((resolve) => {
      markGone = resolve;
    });
    const run: Attached = {
      runId: hello.run_id,
      handle: hello.handle,
      taskRef: hello.task_ref,
      runtime: hello.runtime,
      version: hello.version,
      record,
      socket,
      state: hello.state,
      seenThrough: 0,
      stopped: false,
      stopping: false,
      calls: new Map(),
      nextCall: 1,
      opens: new Map(),
      gone,
      markGone,
    };
    attached.set(run.runId, run);
    watchLogin(run.runtime);
    socket.on("error", () => undefined);
    socket.on("close", () => tidy(lost(run, socket)));
    // The reports in the hello come before any it sent after it: acknowledged up to a number, none may be skipped.
    for (const { seq, event } of hello.events) handOn(run, seq, event);
    listen((message) => fromProcess(run, message));
    // Either way: a process taken over may still hold the pause of the daemon before.
    send(run, { type: "draining", on: draining });
    return run;
  };

  /** The connection to a Run's process closed: it went, or this daemon is closing. */
  const lost = async (run: Attached, socket: Socket): Promise<void> => {
    if (run.socket !== socket) return;
    run.socket = undefined;
    for (const { reject } of run.calls.values()) reject(new Error(`Run ${run.runId}: its process went.`));
    run.calls.clear();
    for (const opened of run.opens.values()) opened();
    run.opens.clear();
    if (closed) return;
    // Loopback connections do not drop: one that did and answers again is the same process.
    const again = await reach(run.record);
    if ("socket" in again && closed) again.socket.end();
    else if ("socket" in again) {
      run.socket = again.socket;
      again.socket.on("error", () => undefined);
      again.socket.on("close", () => tidy(lost(run, again.socket)));
      run.state = again.hello.state;
      // The reports in the hello come before any it sent after it.
      for (const { seq, event } of again.hello.events) handOn(run, seq, event);
      again.listen((message) => fromProcess(run, message));
      return;
    }
    if (closed) return;
    // Still among the Runs until what it left is swept: a stop of it then waits for that in its Task's order, and so
    // does the Task's next start, and its worktree is not settled meanwhile.
    await cleanUp(run.runId, run.stopped).catch((error: unknown) => console.error(`Run ${run.runId}: cleaning up after its process failed.`, error));
    attached.delete(run.runId);
    run.markGone();
  };

  // --- What an earlier daemon left: taken over, or ended for certain. ---
  const takeOverLeftBehind = async (): Promise<void> => {
    for (const runId of activeRuns.leftBehind) {
      const record = isRunId(runId) ? await readRecord(pierHome, runId) : undefined;
      const reached = record === undefined ? { refused: "it left no record" } : await reach(record);
      if (record !== undefined && "socket" in reached) {
        const { hello } = reached;
        if (hello.server_url !== options.serverUrl || hello.runner !== runner) {
          // Paired anew, or the server's address changed: nothing of the Run may reach this daemon's server, not even
          // its reports, and what it asks would go nowhere. Its messages go to a new Run of this daemon's.
          console.info(`Run ${runId}: it works for another server or runner than this daemon; ending it, and sending nothing of it.`);
          reached.socket.destroy();
          await forget(runId);
          continue;
        }
        if (!hello.state.started) {
          // Still starting when the daemon before went (a Task's worktree setup, say): the server takes it for lost and
          // may give the Task to a new Run, so nothing of it may go on.
          console.info(`Run ${runId}: it was still starting; ending what is left of it.`);
          reached.socket.destroy();
          await cleanUp(runId, false);
          lostRunIds.push(runId);
          continue;
        }
        // Before what it asks is served, by it or by any other Run.
        for (const turn of hello.memory_turns ?? []) await memoryOf(turn.handle, turn.directory).turnGoesOn(turn.session_id, turn.tidying);
        const run = attach(record, reached);
        // Another version's Run goes on to the end of what it is doing, then the next delivery resumes it here.
        if (run.version !== options.version) send(run, { type: "retire" });
        continue;
      }
      console.info(`Run ${runId}: its process cannot be taken over (${"refused" in reached ? reached.refused : ""}); ending what is left of it.`);
      await cleanUp(runId, false);
      lostRunIds.push(runId);
    }
  };
  try {
    await takeOverLeftBehind();
  } finally {
    markTakenOver();
  }

  /** What the daemon knows the server runs, for a new process to tell its session without asking first. */
  const knownServer = (): { server?: ServerRelease | null } => {
    const known = options.versions?.server();
    return known?.state === "known" ? { server: known.value } : {};
  };

  const startRun = async (spec: RunSpec): Promise<void> => {
    const { runId } = spec;
    if (attached.has(runId) || starting.has(runId)) throw new Error(`Run ${runId} is already running here.`);
    starting.add(runId);
    try {
      // Recorded before any process exists, so that a crash from here on leaves a trace.
      await activeRuns.add(runId);
      await mkdir(join(pierHome, "runs", runId), { recursive: true, mode: 0o700 });
      const gate = options.loginOf?.(spec.runtime);
      launch({
        serverUrl: options.serverUrl,
        runnerToken: options.runnerToken,
        pierHome,
        cliEntry: options.cliEntry,
        version: options.version,
        buildSha: options.buildSha,
        ...knownServer(),
        spec,
        idleLimitMs: spec.idleLimitMs ?? options.idleLimitMs,
        killGraceMs: options.killGraceMs,
        memoryTidyRestMs: options.memoryTidyRestMs,
        login: gate !== undefined,
        orphanLimitMs: options.orphanLimitMs,
        driverModule: options.driverModule,
      });
      let reached: Awaited<ReturnType<typeof reach>> = { refused: "it did not start listening" };
      let record: RunProcessRecord | undefined;
      for (const until = Date.now() + READY_WITHIN_MS; Date.now() < until; await sleep(25)) {
        record = await readRecord(pierHome, runId);
        if (record === undefined) continue;
        reached = await reach(record);
        break;
      }
      if (record === undefined || !("socket" in reached)) {
        await cleanUp(runId, true);
        throw new Error(`The Run's process could not be reached: ${"refused" in reached ? reached.refused : "no record"}.`);
      }
      const run = attach(record, reached);
      try {
        await call(run, { kind: "start" });
      } catch (error) {
        // The process ends on its own; what is left of it goes with it.
        run.stopped = true;
        throw error;
      }
    } finally {
      starting.delete(runId);
    }
  };

  /** In its Task's order, so that the Task's next Run starts only once this one's process has gone. */
  const stop = (runId: string, reason: Parameters<RunSupervisor["stop"]>[1]): Promise<void> => {
    const taskRef = attached.get(runId)?.taskRef;
    return taskRef === undefined ? stopNow(runId, reason) : inTaskOrder(taskRef, () => stopNow(runId, reason));
  };
  const stopNow = async (runId: string, reason: Parameters<RunSupervisor["stop"]>[1]): Promise<void> => {
    const run = attached.get(runId);
    if (run === undefined) return;
    run.stopping = true;
    await call(run, { kind: "stop", reason }).catch(() => undefined);
    await untilGone(run);
  };

  return {
    recoveredRunIds: lostRunIds,

    start: (spec) => (spec.taskRef === undefined ? startRun(spec) : inTaskOrder(spec.taskRef, () => startRun(spec))),

    async deliver(runId, delivery, shows = []): Promise<DeliveryResult> {
      const run = attached.get(runId);
      if (run === undefined || run.stopped) return "closed";
      const { onGiven: _onGiven, ...wire } = delivery;
      try {
        return await call<DeliveryResult>(run, { kind: "deliver", delivery: wire, shows });
      } catch {
        return "closed";
      }
    },

    async steer(runId, text, steerId): Promise<SteerResult> {
      const run = attached.get(runId);
      // A process of a version from before steers has no such call, and answers nothing: it was given nothing.
      const answer = run === undefined || run.stopped ? "closed" : await call<unknown>(run, { kind: "steer", text, steerId }).catch(() => "closed");
      return answer === "steered" || answer === "closed" ? answer : "refused";
    },

    async askSideQuestion(runId, question, timeoutMs): Promise<SideQuestionResult> {
      const run = attached.get(runId);
      if (run === undefined || run.stopped) return { outcome: "not_running", reason: "The Run is not running on this machine.", usage: null };
      if (sideQuestions >= SIDE_QUESTIONS_AT_ONCE) {
        return { outcome: "busy", reason: `This machine is already answering ${SIDE_QUESTIONS_AT_ONCE} side questions.`, usage: null };
      }
      sideQuestions += 1;
      try {
        return await call<SideQuestionResult>(run, { kind: "side_question", question, timeoutMs: timeoutMs ?? SIDE_QUESTION_LIMITS.answerTimeoutMs });
      } catch (error) {
        return { outcome: "failed", reason: error instanceof Error ? error.message : String(error), usage: null };
      } finally {
        sideQuestions -= 1;
      }
    },

    activity: () =>
      [...attached.values()].flatMap((run) => (run.stopped || run.state.activity === undefined ? [] : [{ runId: run.runId, ...run.state.activity }])),

    context(runId) {
      const run = attached.get(runId);
      return run === undefined || run.stopped ? undefined : run.state.context;
    },

    setDraining(on) {
      draining = on;
      for (const run of attached.values()) send(run, { type: "draining", on });
    },

    busy(): RunBusy[] {
      const busy: RunBusy[] = [];
      for (const run of attached.values()) {
        const why = run.stopping ? "it is being stopped" : run.state.busy;
        if (why !== undefined) busy.push({ runId: run.runId, handle: run.handle, taskRef: run.taskRef, why });
      }
      return busy;
    },

    stop,

    settleWorkspace: ({ taskRef, repoPath, path }) =>
      inTaskOrder(taskRef, async () => {
        // A Task that was taken up again is working there.
        if ([...attached.values()].some((run) => run.taskRef === taskRef)) return undefined;
        return settleTaskWorktree({ pierHome, taskRef, repoPath, path });
      }),

    receivedThrough: (runId) => attached.get(runId)?.state.receivedThrough ?? 0,

    welcomed() {
      for (const run of attached.values()) send(run, { type: "welcomed" });
    },

    /** Leaves every Run running in its process, for the next daemon to take over. */
    async close() {
      if (closed) return;
      closed = true;
      for (const unwatch of loginWatches) unwatch();
      // What a Run asked is done and answered before its connection goes: a background process it started is
      // recorded for the next daemon, which would otherwise be asked again and start another.
      await Promise.race([Promise.allSettled(serving), sleep(SERVED_WITHIN_MS, undefined, { ref: false })]);
      await acks;
      while (tidying.size > 0) await Promise.allSettled(tidying);
      for (const run of attached.values()) run.socket?.end();
    },
  };
}
