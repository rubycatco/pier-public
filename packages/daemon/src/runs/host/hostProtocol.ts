/**
 * What a daemon and a Run's own process say to each other (T-1138).
 *
 * Each Run runs in a process of its own, which outlives the daemon that started it: a daemon that stops, is
 * upgraded or dies leaves its Runs working, and the next one takes them over. The process listens on a loopback
 * port it names in `<pierHome>/runs/<run_id>/process.json`, with a secret a daemon proves it read there. One daemon
 * at a time is connected. Messages are JSON, one per line.
 *
 * The process numbers what it reports (`event`) and keeps each until a daemon says it has it (`ack`): the daemon
 * acknowledges once the frame it made of one is kept where a daemon that dies next still finds it. A daemon that
 * connects is told in the process's `hello` how the Run stands and every report not acknowledged, in order.
 *
 * Calls go both ways (`call` and `answer`, numbered by the side that calls): the daemon gives the Run its
 * deliveries and stops it; the process asks the daemon for what the machine's Runs share, such as the agent's
 * memory and `pier bg`, and waits for a daemon when there is none.
 */

import type { DeliveredMessages, RunContextReading } from "@pier/shared/protocol";

import type { MemoryBlock, NoteOutcome } from "../../memory/agentMemory.ts";
import type { BackgroundStart } from "../../background/backgroundProcesses.ts";
import type { ServerRelease } from "../../release/pierVersions.ts";
import type { RuntimeKind } from "../../runtime/runtimeSession.ts";
import type { Delivery } from "../runSessionTypes.ts";
import type { RunEvent, RunSpec, StopReason } from "../runSupervisor.ts";

/** The versions of this protocol a build speaks. A daemon takes over a Run's process only in one they share. */
export const HOST_PROTOCOLS: readonly number[] = [1];

/** `<pierHome>/runs/<run_id>/process.json`, written by the Run's process once it listens. */
export interface RunProcessRecord {
  readonly run_id: string;
  readonly pid: number;
  readonly port: number;
  /** What a daemon says in `hello` to be heard: also what tells this process from a later one with its pid. */
  readonly secret: string;
  readonly protocols: readonly number[];
  /** The version of Pier it runs, which is the daemon's that started it. */
  readonly version: string;
}

/** What the process is started with, on its standard input, which is closed after it. */
export interface RunProcessConfig {
  readonly serverUrl: string;
  readonly runnerToken: string;
  readonly pierHome: string;
  readonly cliEntry: string;
  readonly version: string;
  readonly buildSha?: string | undefined;
  /** What the server runs, as the daemon knows it when it starts the process (release/pierVersions.ts). */
  readonly server?: ServerRelease | null | undefined;
  readonly spec: RunSpec;
  readonly idleLimitMs?: number | undefined;
  readonly killGraceMs?: number | undefined;
  readonly memoryTidyRestMs?: number | undefined;
  /** Whether the machine's sign-in of the Run's runtime may be switched (runtime/loginGate.ts). */
  readonly login?: boolean | undefined;
  /** How long the Run goes on without a daemon before it stops on its own: the server ends it after its lease anyway. */
  readonly orphanLimitMs?: number | undefined;
  /** Tests only: a module whose default export loads a scripted runtime driver. */
  readonly driverModule?: string | undefined;
}

/** How the Run stands, as the daemon reports it to the server and to `pier daemon upgrade`. */
export interface RunProcessState {
  readonly started: boolean;
  /** Undefined once the Run has stopped. */
  readonly activity?:
    | {
        readonly atWork: boolean;
        readonly lastActivityAt: number;
        readonly summary: string | null;
        readonly lastRuntimeEventAt: number | null;
      }
    | undefined;
  /** How full its open session's context is (`RunSupervisor.context`, T-1174); absent before its runtime has said. */
  readonly context?: RunContextReading | undefined;
  /** Why the Run is not quiet (`RunSupervisor.busy`), if it is not. */
  readonly busy?: string | undefined;
  /** The `delivery_seq` of the last delivery the process itself received. */
  readonly receivedThrough: number;
}

/** A delivery without its callback: what crosses to the process. */
export type WireDelivery = Omit<Delivery, "onGiven">;

export type DaemonCall =
  | { readonly kind: "start" }
  | { readonly kind: "deliver"; readonly delivery: WireDelivery; readonly shows: readonly DeliveredMessages[] }
  /** Answered with a `SteerResult`; a process from before steers answers nothing, which counts as refused. */
  | { readonly kind: "steer"; readonly text: string; readonly steerId: string }
  | { readonly kind: "stop"; readonly reason: StopReason }
  | { readonly kind: "side_question"; readonly question: string; readonly timeoutMs: number }
  /**
   * The machine's sign-in of the runtime may have changed (runtime/loginGate.ts), answered once the process knows.
   * It counts generations of its own: each daemon's gate starts again from 0.
   */
  | { readonly kind: "login_moved" };

