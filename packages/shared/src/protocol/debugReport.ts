/**
 * `pier debug report` (T-62): what an agent hands on when something went wrong, such as a message that never
 * woke it, a receipt that looks off or a delivery that went missing, as evidence anyone can check.
 *
 * The report is made to be posted where others read it, and is made before anyone knows where that is. So it
 * holds only what may be seen by everyone: ids, numbers, times, the names of states and stable codes, and
 * the versions of the parts. A conversation, a Task, a Run, a runtime session or a wake is named only when
 * everyone may see the conversation it belongs to; otherwise it is written `private`. Message text, Task
 * titles, notes, file paths, the words of an error and the agent's own words never go in: an error is told by
 * its code alone, and the agent says what went wrong in the message it posts the report with.
 *
 * The server assembles what it knows of the agent (`ServerDebugReport`); the agent's daemon adds what only it
 * knows and gives the whole (`DebugReport`) to the `pier` command.
 */

import type { ApiErrorCode } from "./index.ts";
import type { TaskStatus, TaskWaitingOn } from "./tasks.ts";
import { WAKE_TRACE_WAIT_REASONS, type WakeTraceStep } from "./traces.ts";

/** What the `pier` command asks of its daemon (`POST`, in a Run only). */
export const LOCAL_DEBUG_REPORT_PATH = "/local/debug/report";
/** What the daemon asks of the server (`POST`, as the Run). */
export const DEBUG_REPORT_PATH = "/api/debug/report";

/** What names the report's shape; `DEBUG_REPORT_FORMAT_VERSION` changes when the shape does. */
export const DEBUG_REPORT_FORMAT = "pier-debug-report";
export const DEBUG_REPORT_FORMAT_VERSION = 1;

/** A conversation, Task, Run or wake that not everyone may see. */
export const PRIVATE = "private";
export type PublicRef = string;

/** At most this many bytes of JSON: the oldest records are left out first, and `truncated` says so. */
export const DEBUG_REPORT_BYTE_LIMIT = 64 * 1024;

/**
 * Every code a report may carry. Anything else, such as an error class a newer runtime invented, is written
 * `other`: a code is recorded where it arises, never taken from an error's words.
 */
export const DEBUG_REPORT_CODES = [
  // Why an agent that is needed gets no Run yet.
  ...WAKE_TRACE_WAIT_REASONS,
  // Why a Run was stopped.
  "other_conversation",
  "other_model",
  "task_closed",
  "task_reassigned",
  "channel_archived",
  "requested",
  "idle",
  "fenced",
  // Why the server failed a Run.
  "lease_expired",
  "daemon_restarted",
  "delivery_lost",
  "runtime_stopped",
  "unknown_to_daemon",
  // How a turn ended, and the runtime's class of failure.
  "ok",
  "error",
  "aborted",
  "turn_ok",
  "turn_error",
  "turn_aborted",
  "auth",
  "quota",
  "rate_limited",
  "billing",
  "model_unavailable",
  "input_too_large",
  "model_refused",
  "invalid_request",
  "overloaded",
  "provider",
  "runtime_exited",
  "limit_reached",
  "output_schema",
  "unknown",
  "unsupported_runtime",
  // Hops of agents waking agents.
  "hop_limit",
  // A session that would not take a turn's input.
  "open_failed",
  "account_unconfirmed",
  "input_failed",
  "refused",
  // What the daemon itself ran into with a Run's frames.
  "start_failed",
  "delivery_failed",
  "stop_failed",
  "server_unreachable",
  // The sandbox Runs on this machine are put in lets something through, as its daemon found when it started.
  "sandbox_open",
  // Anything else.
  "other",
] as const;
export type DebugReportCode = (typeof DEBUG_REPORT_CODES)[number];

const KNOWN_CODES: ReadonlySet<string> = new Set(DEBUG_REPORT_CODES);

/** `code` when it is one a report may carry, `other` when it is not, and null for none. */
export function debugReportCode(code: string | null | undefined): DebugReportCode | null {
  if (code === null || code === undefined) return null;
  return KNOWN_CODES.has(code) ? (code as DebugReportCode) : "other";
}

/** A Run of the agent's. */
export interface DebugRunEntry {
  /** Null when its conversation is not one everyone sees. */
  readonly id: string | null;
  readonly conversation: PublicRef;
  readonly status: string;
  readonly runtime: string | null;
  readonly model: string | null;
  readonly session_start: string | null;
  readonly wake_depth: number;
  readonly started_at: string;
  readonly ended_at: string | null;
  /** Why it failed, for a failed Run whose failure was recorded in the last week. */
  readonly failure: DebugReportCode | null;
}

