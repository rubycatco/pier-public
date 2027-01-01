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
 * - Each report is acknowledged once `persisted` says the frame made of it is kept where the next daemon finds it,
 *   which is tried again until it is: a process that has stopped waits for that to exit.
 * - The process asks here for what the machine's Runs share: the agent's memory, `pier bg`, the sign-in gate.
 * - A Run away from its agent's own computer has no process before the agent's memory was read from the server.
 * - Once a process has gone, everything still carrying its Run's id is killed (`processSweep.ts`), again and again
 *   while some of it outlives that (`leftovers.ts`), and its directory removed.
 * - A Run whose stop is asked for has a limit to end by, whatever it does not answer, and its Task's next Run waits
 *   for it from then on.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { SIDE_QUESTION_LIMITS } from "@pier/shared/protocol";

import type { MaintenanceNote } from "../../memory/agentMemory.ts";
import { giveLeftBehind } from "../../memory/giveLeftBehind.ts";
import { memorySignIn } from "../../memory/memorySignIn.ts";
import type { DebugLog } from "../debugLog.ts";
import type { BackgroundProcesses } from "../../background/backgroundProcesses.ts";
import { runnerDigest } from "../../link/runnerDigest.ts";
import type { ServerRelease } from "../../release/pierVersions.ts";
import type { LoginGate } from "../../runtime/loginGate.ts";
import type { RuntimeKind } from "../../runtime/runtimeSession.ts";
import { signalSandboxAvailable } from "../../runtime/signalSandbox.ts";
import { settleTaskWorktree, type SettledWorktree } from "../../workspaces/taskWorktree.ts";
import { loadActiveRuns } from "../activeRuns.ts";
import { killRunProcesses } from "../processSweep.ts";
import { taskOrder } from "../taskOrder.ts";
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
  line,
  type DaemonCall,
  type FromProcess,
  type ProcessCall,
  type RunProcessRecord,
  type RunProcessState,
  type ToProcess,
} from "./hostProtocol.ts";
import { createLeftovers } from "./leftovers.ts";
import { spawnRunProcess, type LaunchRunProcess } from "./launchRunProcess.ts";
import { isRunId, reachRunProcess, readRecord, type Reached } from "./reachRunProcess.ts";
import { readUnsent } from "./unsent.ts";

/** How long a process may take to listen once started. */
const READY_WITHIN_MS = 30_000;
/** How long a switch of a sign-in waits for each Run's process to say it knows, before it says how it went. */
const LOGIN_TOLD_WITHIN_MS = 2_000;
const STOP_LIMITS = {
  /** How long a Run may take to end from when its stop is first asked for, before what is left of it is killed. */
  stopMs: 60_000,
  /**
   * The same for one still starting then, which has `stopMs` once it has started. Its Task's worktree may be being set
   * up, for up to four minutes (workspaces/taskWorktree.ts): cut short, it would be left half set up for good.
   */
  stopStartingMs: 6 * 60_000,
  /** How long a Task's next Run waits for what an earlier one left running, before it is refused. */
  leftoversMs: 60_000,
};
/** How long to wait before trying again to keep what Runs reported: twice as long each time, up to the longest. */
const KEEP_AGAIN_MS = { first: 1_000, longest: 30_000 };
/** How long closing waits for what Runs asked to be done and answered, such as a background process being recorded. */
const SERVED_WITHIN_MS = 10_000;

export interface RunProcessesOptions extends Omit<RunSupervisorOptions, "loginOf" | "debug" | "background"> {
  readonly version: string;
  readonly buildSha?: string | undefined;
  /** The daemon's own sign-in gates (runtime/loginGate.ts). */
  readonly loginOf?: (kind: RuntimeKind) => LoginGate | undefined;
  /**
   * The runtime's sign-in may have changed under an earlier daemon that told no Run (runtime/runtimeLogins.ts): the end
   * of a turn reported until they are told may be of the account before, and says so. Without a runtime, of any.
   */
  readonly loginUnsettled?: (kind: RuntimeKind | undefined) => boolean;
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
  /** How often memory the server never got is looked for. Default `GIVE_LEFT_BEHIND_MS`. */
  readonly giveMemoryEveryMs?: number;
  /** Tests only: shorter limits. */
  readonly stopLimits?: Partial<typeof STOP_LIMITS>;
}

