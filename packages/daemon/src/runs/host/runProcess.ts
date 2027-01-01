/**
 * A Run's own process (T-1138): it runs one Run, through a supervisor of its own (`runSupervisor.ts`),
 * and goes on whether or not a daemon is connected to it. See `hostProtocol.ts` for what the two say.
 *
 * - What it reports is numbered and kept until a daemon acknowledges it; once the Run has stopped and every report
 *   is acknowledged, the process exits.
 * - Without a daemon for `orphanLimitMs` (`RUN_LEASE_LONGEST_MS` by default), it stops the Run itself, writes what no
 *   daemon acknowledged to `unsent.json` beside its record for the next daemon to send, and exits: the server has
 *   ended the Run by then.
 * - What the machine's Runs share (the agent's memory, `pier bg`, the runtime's sign-in) it asks a daemon for, and
 *   waits for one to be connected. What a daemon went without answering it asks the next, except to start a background
 *   process: that one may be running, or have run, and whoever asked is told so.
 * - It kills none of the Run's leftovers, as it may not see them (T-1138's sandbox hides other processes'
 *   environments): the daemon does once the process has gone.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

import { RUN_LEASE_LONGEST_MS } from "@pier/shared/protocol";

import type { AgentMemory, MaintenanceNote, MemoryBlock } from "../../memory/agentMemory.ts";
import { BackgroundAnswerLost, BackgroundRefusal } from "../../background/backgroundProcesses.ts";
import { runnerDigest } from "../../link/runnerDigest.ts";
import { pierVersions } from "../../release/pierVersions.ts";
import { loadRuntimeDriver } from "../../runtime/oarAdapter.ts";
import type { RuntimeDriver, RuntimeKind } from "../../runtime/runtimeSession.ts";
import { signalSandboxAvailable } from "../../runtime/signalSandbox.ts";
import type { DebugLogEntry, DebugLogUse, DebugRunNote } from "../debugLog.ts";
import { startRunSupervisor, type BackgroundControl, type RunEvent, type RunSupervisor } from "../runSupervisor.ts";
import {
  HOST_PROTOCOLS,
  line,
  readMessages,
  type DaemonCall,
  type FromProcess,
  type MemoryAnswer,
  type MemoryMethod,
  type MemoryTurn,
  type ProcessCall,
  type RunProcessConfig,
  type RunProcessRecord,
  type RunProcessState,
  type ToProcess,
} from "./hostProtocol.ts";
import { unsentPath, type Unsent } from "./unsent.ts";

/** How long the process goes on without a daemon: the longest lease a Run has, past which the server has ended the Run anyway. */
export const ORPHAN_LIMIT_MS = RUN_LEASE_LONGEST_MS;

/** How often how the Run stands is told again when it changed without an event, such as its last sign of life. */
const STATE_EVERY_MS = 2_000;

/** How long a connection may take to say who it is. */
const HELLO_WITHIN_MS = 5_000;

const noDaemon = (): Error => new Error("No daemon is connected to the Run's process as it ends.");

export const processRecordPath = (pierHome: string, runId: string): string => join(pierHome, "runs", runId, "process.json");

export interface RunProcessOptions {
  readonly config: RunProcessConfig;
  /** How a runtime is loaded. Tests pass a scripted one. */
  readonly loadDriver?: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  /** Called once, when the process has nothing more to do. */
  readonly onExit: (code: number) => void;
}

/** A call to the daemon, and the last connection it was sent on: undefined while no daemon was asked. */
interface PendingCall {
  readonly call: ProcessCall;
  sentOn: Socket | undefined;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export interface RunProcess {
  readonly port: number;
  /** Stops the Run as `pier daemon` stopping would not: on SIGTERM to the process itself. */
  terminate(): Promise<void>;
}

/**
 * The sign-in gate of a runtime, kept by the daemon: opens are asked of it, and each switch it tells moves this
 * process's own count of generations on, which outlives any one daemon's.
 */
class RemoteLoginGate {
  #generation = 0;
  readonly #ask: (call: ProcessCall) => Promise<unknown>;
  readonly #runtime: RuntimeKind;

  constructor(runtime: RuntimeKind, ask: (call: ProcessCall) => Promise<unknown>) {
    this.#runtime = runtime;
    this.#ask = ask;
  }

  generation(): number {
    return this.#generation;
  }