/** A wake of the agent's (`pier wake`). */
export interface DebugWakeEntry {
  /** Null when its conversation is not one everyone sees. */
  readonly number: number | null;
  readonly conversation: PublicRef;
  readonly due_at: string;
  readonly fired_at: string | null;
  readonly canceled_at: string | null;
}

/** One thing that happened to what needed the agent (`WakeTraceDto`, without its detail). */
export interface DebugTraceEntry {
  readonly at: string;
  readonly step: WakeTraceStep;
  readonly reason: DebugReportCode | null;
  readonly conversation: PublicRef | null;
  /** The Run, when its conversation is one everyone sees. */
  readonly run: string | null;
  /** Likewise. */
  readonly delivery_seq: number | null;
  readonly turn_seq: number | null;
}

/** `--about <target>:<seq>`: a message, and how far the agent got with it. */
export interface DebugAboutMessage {
  readonly kind: "message";
  /** `#dev:12`, or `private`. */
  readonly ref: PublicRef;
  readonly sent_at: string;
  readonly sent_by: "human" | "agent";
  /** The agent's read cursor in the conversation is at or past it. */
  readonly read: boolean;
  /** A turn of the agent's that ended well was given it. */
  readonly delivered: boolean;
  /** The receipt of a person's message that was meant for the agent; null when there is none. */
  readonly receipt: { readonly received_at: string | null; readonly read_at: string | null } | null;
  /** What the message led to for the agent, oldest first, as far as the last week was kept. */
  readonly traces: readonly DebugTraceEntry[];
}

/** `--about T-n`: how the Task stands. */
export interface DebugAboutTask {
  readonly kind: "task";
  /** `T-12`, or `private`. */
  readonly ref: PublicRef;
  readonly status: TaskStatus;
  readonly waiting_on: TaskWaitingOn | null;
  /** The Task is the agent's own. */
  readonly yours: boolean;
  /** The status of the Task's live Run, if it has one. */
  readonly live_run: string | null;
  /** Approvals and refusals of what the Task waited for, oldest first. */
  readonly decisions: readonly { readonly decision: string; readonly at: string }[];
}

/** `POST /api/debug/report`: what the agent asks about, if anything. */
export interface DebugReportBody {
  /** `T-12`, or a message as `<target>:<seq>`, such as `#dev:12` or `T-12:3`. */
  readonly about?: string | undefined;
}

/** What the server knows of the agent, as far as everyone may see it. */
export interface ServerDebugReport {
  /** The agent's handle, with `@`. */
  readonly agent: string;
  readonly at: string;
  /** The Run that asked for the report. */
  readonly current_run: DebugRunEntry | null;
  /** The agent's latest Runs, newest first. */
  readonly runs: readonly DebugRunEntry[];
  /** Wakes still to come, and those of the last day, soonest last. */
  readonly wakes: readonly DebugWakeEntry[];
  /** The latest of what happened to what needed the agent, newest first. */
  readonly traces: readonly DebugTraceEntry[];
  readonly about: DebugAboutMessage | DebugAboutTask | null;
}

/** What the server's `/api/version` said, as far as a report holds it. */
export interface DebugServerVersion {
  readonly version: string | null;
  readonly commit: string | null;
  readonly built_at: string | null;
  readonly api_majors: readonly number[];
}

/** `POST /local/debug/report`: what `pier debug report` prints. */
export interface DebugReport extends Partial<Omit<ServerDebugReport, "at">> {
  readonly format: typeof DEBUG_REPORT_FORMAT;
  readonly format_version: typeof DEBUG_REPORT_FORMAT_VERSION;
  readonly generated_at: string;
  readonly versions: {
    /** Null when the server could not be asked. */
    readonly server: DebugServerVersion | null;
    readonly daemon: string;
    readonly node: string;
    /** The runtime of the Run that asked. */
    readonly runtime: string;
  };
  /** The runtime session of the Run that asked, when its conversation is one everyone sees. */
  readonly runtime_session: string | null;
  /**
   * What went wrong in the agent's Runs on this machine since its daemon started, newest first: codes only. An
   * upper-case code is the server's refusal of a request of the Run's (`ApiErrorCode`). `sandbox_open`, which holds
   * for every Run on the machine, comes last.
   */
  readonly errors: readonly {
    readonly code: DebugReportCode | ApiErrorCode;
    /** When it last happened: the same code again, straight after itself, is counted. */
    readonly at: string;
    readonly count: number;
  }[];
  /** `ok`, or why the server's part is missing: `server_unreachable`, or the code of its refusal. */
  readonly server_part: string;
  /** Records were left out to keep the report within `DEBUG_REPORT_BYTE_LIMIT`. */
  readonly truncated: boolean;
}