export interface RunProcesses extends RunSupervisor {
  /** Runs an earlier daemon left behind that could not be taken over: ended, with what they left running, as this one started. */
  readonly recoveredRunIds: readonly string[];
  /**
   * Removes a closed Task's worktree unless something in it would be lost.
   * Undefined, and nothing done, while a Run of that Task is running here, or something one left.
   */
  settleWorkspace(workspace: { readonly taskRef: string; readonly repoPath: string; readonly path: string }): Promise<SettledWorktree | undefined>;
  /**
   * The Run is to stop, and `stop` follows once what came before for it is done: from now on it has so long to end,
   * and its Task's next Run waits for that. What came before may never be done, such as a delivery it does not answer.
   */
  stopAsked(runId: string): void;
  /** Has the Run stop once it is at rest, with nothing given to it left to do. */
  retire(runId: string): void;
  /** Leaves every Run running in its process, for the next daemon to take over: it stops none, as `RunSupervisor.close` does. */
  close(): Promise<void>;
  /** The `delivery_seq` of the last delivery the Run's process received. */
  receivedThrough(runId: string): number;
  /** The server welcomed the daemon: it may run another release now, and takes what agents' memories could not give it. */
  welcomed(): void;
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
  /** The last report handed on, and the last the process was told is kept. */
  seenThrough: number;
  ackedThrough: number;
  /** Reports are being kept, to be acknowledged. */
  acknowledging: boolean;
  stopped: boolean;
  stopping: boolean;
  /** It did not end in time and is being killed: a connection that breaks now is not made again. */
  cut: boolean;
  readonly calls: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
  nextCall: number;
  /** Sign-in opens the process asked for, waiting or under way, each with what ends it: held until it says it opened. */
  readonly opens: Map<string, () => void>;
  readonly gone: Promise<void>;
  markGone(): void;
}

/** What `serve` settles with for a call whose connection went meanwhile, when the process asks it again over the next. */
const NOT_ANSWERED = Symbol("not answered");