  moved(): void {
    this.#generation += 1;
  }

  /** Waits, as the daemon's gate does, for any switch to be over; the daemon holds off the next until this one opened. */
  async open<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly generation: number }> {
    const token = randomUUID();
    // Answered once no switch is under way; a switch that ended before is told before the answer.
    await this.#ask({ kind: "login_open", runtime: this.#runtime, token });
    const generation = this.#generation;
    try {
      return { value: await work(), generation };
    } finally {
      this.#ask({ kind: "login_opened", token }).catch(() => undefined);
    }
  }
}

/** The daemon's debug log, where what goes wrong in each of the agent's Runs on the machine is kept. */
const remoteDebugLog = (ask: (call: ProcessCall) => Promise<unknown>): DebugLogUse => ({
  record: (runId, code) => void ask({ kind: "debug_record", runId, code }).catch(() => undefined),
  run: async (runId) => ((await ask({ kind: "debug_run", runId })) as DebugRunNote | null) ?? undefined,
  errorsOf: async (handle) => (await ask({ kind: "debug_errors", handle })) as DebugLogEntry[],
});

/**
 * The agent's memory, which the daemon keeps. `turns` holds the turns under way, from when the memory is told of
 * them: a daemon asked then may go before it answers, and the next one is told in the hello.
 */
function remoteMemory(handle: string, directory: string, ask: (call: ProcessCall) => Promise<unknown>, turns: Map<string, MemoryTurn>): AgentMemory {
  const memory = (method: MemoryMethod, ...args: unknown[]): Promise<MemoryAnswer> =>
    ask({ kind: "memory", handle, directory, method, args }) as Promise<MemoryAnswer>;
  const key = (sessionId: string): string => JSON.stringify([directory, sessionId]);
  return {
    bringUpToDate: async () => {
      await memory("bringUpToDate");
    },
    indexBlock: async () => (await memory("indexBlock")) as MemoryBlock,
    updateBlockFor: async (sessionId) => (await memory("updateBlockFor", sessionId)) as MemoryBlock,
    markSeen: async (sessionId, asOf) => {
      turns.set(key(sessionId), { handle, directory, session_id: sessionId, tidying: false });
      await memory("markSeen", sessionId, asOf);
    },
    afterTurn: async (sessionId, endedWell) => {
      turns.delete(key(sessionId));
      await memory("afterTurn", sessionId, endedWell);
    },
    // Told in the hello, never asked.
    turnGoesOn: () => Promise.resolve(),
    // The daemon's own to do, before a Run starts and between turns.
    takeIn: () => Promise.resolve(),
    giveRecorded: () => Promise.resolve(),
    takeMaintenance: async (sessionId): Promise<MaintenanceNote | undefined> => {
      const found = (await memory("takeMaintenance", sessionId)) as { text: string; note: string } | null;
      if (found === null) return undefined;
      return {
        text: found.text,
        settle: async (outcome) => {
          // The turn the note began: the session was given it before it is settled.
          const turn = turns.get(key(sessionId));
          if (outcome === "accepted" && turn !== undefined) turns.set(key(sessionId), { ...turn, tidying: true });
          await ask({ kind: "memory_settle", note: found.note, outcome });
        },
      };
    },
  };
}

