/** What `RunSession` (runSession.ts) keeps of the runtime session it has open. */

import type { RuntimeSession, TurnOutcome } from "../runtime/runtimeSession.ts";

export interface OpenSession {
  readonly session: RuntimeSession;
  /** No input has been accepted yet, and the conversation is new: the next input carries the memory index. */
  awaitsFirstInput: boolean;
  /** A turn began whose end has not been reported. */
  turnOpen: boolean;
  /**
   * The session under whose id it is recorded what this conversation has seen of the agent's memory:
   * the one it resumes until a turn of its own has begun. A runtime may give a resumed conversation a new id.
   */
  memorySeenAs: string;
  exited: boolean;
  /** The turn now running began with a note of Pier's own about the memory. */
  maintenanceTurn: boolean;
  /** Failure of a numbered queued or steered input dropped while another turn was open, reported once that turn ends. */
  droppedOutcome: { readonly outcome: TurnOutcome; readonly endedAt: number } | undefined;
  /** The generation of the sign-in it was opened on (loginGate.ts). */
  readonly login: number;
}

export const RUNTIME_EXITED: TurnOutcome = {
  kind: "failed",
  failure: "runtime_exited",
  reason: "The runtime's process ended before the turn did.",
};

export interface NextInItsQueue {
  /** Once the runtime has begun the next turn from its own queue, or had none to begin. */
  readonly begunOrNone: Promise<void>;
  /** What the runtime reports after that failure: a turn it began, or its exit, settles it. */
  sees(kind: string): void;
}

/** By the names of the runtime's own events, and as `RunSession` keeps those that come while input is handed over. */
const NEXT_BEGAN_OR_GONE: ReadonlySet<string> = new Set(["turn_began", "began", "exited"]);

/** With much to spare: Claude Code 2.1.354 begins the next 11 to 46 ms after a turn that failed. */
const NEXT_BEGINS_WITHIN_MS = 2_000;

/**
 * When to end a runtime whose last turn has just failed, so that it does nothing of what it was given besides (T-2322).
 * Told to end between two turns, Claude Code first does all that waits in its own queue; told so in a turn, it ends there.
 */
export function nextInItsQueue(): NextInItsQueue {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, NEXT_BEGINS_WITHIN_MS).unref();
  return { begunOrNone: promise, sees: (kind) => void (NEXT_BEGAN_OR_GONE.has(kind) && resolve()) };
}