export async function startRunProcesses(options: RunProcessesOptions): Promise<RunProcesses> {
  const { pierHome } = options;
  if (options.launch === undefined && options.processEntry === undefined) throw new Error("Runs' processes need an entry or a launch.");
  const launch = options.launch ?? spawnRunProcess(options.processEntry ?? "", join(pierHome, "daemon.log"));
  if (options.launch === undefined && !signalSandboxAvailable()) {
    console.info("Runs here have processes of their own but no sandbox: a Run can still signal another Run's processes (macOS only).");
  }
  const signIn = memorySignIn(pierHome, `Bearer ${options.runnerToken}`);
  await signIn.clear();
  const memoryOf = agentMemories(options, signIn);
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
  /** Runs being started here, from when that is asked, with when that is over, well or not: their processes may not be listening yet. */
  const starting = new Map<string, { readonly handle: string; readonly taskRef: string | undefined; readonly done: Promise<void> }>();
  const limits = { ...STOP_LIMITS, ...options.stopLimits };
  let draining = false;
  let closed = false;
  const closing = new AbortController();
  /** Waits, or until the daemon closes, which it does not keep from exiting. */
  const pause = (ms: number): Promise<void> => sleep(ms, undefined, { ref: false, signal: closing.signal }).catch(() => undefined);
  let sideQuestions = 0;
  const lostRunIds: string[] = [];
  /** What Runs left running that a sweep did not end at once. */
  const leftovers = createLeftovers({ killGraceMs: options.killGraceMs, pause, closed: () => closed });
  /** Work on Runs whose processes went, and on keeping what Runs reported, which closing waits for. */
  const tidying = new Set<Promise<unknown>>();
  const tidy = (work: Promise<unknown>): void => {
    tidying.add(work);
    void work.finally(() => tidying.delete(work));
  };

  const activeRuns = await loadActiveRuns(pierHome);
  /** What this daemon's Runs, and what they leave, are bound to: a Run of another pairing is not taken over. */
  const runner = runnerDigest(options.runnerToken);

  /** What is done to a Task's worktrees and the start of its Runs happens one thing at a time. */
  const inTaskOrder = taskOrder();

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

  /** Settles true once every frame made of a report so far is kept, however often that must be tried; false once closing. */
  const untilKept = async (runId: string): Promise<boolean> => {
    for (let wait = KEEP_AGAIN_MS.first; ; wait = Math.min(wait * 2, KEEP_AGAIN_MS.longest)) {
      try {
        await options.persisted?.();
        return true;
      } catch (error) {
        if (wait === KEEP_AGAIN_MS.first) console.error(`Run ${runId}: keeping what it reported failed; trying again until it works.`, error);
      }
      await pause(wait);
      if (closed) return false;
    }
  };

  /** Tells the process which of its reports are kept: each Run on its own, so that none waits for another's. */
  const acknowledge = async (run: Attached): Promise<void> => {
    if (run.acknowledging) return;
    run.acknowledging = true;
    try {
      while (run.ackedThrough < run.seenThrough) {
        const through = run.seenThrough;
        if (!(await untilKept(run.runId))) return;
        run.ackedThrough = through;
        send(run, { type: "ack", through });
      }
    } finally {
      run.acknowledging = false;
    }
  };

  /** A report as it is handed on: see `loginUnsettled`. */
  const asOfLogin = (runtime: RuntimeKind | undefined, event: RunEvent): RunEvent =>
    event.kind === "turn_ended" && options.loginUnsettled?.(runtime) === true ? { ...event, accountSwitched: true } : event;

  /** Hands a report on, then acknowledges it once the frame made of it is kept. */
  const handOn = (run: Attached, seq: number, event: RunEvent): void => {
    // Once the daemon is closing, the process keeps what it reports for the next one.
    if (closed || seq <= run.seenThrough) return;
    run.seenThrough = seq;
    if (event.kind === "stopped") {
      run.stopped = true;
      // The server may start the Task's next Run as soon as it hears of this stop, also of one the Run made itself
      // (its idle limit, a retirement): that start waits until this process has gone and what it left is swept.
      if (run.taskRef !== undefined) stopAsked(run.runId);
    }
    options.onEvent(run.runId, asOfLogin(run.runtime, event));
    tidy(acknowledge(run));
  };
  /** What a process says it has reported and heard nothing of, in its hello: handed on if it was not, and acknowledged if it was. */
  const handOnUnheard = (run: Attached, events: Reached["hello"]["events"]): void => {
    for (const { seq, event } of events) handOn(run, seq, event);
    if (events.length === 0 || closed) return;
    // An acknowledgement may have gone with the connection before.
    run.ackedThrough = 0;
    tidy(acknowledge(run));
  };

  /** The Runs whose stop was asked for, from the first time until they are gone, each with what calls its limit off. */
  const stopsAsked = new Map<string, AbortController>();
  const stopOver = (runId: string): void => {
    stopsAsked.get(runId)?.abort();
    stopsAsked.delete(runId);
  };
  /**
   * A stop is wanted: the Run has so long to end, whatever it does not answer, and its Task's next Run waits until it
   * has. Asked again, also by a server that comes back and no longer knows the Run, it changes nothing.
   */
  const stopAsked = (runId: string): void => {
    if (closed || stopsAsked.has(runId)) return;
    const over = new AbortController();
    stopsAsked.set(runId, over);
    const taskRef = (attached.get(runId) ?? starting.get(runId))?.taskRef;
    if (taskRef !== undefined) void inTaskOrder(taskRef, async () => attached.get(runId)?.gone);
    tidy(endLate(runId, over.signal));
  };
  const endLate = async (runId: string, signal: AbortSignal): Promise<void> => {
    const wait = (ms: number): Promise<void> => sleep(ms, undefined, { ref: false, signal });
    const start = starting.get(runId)?.done;
    try {
      await (start === undefined ? wait(limits.stopMs) : Promise.race([start.then(() => wait(limits.stopMs)), wait(limits.stopStartingMs)]));
      // Nothing to kill before its process answers, which it does soon or not at all.
      while (!attached.has(runId) && starting.has(runId)) await wait(1_000);
    } catch {
      // It ended in time, or the daemon is closing and leaves it to the next one.
      return;
    }
    const run = attached.get(runId);
    if (run === undefined) return;
    console.error(`Run ${runId}: it did not end in time after it was asked to stop; killing it.`);
    run.cut = true;
    // Still connected: told to end as SIGTERM tells it, it may yet report how it stopped.
    await killRunProcesses(runId, options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs }).catch((error: unknown) =>
      console.error(`Run ${runId}: killing it failed.`, error),
    );
    run.socket?.destroy();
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
        return new Promise<unknown>((resolve, reject) => {
          let over = false;
          let opened: (() => void) | undefined;
          // Known from before its turn comes: a connection that goes while a switch holds it back takes it along.
          run.opens.set(asked.token, () => {
            over = true;
            opened?.();
            resolve(NOT_ANSWERED);
          });
          gate
            .open(
              () =>
                new Promise<void>((done) => {
                  if (over) return done();
                  // No switch begins while this open is under way.
                  opened = done;
                  resolve(0);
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
          (value) => {
            if (value !== NOT_ANSWERED) send(run, { type: "answer", id: message.id, ok: true, value: value ?? null });
          },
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
   * What is left of a Run whose process has gone: killed, removed, and the Run reported stopped if it was not. Settles
   * once it was looked for and killed: what outlives that is seen to on its own (`leftovers.ts`). Of a Run of another
   * pairing, `silent`, nothing is sent to this daemon's server.
   */
  const cleanUp = async (runId: string, { taskRef, stopped = false, silent = false }: { taskRef?: string | undefined; stopped?: boolean; silent?: boolean } = {}): Promise<void> => {
    const { clean, done } = await leftovers.sweep(runId, taskRef);
    const unsent = silent ? undefined : await readUnsent(pierHome, runId, runner);
    if (unsent === undefined && !silent) console.info(`Run ${runId}: it worked for another runner; nothing it left is sent.`);
    for (const event of unsent?.events ?? []) options.onEvent(runId, asOfLogin(unsent?.runtime, event));
    if (unsent !== undefined && !stopped && !unsent.events.some((event) => event.kind === "stopped")) {
      options.onEvent(runId, { kind: "stopped", reason: "failed", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
    }
    // Removed once nothing of it runs and its reports are kept: at the start, that is once the daemon has its link.
    const removed = Promise.all([done, unsent === undefined || untilKept(runId)])
      .then(async ([gone, kept]) => {
        if (!gone || !kept) return;
        await rm(join(pierHome, "runs", runId), { recursive: true, force: true });
        await activeRuns.remove(runId);
      })
      .catch((error: unknown) => console.error(`Run ${runId}: removing what was left of it failed.`, error));
    tidy(removed);
    if (unsent === undefined && clean) await removed;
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
      ackedThrough: 0,
      acknowledging: false,
      stopped: false,
      stopping: false,
      cut: false,
      calls: new Map(),
      nextCall: 1,
      opens: new Map(),
      gone,
      markGone,
    };
    attached.set(run.runId, run);
    watchLogin(run.runtime);
    socket.on("error", () => undefined);
    socket.on("close", () => dropped(run, socket));
    // The reports in the hello come before any it sent after it: acknowledged up to a number, none may be skipped.
    handOnUnheard(run, hello.events);
    listen((message) => fromProcess(run, message));
    // Either way: a process taken over may still hold the pause of the daemon before.
    send(run, { type: "draining", on: draining });
    return run;
  };

  /**
   * Its Task's next Run waits until the process is found to be there after all, or what it left is swept: the server
   * may hear that a delivery was lost, and start that Run, before either.
   */
  const dropped = (run: Attached, socket: Socket): void => {
    const seenTo = lost(run, socket);
    tidy(seenTo);
    if (run.taskRef !== undefined && !closed) void inTaskOrder(run.taskRef, () => seenTo);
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
    // Loopback connections do not drop: one that did and answers again is the same process, unless it was cut off.
    const again = run.cut ? undefined : await reachRunProcess(run.record, options.version);
    if (again !== undefined && "socket" in again) {
      if (!closed && !run.cut) {
        run.socket = again.socket;
        again.socket.on("error", () => undefined);
        again.socket.on("close", () => dropped(run, again.socket));
        run.state = again.hello.state;
        // The reports in the hello come before any it sent after it.
        handOnUnheard(run, again.hello.events);
        again.listen((message) => fromProcess(run, message));
        return;
      }
      again.socket.end();
    }
    if (closed) return;
    // Still among the Runs until what it left is swept: a stop of it then waits for that in its Task's order, and so
    // does the Task's next start, and its worktree is not settled meanwhile.
    await cleanUp(run.runId, { taskRef: run.taskRef, stopped: run.stopped }).catch((error: unknown) => console.error(`Run ${run.runId}: cleaning up after its process failed.`, error));
    attached.delete(run.runId);
    stopOver(run.runId);
    run.markGone();
  };

  // --- What an earlier daemon left: taken over, or ended for certain. ---
  const takeOverLeftBehind = async (): Promise<void> => {
    for (const runId of activeRuns.leftBehind) {
      const record = isRunId(runId) ? await readRecord(pierHome, runId) : undefined;
      const reached = record === undefined ? { refused: "it left no record" } : await reachRunProcess(record, options.version);
      if (record !== undefined && "socket" in reached) {
        const { hello } = reached;
        if (hello.server_url !== options.serverUrl || hello.runner !== runner) {
          // Paired anew, or the server's address changed: nothing of the Run may reach this daemon's server, not even
          // its reports, and what it asks would go nowhere. Its messages go to a new Run of this daemon's.
          console.info(`Run ${runId}: it works for another server or runner than this daemon; ending it, and sending nothing of it.`);
          reached.socket.destroy();
          await cleanUp(runId, { silent: true });
          continue;
        }
        if (!hello.state.started) {
          // Still starting when the daemon before went (a Task's worktree setup, say): the server takes it for lost and
          // may give the Task to a new Run, so nothing of it may go on.
          console.info(`Run ${runId}: it was still starting; ending what is left of it.`);
          reached.socket.destroy();
          await cleanUp(runId, { taskRef: hello.task_ref });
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
      await cleanUp(runId);
      lostRunIds.push(runId);
    }
  };
  try {
    await takeOverLeftBehind();
  } finally {
    markTakenOver();
  }
  // Only now: the turns taken over are known to each memory.
  const leftBehind = giveLeftBehind({ pierHome, memoryOf, everyMs: options.giveMemoryEveryMs });

  /** What the daemon knows the server runs, for a new process to tell its session without asking first. */
  const knownServer = (): { server?: ServerRelease | null } => {
    const known = options.versions?.server();
    return known?.state === "known" ? { server: known.value } : {};
  };

  const start = (spec: RunSpec): Promise<void> => {
    const { runId, taskRef } = spec;
    if (attached.has(runId) || starting.has(runId)) return Promise.reject(new Error(`Run ${runId} is already running here.`));
    // On another account it goes on in a copy of the session: only once no earlier Run there can add to the original
    // any more, whoever ended it, or it would miss what that one still did (T-2322).
    const earlier = [...starting, ...attached].filter(([, run]) => run.handle === spec.handle && run.taskRef === taskRef).map(([id]) => id);
    const begin = async (): Promise<void> => {
      if (spec.resumeAccount !== undefined) await Promise.all(earlier.map((id) => stop(id, "requested")));
      await startRun(spec);
    };
    const started = taskRef === undefined ? begin() : inTaskOrder(taskRef, begin);
    const over = (): void => void starting.delete(runId);
    starting.set(runId, { handle: spec.handle, taskRef, done: started.then(over, over) });
    // Its stop was asked for while the daemon still prepared this: anew, now that its Task is known.
    const asked = stopsAsked.has(runId);
    if (asked) stopOver(runId);
    if (asked) stopAsked(runId);
    return started;
  };
  const startRun = async (spec: RunSpec): Promise<void> => {
    const { runId } = spec;
    if (spec.taskRef !== undefined) await leftovers.cleared(spec.taskRef, limits.leftoversMs);
    if (spec.away === true) {
      // On its own computer an agent works on with the memory that is there. Here there may be none, or an old one.
      await memoryOf(spec.handle, spec.agentDir).takeIn().catch((error: unknown) => {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`Not started here: this is not its agent's own computer, and the agent's memory could not be read from the server (${why}).`, { cause: error });
      });
    }
    // Recorded before any process exists, so that a crash from here on leaves a trace.
    await activeRuns.add(runId);
    await mkdir(join(pierHome, "runs", runId), { recursive: true, mode: 0o700 });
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
      login: options.loginOf?.(spec.runtime) !== undefined,
      orphanLimitMs: options.orphanLimitMs,
      driverModule: options.driverModule,
    });
    let reached: Awaited<ReturnType<typeof reachRunProcess>> = { refused: "it did not start listening" };
    let record: RunProcessRecord | undefined;
    for (const until = Date.now() + READY_WITHIN_MS; Date.now() < until; await sleep(25)) {
      record = await readRecord(pierHome, runId);
      if (record === undefined) continue;
      reached = await reachRunProcess(record, options.version);
      break;
    }
    if (record === undefined || !("socket" in reached)) {
      await cleanUp(runId, { taskRef: spec.taskRef, stopped: true });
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
  };

  const stop = async (runId: string, reason: Parameters<RunSupervisor["stop"]>[1]): Promise<void> => {
    stopAsked(runId);
    await starting.get(runId)?.done;
    const run = attached.get(runId);
    if (run === undefined) return stopOver(runId);
    run.stopping = true;
    await call(run, { kind: "stop", reason }).catch(() => undefined);
    await run.gone;
  };

  return {
    recoveredRunIds: lostRunIds,

    start,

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
      if (run === undefined || run.stopped) return { outcome: "not_running", reason: "The Run is not running on this computer.", usage: null };
      if (sideQuestions >= SIDE_QUESTIONS_AT_ONCE) {
        return { outcome: "busy", reason: `This computer is already answering ${SIDE_QUESTIONS_AT_ONCE} side questions.`, usage: null };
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
    stopAsked,

    settleWorkspace: ({ taskRef, repoPath, path }) =>
      inTaskOrder(taskRef, async () => {
        // A Task that was taken up again is working there.
        if ([...attached.values()].some((run) => run.taskRef === taskRef) || leftovers.holds(taskRef)) return undefined;
        return settleTaskWorktree({ pierHome, taskRef, repoPath, path });
      }),

    receivedThrough: (runId) => attached.get(runId)?.state.receivedThrough ?? 0,

    welcomed: () => {
      for (const run of attached.values()) send(run, { type: "welcomed" });
      void leftBehind.look();
    },
    retire: (runId) => [...attached.values()].filter((run) => run.runId === runId).forEach((run) => send(run, { type: "retire" })),

    async close() {
      if (closed) return;
      closed = true;
      closing.abort();
      for (const runId of stopsAsked.keys()) stopOver(runId);
      for (const unwatch of loginWatches) unwatch();
      leftBehind.close();
      // What a Run asked is done and answered before its connection goes: a background process it started is recorded
      // for the next daemon, and the Run hears of it, rather than that nobody knows whether it was started.
      await Promise.race([Promise.allSettled(serving), sleep(SERVED_WITHIN_MS, undefined, { ref: false })]);
      while (tidying.size > 0) await Promise.allSettled(tidying);
      for (const run of attached.values()) run.socket?.end();
      await signIn.close();
    },
  };
}