export type MemoryMethod = "bringUpToDate" | "indexBlock" | "updateBlockFor" | "markSeen" | "afterTurn" | "takeMaintenance";

export type ProcessCall =
  | { readonly kind: "memory"; readonly handle: string; readonly directory: string; readonly method: MemoryMethod; readonly args: readonly unknown[] }
  | { readonly kind: "memory_settle"; readonly note: string; readonly outcome: NoteOutcome }
  | { readonly kind: "bg_list" }
  | { readonly kind: "bg_start"; readonly request: BackgroundStart }
  | { readonly kind: "bg_stop"; readonly id: string }
  | { readonly kind: "login_open"; readonly runtime: RuntimeKind; readonly token: string }
  | { readonly kind: "login_opened"; readonly token: string }
  /** The daemon's debug log (runs/debugLog.ts), which holds what went wrong in all the agent's Runs here. */
  | { readonly kind: "debug_record"; readonly runId: string; readonly code: string }
  | { readonly kind: "debug_run"; readonly runId: string }
  | { readonly kind: "debug_errors"; readonly handle: string };

/**
 * A session's turn that began, as far as its agent's memory knows (`markSeen`), and has not ended (`afterTurn`).
 * A daemon that takes the Run over tells the memory of it before it serves any Run's memory call: its memory
 * knows nothing of turns that began under the daemon before, and would take a turn that ends for one that ran alone.
 */
export interface MemoryTurn {
  readonly handle: string;
  readonly directory: string;
  readonly session_id: string;
  /** The turn is a tidy the runtime took. */
  readonly tidying: boolean;
}

/** What a memory call answers: a block, or a maintenance note the daemon keeps under `note` until it is settled. */
export type MemoryAnswer = MemoryBlock | { readonly text: string; readonly note: string } | null;

export type ToProcess =
  | { readonly type: "hello"; readonly secret: string; readonly protocols: readonly number[]; readonly version: string }
  | { readonly type: "call"; readonly id: number; readonly call: DaemonCall }
  | { readonly type: "answer"; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly type: "answer"; readonly id: number; readonly ok: false; readonly message: string }
  | { readonly type: "ack"; readonly through: number }
  | { readonly type: "draining"; readonly on: boolean }
  /** The daemon's server welcomed it: the server may run another release now. */
  | { readonly type: "welcomed" }
  /**
   * Stop the Run once it is at rest, for the next to go on, and begin no turn of Pier's own until then: a daemon of
   * another version took the process over, or the Run's agent is to work on another account.
   */
  | { readonly type: "retire" };

export type FromProcess =
  | {
      readonly type: "hello";
      readonly protocol: number;
      readonly run_id: string;
      readonly version: string;
      readonly handle: string;
      readonly task_ref?: string | undefined;
      readonly runtime: RuntimeKind;
      /** The server it works for, and its runner's token as `runnerDigest` gives it: a daemon paired anew takes no such Run over. */
      readonly server_url: string;
      readonly runner: string;
      readonly state: RunProcessState;
      /** Every report not acknowledged yet, in order: the daemon hands them on before it says it is ready. */
      readonly events: readonly { readonly seq: number; readonly event: RunEvent }[];
      /** The turns of the Run's sessions under way, as far as its agent's memory goes. */
      readonly memory_turns?: readonly MemoryTurn[] | undefined;
    }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "event"; readonly seq: number; readonly event: RunEvent }
  | { readonly type: "state"; readonly state: RunProcessState }
  | { readonly type: "call"; readonly id: number; readonly call: ProcessCall }
  | { readonly type: "answer"; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly type: "answer"; readonly id: number; readonly ok: false; readonly message: string };

/** Splits a stream into JSON messages, one per line; a line that is not JSON closes the stream as broken. */
export function readMessages<T>(stream: NodeJS.ReadableStream, onMessage: (message: T) => void, onBroken: (reason: string) => void): void {
  let pending = "";
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk: string) => {
    pending += chunk;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (line.trim() === "") continue;
      let message: T;
      try {
        message = JSON.parse(line) as T;
      } catch {
        onBroken("a line that is not JSON");
        return;
      }
      onMessage(message);
    }
  });
}

export const line = (message: ToProcess | FromProcess): string => `${JSON.stringify(message)}\n`;