export async function startRunProcess(options: RunProcessOptions): Promise<RunProcess> {
  const { config } = options;
  const { spec, pierHome } = config;
  const runId = spec.runId;
  const secret = randomBytes(24).toString("hex");

  let daemon: Socket | undefined;
  /** Reports not yet acknowledged, in order. */
  let unacked: { readonly seq: number; readonly event: RunEvent }[] = [];
  let seq = 0;
  let receivedThrough = 0;
  let started = false;
  /** The Run stopped, or never started: once every report is acknowledged, the process is done. */
  let finished = false;
  let retiring = false;
  let exited = false;
  let orphanTimer: NodeJS.Timeout | undefined;
  /** The turns of the Run's sessions under way, as far as the agent's memory goes: a daemon that takes over is told. */
  const memoryTurns = new Map<string, MemoryTurn>();
  /** Calls to the daemon not yet answered: sent again to the next daemon when the one asked went, if they may be done twice. */
  const calls = new Map<number, PendingCall>();
  let nextCall = 1;

  const send = (message: FromProcess): void => {
    if (daemon !== undefined && !daemon.destroyed) daemon.write(line(message));
  };
  const sendCall = (id: number, pending: PendingCall): void => {
    if (daemon !== undefined && !daemon.destroyed) pending.sentOn = daemon;
    send({ type: "call", id, call: pending.call });
  };
  /**
   * Fails each start of a background process sent on a connection that is over: its command may have run. Asked both
   * as the connection closes and as another takes its place, which may come first.
   */
  const failStartsSentBefore = (): void => {
    let failed = false;
    for (const [id, pending] of calls) {
      if (pending.call.kind !== "bg_start" || pending.sentOn === undefined || pending.sentOn === daemon) continue;
      calls.delete(id);
      pending.reject(new BackgroundAnswerLost(`The daemon went before it said whether ${pending.call.request.name} was started.`));
      failed = true;
    }
    if (failed) doneIfAcknowledged();
  };

  /** Set once the process ends its Run on its own: with no daemon to ask, a call fails rather than waits for one. */
  let ending = false;
  const failCallsIfAlone = (): void => {
    if (!ending || daemon !== undefined) return;
    for (const [id, pending] of calls) {
      calls.delete(id);
      pending.reject(noDaemon());
    }
  };
  const ask = (call: ProcessCall): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (ending && daemon === undefined) return reject(noDaemon());
      const id = nextCall++;
      const pending: PendingCall = { call, resolve, reject, sentOn: undefined };
      calls.set(id, pending);
      sendCall(id, pending);
    });

  const gate = config.login === true ? new RemoteLoginGate(spec.runtime, ask) : undefined;
  const background: BackgroundControl = {
    list: async () => (await ask({ kind: "bg_list" })) as Awaited<ReturnType<BackgroundControl["list"]>>,
    start: async (request) => (await ask({ kind: "bg_start", request })) as Awaited<ReturnType<BackgroundControl["start"]>>,
    stop: async (id) => (await ask({ kind: "bg_stop", id })) as boolean,
  };
  const loadDriver =
    options.loadDriver ??
    (config.driverModule === undefined
      ? (kind: RuntimeKind) => loadRuntimeDriver(kind, pierHome)
      : ((await import(config.driverModule)) as { default: (kind: RuntimeKind) => Promise<RuntimeDriver> }).default);

  let supervisor: RunSupervisor | undefined;
  const lastState = { text: "" };
  const state = (): RunProcessState => {
    const activity = supervisor?.activity().find((run) => run.runId === runId);
    const busy = supervisor?.busy().find((run) => run.runId === runId)?.why;
    const context = supervisor?.context(runId);
    return {
      started,
      ...(activity === undefined
        ? {}
        : {
            activity: {
              atWork: activity.atWork,
              lastActivityAt: activity.lastActivityAt,
              summary: activity.summary,
              lastRuntimeEventAt: activity.lastRuntimeEventAt,
            },
          }),
      ...(context === undefined ? {} : { context }),
      ...(busy === undefined ? {} : { busy }),
      receivedThrough,
    };
  };
  const tellState = (always = false): void => {
    const now = state();
    const text = JSON.stringify(now);
    if (always || text !== lastState.text) {
      lastState.text = text;
      send({ type: "state", state: now });
    }
    // Also when nothing changed since it was last told: what kept it from rest may have come and gone in between.
    retireIfAtRest(now);
  };

  /** A Run that a daemon of another version took over stops once it is at rest: the next delivery resumes its session there. */
  const retireIfAtRest = (now: RunProcessState): void => {
    if (!retiring || !started || finished || now.busy !== undefined || now.activity?.atWork === true) return;
    retiring = false;
    supervisor?.stop(runId, "requested").catch((error: unknown) => console.error(`Run ${runId}: stopping it at rest failed.`, error));
  };

  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    clearInterval(stateTimer);
    clearTimeout(orphanTimer);
    server.close();
    daemon?.end();
    options.onExit(code);
  };

  const doneIfAcknowledged = (): void => {
    if (finished && unacked.length === 0 && calls.size === 0) exit(0);
  };

  const report = (event: RunEvent): void => {
    seq += 1;
    unacked.push({ seq, event });
    send({ type: "event", seq, event });
    if (event.kind === "stopped") finished = true;
    tellState(true);
  };

  /** No daemon for too long: the server has ended the Run; what nobody acknowledged is left for the next daemon. */
  const orphaned = async (): Promise<void> => {
    console.error(`Run ${runId}: no daemon for ${Math.round((config.orphanLimitMs ?? ORPHAN_LIMIT_MS) / 1_000)} seconds; stopping.`);
    ending = true;
    failCallsIfAlone();
    if (!finished) await supervisor?.close().catch(() => undefined);
    finished = true;
    await leaveUnsent();
    exit(0);
  };
  const leaveUnsent = async (): Promise<void> => {
    if (unacked.length === 0) return;
    const path = unsentPath(pierHome, runId);
    // Bound to the runner: a daemon paired anew sends none of it (unsent.ts).
    const left = { runner: runnerDigest(config.runnerToken), runtime: config.spec.runtime, events: unacked.map((each) => each.event) } satisfies Unsent;
    try {
      await writeFile(`${path}.tmp`, `${JSON.stringify(left)}\n`, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    } catch (error) {
      // The Run's directory went (a daemon of another pairing ended it): the process goes all the same.
      console.error(`Run ${runId}: leaving its unsent reports failed.`, error);
    }
    unacked = [];
  };
  const awaitDaemon = (): void => {
    clearTimeout(orphanTimer);
    orphanTimer = setTimeout(() => void orphaned(), config.orphanLimitMs ?? ORPHAN_LIMIT_MS);
    // What keeps the process alive is its Run, or `main.ts`: never a wait for a daemon.
    orphanTimer.unref();
  };

  /**
   * Answered to the daemon that asked, while it is the one connected: a daemon after it numbers its calls anew, so an
   * answer to the one before could settle another call of its. What a call did is told otherwise (`receivedThrough`).
   */
  const answer = (asker: Socket, id: number, work: () => Promise<unknown>): void => {
    const reply = (message: FromProcess): void => {
      if (asker === daemon && !asker.destroyed) asker.write(line(message));
    };
    work().then(
      (value) => reply({ type: "answer", id, ok: true, value: value ?? null }),
      (error: unknown) => reply({ type: "answer", id, ok: false, message: error instanceof Error ? error.message : String(error) }),
    );
  };

  const handleCall = async (call: DaemonCall): Promise<unknown> => {
    if (supervisor === undefined) throw new Error("The Run's process is not ready.");
    switch (call.kind) {
      case "start":
        if (started) return null;
        try {
          await supervisor.start(spec);
        } catch (error) {
          // Nothing of the Run runs: once the daemon has this answer, the process is done.
          finished = true;
          setImmediate(doneIfAcknowledged);
          throw error;
        }
        started = true;
        tellState(true);
        return null;
      case "deliver":
        if (call.delivery.deliverySeq !== undefined) receivedThrough = Math.max(receivedThrough, call.delivery.deliverySeq);
        return supervisor.deliver(runId, call.delivery, call.shows);
      case "steer":
        return supervisor.steer(runId, call.text, call.steerId);
      case "stop":
        await supervisor.stop(runId, call.reason);
        return null;
      case "side_question":
        return supervisor.askSideQuestion(runId, call.question, call.timeoutMs);
      case "login_moved":
        gate?.moved();
        return null;
    }
  };

  const fromDaemon = (socket: Socket, message: ToProcess): void => {
    if (message.type === "hello") return;
    if (socket !== daemon) return;
    switch (message.type) {
      case "call":
        answer(socket, message.id, () => handleCall(message.call));
        break;
      case "answer": {
        const pending = calls.get(message.id);
        if (pending === undefined) break;
        calls.delete(message.id);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(pending.call.kind === "bg_start" ? new BackgroundRefusal(message.message) : new Error(message.message));
        doneIfAcknowledged();
        break;
      }
      case "ack":
        unacked = unacked.filter((each) => each.seq > message.through);
        doneIfAcknowledged();
        break;
      case "draining":
        supervisor?.setDraining(message.on || retiring);
        break;
      case "welcomed":
        versions.refresh();
        break;
      case "retire":
        retiring = true;
        supervisor?.setDraining(true);
        retireIfAtRest(state());
        break;
    }
  };

  const welcome = (socket: Socket, hello: Extract<ToProcess, { type: "hello" }>): void => {
    const shared = hello.protocols.filter((version) => HOST_PROTOCOLS.includes(version));
    if (hello.secret !== secret) {
      socket.end(line({ type: "refused", reason: "That is not this process's secret." }));
      return;
    }
    if (shared.length === 0) {
      socket.end(line({ type: "refused", reason: `This process speaks protocol ${HOST_PROTOCOLS.join(", ")}.` }));
      return;
    }
    // One daemon holds a home at a time (service/pidFile.ts): one that knows the secret while another connection
    // looks open replaces a daemon that went without the close being seen yet. Refused, it would end the Run.
    const before = daemon;
    daemon = socket;
    before?.destroy();
    clearTimeout(orphanTimer);
    send({
      type: "hello",
      protocol: Math.max(...shared),
      run_id: runId,
      version: config.version,
      handle: spec.handle,
      ...(spec.taskRef === undefined ? {} : { task_ref: spec.taskRef }),
      runtime: spec.runtime,
      server_url: config.serverUrl,
      runner: runnerDigest(config.runnerToken),
      state: state(),
      events: unacked,
      memory_turns: [...memoryTurns.values()],
    });
    failStartsSentBefore();
    for (const [id, pending] of calls) sendCall(id, pending);
  };

  const server: Server = createServer((socket) => {
    socket.setNoDelay(true);
    let heard = false;
    const silent = setTimeout(() => {
      if (!heard) socket.destroy();
    }, HELLO_WITHIN_MS);
    readMessages<ToProcess>(
      socket,
      (message) => {
        if (!heard) {
          heard = true;
          clearTimeout(silent);
          if (message.type !== "hello") return void socket.destroy();
          return welcome(socket, message);
        }
        fromDaemon(socket, message);
      },
      () => socket.destroy(),
    );
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(silent);
      if (socket !== daemon) return;
      daemon = undefined;
      failStartsSentBefore();
      failCallsIfAlone();
      if (!exited) awaitDaemon();
    });
  });

  const versions = pierVersions({
    serverUrl: config.serverUrl,
    runnerToken: config.runnerToken,
    daemon: { version: config.version, sha: config.buildSha },
    ...(config.server === undefined ? {} : { server: config.server }),
  });
  // Not known to the daemon either: asked now, rather than at the next connection.
  if (config.server === undefined) versions.refresh();
  supervisor = await startRunSupervisor({
    signalSandbox: signalSandboxAvailable(),
    serverUrl: config.serverUrl,
    runnerToken: config.runnerToken,
    pierHome,
    cliEntry: config.cliEntry,
    onEvent: (_runId, event) => report(event),
    onActivityChanged: () => tellState(),
    loadDriver,
    ...(gate === undefined ? {} : { loginOf: (kind: RuntimeKind) => (kind === spec.runtime ? gate : undefined) }),
    openMemory: ({ handle, directory }) => remoteMemory(handle, directory, ask, memoryTurns),
    debug: { log: remoteDebugLog(ask), version: config.version },
    versions,
    background,
    ...(config.killGraceMs === undefined ? {} : { killGraceMs: config.killGraceMs }),
    ...(config.idleLimitMs === undefined ? {} : { idleLimitMs: config.idleLimitMs }),
    ...(config.memoryTidyRestMs === undefined ? {} : { memoryTidyRestMs: config.memoryTidyRestMs }),
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  // Nor the port: the Run's process lives as long as `main.ts` keeps it, and in tests as long as the test.
  server.unref();
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The Run's process could not listen.");
  const record: RunProcessRecord = { run_id: runId, pid: process.pid, port: address.port, secret, protocols: HOST_PROTOCOLS, version: config.version };
  const path = processRecordPath(pierHome, runId);
  await writeFile(`${path}.${process.pid}.tmp`, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(`${path}.${process.pid}.tmp`, path);
  // The daemon that started it connects at once; one that died meanwhile leaves the process to stop on its own.
  awaitDaemon();
  const stateTimer = setInterval(() => tellState(), STATE_EVERY_MS);
  stateTimer.unref();

  return {
    port: address.port,
    async terminate() {
      ending = true;
      failCallsIfAlone();
      if (!finished) await supervisor?.close().catch(() => undefined);
      finished = true;
      if (daemon === undefined) {
        await leaveUnsent();
        exit(0);
      } else {
        doneIfAcknowledged();
      }
    },
  };
}
