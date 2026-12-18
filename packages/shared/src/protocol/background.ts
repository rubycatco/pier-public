/**
 * `pier bg`: processes an agent starts to outlive its turns. What a daemon reports of them, what a Run asks its
 * daemon's proxy, and what the conversation a process was started in shows of it (T-1055).
 *
 * A process's output stays on its machine. The owner's page asks for the end of it while it shows it
 * (`bg:output_request`); the server passes it on and keeps nothing.
 */

/**
 * A process an agent started with `pier bg` to outlive its turns, such as a
 * dev server. The daemon owns it: it ends when someone stops it, not with the Run.
 */
export interface BackgroundProcessDto {
  /** Chosen by the daemon. */
  readonly id: string;
  readonly name: string;
  readonly agent_handle: string;
  /** The Run that started it, whose conversation shows it. Absent from older daemons, which cannot be asked for output either. */
  readonly run_id?: string | undefined;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly pid: number;
  readonly started_at: string;
  /** Where its output goes, on the daemon's machine. */
  readonly log_path: string;
}

/**
 * How a background process ended. `exited`: its command ended by itself, with `exit_code`, or by `signal`.
 * `stopped`: by `pier bg stop` or a person's Kill. `unknown`: no daemon was there to see it, as across a restart.
 */
export const BACKGROUND_OUTCOMES = ["exited", "stopped", "unknown"] as const;
export type BackgroundOutcome = (typeof BACKGROUND_OUTCOMES)[number];

export interface BackgroundEnd {
  readonly outcome: BackgroundOutcome;
  /** For `exited`, unless a signal ended it. */
  readonly exit_code: number | null;
  readonly signal: string | null;
  /** Null when no daemon saw when. */
  readonly ended_at: string | null;
}

/** One that ended, reported for `BACKGROUND_ENDED_KEPT_MS`, or until the agent starts another of its name. Says no command. */
export interface BackgroundEndedDto extends BackgroundEnd {
  readonly id: string;
  readonly name: string;
  readonly agent_handle: string;
  readonly run_id: string;
  readonly started_at: string;
}

export const BACKGROUND_ENDED_KEPT_MS = 24 * 60 * 60 * 1_000;

/** What `pier bg` may name a process: a word, unique among the agent's running ones. */
export const BACKGROUND_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;

/**
 * What a background process's description may hold. A daemon starts nothing it could not report: at most 50 processes
 * of `descriptionBytes` each, and the newest `ended` of those that ended, keep a snapshot within one daemon frame (1 MB).
 */
export const BACKGROUND_LIMITS = { arguments: 200, argumentLength: 10_000, pathLength: 4_096, descriptionBytes: 16_000, ended: 50 } as const;

/**
 * A Run's requests to its daemon's proxy for `pier bg`: start `{ name, command, cwd }`,
 * stop `{ name }`, list `{}`. Each answers `BackgroundAnswer`.
 */
export const LOCAL_BACKGROUND_PATHS = { start: "/local/bg/start", stop: "/local/bg/stop", list: "/local/bg/list" } as const;

export interface BackgroundAnswer {
  /** The agent's own background processes, after the request. */
  readonly processes: readonly BackgroundProcessDto[];
  /** What was started, or stopped. */
  readonly process?: BackgroundProcessDto | undefined;
}

/** The background processes running on this machine, sent whenever that changes. */
export interface BackgroundSnapshotFrame {
  readonly type: "bg:snapshot";
  readonly processes: readonly BackgroundProcessDto[];
  /** Those that ended lately. Absent from older daemons; an older server leaves it out. */
  readonly ended?: readonly BackgroundEndedDto[] | undefined;
}

/** Kill a background process and its process group. */
export interface BackgroundStopFrame {
  readonly type: "bg:stop";
  readonly id: string;
}

/** The most of a process's output one answer holds. */
export const BACKGROUND_OUTPUT_LIMITS = { lines: 200, lineLength: 500, bytes: 32_000 } as const;

/** Send the last `lines` lines of a process's output. Answered by `bg:output`. Sent only to a daemon that names `run_id`. */
export interface BackgroundOutputRequestFrame {
  readonly type: "bg:output_request";
  readonly request_id: string;
  readonly id: string;
  readonly lines: number;
}

export interface BackgroundOutputFrame {
  readonly type: "bg:output";
  readonly request_id: string;
  /** Null when the daemon knows no such process any more, or cannot read its output. */
  readonly output: BackgroundOutput | null;
}

/** The end of a process's output as plain text: no terminal colors, and a line redrawn in place as it was last drawn. */
export interface BackgroundOutput {
  /** Oldest first, without blank lines at the end. */
  readonly lines: readonly string[];
  /** There was more before `lines`. */
  readonly truncated: boolean;
}

// --- HTTP API ---

/** `GET /api/background`: background processes on the machines the caller may manage, with where each runs. */
export interface BackgroundProcessesResponse {
  readonly processes: readonly (BackgroundProcessDto & { readonly runner_id: string; readonly runner_name: string })[];
}

/** `GET /api/background/:id/output?lines=<n>`, for the owner alone: asked of the machine each time and never kept. */
export interface BackgroundOutputResponse extends BackgroundOutput {
  /** Where the whole of it is, on the process's machine; null for one that ended. */
  readonly log_path: string | null;
}

/** Where the process started, even after its Run is gone from the live list. */
export interface BackgroundOrigin {
  readonly target: string;
  /** The channel or direct conversation, or null for a workroom or Doc with no Home. */
  readonly home_id: string | null;
  /** The Task itself in a workroom, or all visible Tasks made from a thread's root or replies. */
  readonly tasks: readonly { readonly ref: string; readonly title: string }[];
}

/**
 * A background process as the conversation it was started in shows it, in `RunsResponse.background`. Says neither its
 * command nor its output. With `end` null it runs, or when its machine is not `online`, ran when last heard of.
 */
export interface ConversationBackgroundDto {
  readonly id: string;
  readonly name: string;
  readonly agent_handle: string;
  readonly runner_name: string;
  readonly conversation_id: string;
  /** Absent on servers before the Board showed background processes (T-1069). */
  readonly origin?: BackgroundOrigin | undefined;
  readonly started_at: string;
  readonly end: BackgroundEnd | null;
  /** Whether its machine is connected, and so its output can be read. */
  readonly online: boolean;
}
