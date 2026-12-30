/**
 * What a `RunSession` (runSession.ts) is made with, what it reports, and what it is given: the parts of it that
 * `runSupervisor.ts` and a Run's own process (`host/`) see.
 */

import type { ClaudeAccountRef, RunLogEntry } from "@pier/shared/protocol";

import type { SessionGuides, GuideState } from "../guide/sessionGuides.ts";
import type { AgentMemory } from "../memory/agentMemory.ts";
import type { RunReleases } from "../release/sessionReleases.ts";
import type { SignInGate } from "../runtime/loginGate.ts";
import type { ModelUsage, RunUsage, RuntimeDriver, TurnOutcome } from "../runtime/runtimeSession.ts";

export interface RunSessionOptions {
  readonly driver: RuntimeDriver;
  readonly cwd: string;
  /** More directories the session may work in, such as the agent's own beside a Task's worktree. */
  readonly additionalDirectories?: readonly string[];
  /** Said once above the first input this Run gives a turn, such as where the session works and why. */
  readonly startNote?: string;
  /**
   * Told the id of each session the Run opens, and again when a runtime gives a session it continues a new one.
   * Awaited before the session is given input; a failure is logged, not fatal.
   */
  readonly onSessionNamed?: (sessionId: string) => Promise<void>;
  readonly env: Readonly<Record<string, string | null>>;
  readonly systemPrompt: string;
  readonly model?: string;
  readonly effort?: string;
  /** The runtime session of an earlier Run to continue. */
  readonly resume?: string;
  /** The Claude account that session is on, when it is another: the Run goes on in a copy of it, or not at all (T-2322). */
  readonly resumeAccount?: ClaudeAccountRef;
  /**
   * The first turn that does not end well, or cannot begin, is the last: nothing held, queued or still to come begins
   * another, and the runtime is closed, for it may hold input too. The server ends such a Run and gives what it had to
   * the agent's next one, which may be on another account: begun here as well, it would be done twice (T-2322).
   */
  readonly endsWithFailedTurn?: boolean;
  /** The gate of the runtime's sign-in, where Pier may switch it: sessions are opened through it. */
  readonly login?: SignInGate;
  /** The agent's memory: shown to the session, and brought up to date around each of its turns. */
  readonly memory?: AgentMemory;
  /** Which version of its channel's guide each session has been shown. Absent: no guide is shown. */
  readonly guides?: SessionGuides;
  /** Which versions of Pier each session has been told. Absent: none are told. */
  readonly releases?: RunReleases;
  /**
   * When the session has been at rest this long after a turn that ended well, and its agent's memory is
   * due to be tidied or its MEMORY.md to be shortened, it is given a turn for that. The wait lets whatever was waiting for the session
   * arrive first. Absent: never; a Task's session is not asked, its context is the Task.
   */
  readonly tidyMemoryAfterRestMs?: number;
  /**
   * Report `idle_limit` once the session has been quiet this long after its last turn: no turn running, no
   * input on its way in or held, no task of the runtime's (a background command, a subagent) unfinished.
   * Absent: never.
   */
  readonly idleLimitMs?: number;
  readonly onEvent: (event: RunSessionEvent) => void;
  /** The transcript of every session the Run opens, in order. */
  readonly onLog?: (entry: RunLogEntry) => void;
  /** Told whenever the root agent's one-line summary changes during an open turn. */
  readonly onActivityChanged?: () => void;
  /** `<pierHome>/worktrees/<T-n>` for a Task's session. */
  readonly worktreesRoot?: string;
  /** The Run's own non-DM conversation target (such as `#dev` or `T-27`), when known. */
  readonly visibleTarget?: () => string | undefined;
  /** `T-42` when the session serves a Task. */
  readonly taskRef?: string;
}

export type RunSessionEvent =
  /**
   * A turn ended. `usage` is the Run's total so far, over every session it has opened. `deliveredThrough` is the
   * number of the last numbered delivery that this turn or one before it ran, with every one before it; 0 when none did.
   * `contextTokens` is how large the context of `sessionId` is now, null when the runtime cannot say; `endedAt`
   * when the turn ended, in epoch milliseconds.
   */
  | {
      readonly kind: "turn_ended";
      readonly outcome: TurnOutcome;
      readonly sessionId: string;
      readonly usage: RunUsage;
      /** The parts of `usage` that a model the runtime named spent. */
      readonly usageByModel?: readonly ModelUsage[];
      /** The model the runtime last named for the Run's session. */
      readonly model?: string;
      readonly deliveredThrough: number;
      /** The number its `turn_began` carried; absent when no turn was reported as begun. */
      readonly turnSeq?: number;
      readonly contextTokens: number | null;
      readonly endedAt: number;
      /** The session was opened on a sign-in the machine has since switched from: the turn was on that account. */
      readonly accountSwitched?: true;
      /** The steers (`RunSession.steer`) this end settles, and those left for a turn the runtime began after it. */
      readonly steered?: readonly string[];
      readonly steering?: readonly string[];
    }
  /**
   * A turn began: with input from the server or the daemon, or the runtime went straight on with what it had queued,
   * or began one of its own. Reported before that turn's end. The server may not know of it otherwise, such as for a notice.
   */
  | { readonly kind: "turn_began"; readonly turnSeq: number }
  /**
   * Messages of the server's that were held during a compaction were refused when they were handed over.
   * The server counts them as given to the Run, and they were not: the Run cannot go on.
   */
  | { readonly kind: "delivery_refused" }
  /** The runtime could not be given the input, even after one new session. The Run cannot go on. */
  | {
      readonly kind: "start_failed";
      readonly code: string;
      readonly reason: string;
      readonly usage: RunUsage;
      readonly usageByModel?: readonly ModelUsage[];
      readonly model?: string;
    }
  | { readonly kind: "idle_limit" };

export interface Delivery {
  readonly text: string;
  /** A person addressed the agent directly. Never collapsed into an earlier notice. */
  readonly urgent: boolean;
  /** The server's number for a delivery of messages, larger on each later one. A notice has none. */
  readonly deliverySeq?: number;
  /**
   * Called once a turn has the text: at once when it starts a turn, when the turn that runs
   * it begins for one put in the runtime's queue, and when a turn takes it after it was held. One that joins the running
   * turn counts at once too, but a numbered one only when the runtime has read it, where the runtime says so
   * (`InputResult.saysWhenRead`), or when a turn that ended well settles it. Never for a delivery
   * that was folded, refused, or dropped before any turn ran it.
   */
  readonly onGiven?: () => void;
  /** The guide of the channel the delivery's conversation belongs to, as it stands; see `GuideState`. */
  readonly guide?: GuideState;
  /**
   * The server would have the turn this delivery starts begin in a new session (`fresh_session`). Heeded only when the
   * session is quiet; otherwise the delivery goes to it like any other.
   */
  readonly freshSession?: boolean;
}

export type DeliveryResult =
  /** The text began a new turn. */
  | "started_turn"
  /** The text entered the running turn, or the runtime's queue for after it. */
  | "added_to_turn"
  /** Not sent: the agent already has a notice it has not acted on. The messages stay unread on the server. */
  | "folded"
  /** Kept until the runtime finishes compacting, then sent. */
  | "held"
  /** The runtime refused the text. For a new turn, `start_failed` was reported. */
  | "refused"
  | "closed";

/** What became of a steer: it went into the running turn, reached no turn (`refused`), or the session is closed. */
export type SteerResult = "steered" | "refused" | "closed";
