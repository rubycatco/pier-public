/**
 * What a daemon and the server say to each other over the WebSocket at
 * `/daemon/connect`: one JSON object per message, told apart by `type`.
 *
 * The server decides which Runs exist and what they are given; the daemon runs
 * them and reports. Neither side trusts the connection to stay up: the server
 * can derive everything it sends again, and the daemon repeats what it could
 * not send (docs/SUBSTRATE_AND_STACK.md §2.1).
 */

import type {
  BackgroundEndedDto, BackgroundOutputFrame, BackgroundOutputRequestFrame, BackgroundProcessDto, BackgroundSnapshotFrame, BackgroundStopFrame,
  BackgroundWakeAnswerFrame, BackgroundWakeRequestFrame, BackgroundWakesFrame, BackgroundWakesTakenFrame,
} from "./background.ts";
import type { ClaudeAccountRef, ClaudeAccountsReport } from "./claudeAccounts.ts";
import type { TaskMergedPrDto, TaskPullRequestDto } from "./tasks.ts";
import type { ExecCodeFrame, ExecCodeRequestFrame, ExecStartFrame, RuntimeExecDto } from "./execs.ts";
import type { PanelAnswerFrame, PanelEventFrame, PanelStartFrame, PanelStopFrame, TaskReviewMaterialFrame, TaskReviewMaterialRequestFrame } from "./panels.ts";
import type { ReleaseWatchFrame, ReleaseWatchRequestFrame } from "./releaseWatch.ts";
import type { RepoItemsFrame, RepoItemsRequestFrame } from "./repoItems.ts";
import type { RepoPullsFrame, RepoPullsRequestFrame } from "./repoPulls.ts";
import type { PrFeedbackDto } from "./prFeedback.ts";
import type { RuntimeLoginFrame, RuntimeLoginRequestFrame } from "./runtimeLogins.ts";
import type { RuntimeAccountResultFrame, RuntimeLimitResetFrame, RuntimeLimitResetResultFrame, RuntimeUsageFrame, RuntimeUsageRequestFrame } from "./runtimeUsage.ts";
import type { ContextInputPart, RunContextPartsDto, RunContextReading, RunMcpReading } from "./usage.ts";

export const DAEMON_CONNECT_PATH = "/daemon/connect";

/** Either side sends `ping` this often and gives up on a connection that stays silent for three intervals. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** What a delivery shows a Run of one conversation, so the daemon's proxy can answer the Freshness Gate for it. */
export interface DeliveredMessages {
  readonly conversation_id: string;
  /** How the Run's agent addresses the conversation, such as `#general`. */
  readonly target: string;
  /** How far the agent had read the conversation when the delivery was put together. */
  readonly read_seq: number;
  /**
   * Set when the delivery showed every message after `from_seq` up to `up_to_seq`
   * without a gap. Absent when it showed single messages out of a longer backlog.
   */
  readonly continuous?: { readonly from_seq: number; readonly up_to_seq: number } | undefined;
  /** The messages shown, whether or not they were continuous. */
  readonly messages: readonly { readonly id: string; readonly conv_seq: number }[];
}

/**
 * Tokens spent. The first four fields are what every daemon sends: `input_new` is the input less the cache counts
 * that were reported, and a cache count the runtime did not report is sent as 0. A newer daemon adds `input`, and
 * names in `unreported` the cache counts whose 0 means "not reported"; a server that does not know the two drops them.
 * Without `input`, a 0 cache count may mean either.
 */
export interface TokenUsage {
  readonly input_new: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
  /** All input, cache reads and writes included. */
  readonly input?: number | undefined;
  /** With `input`: the cache counts the runtime did not report. */
  readonly unreported?: readonly CacheCount[] | undefined;
}

export const CACHE_COUNTS = ["cache_read", "cache_write"] as const;
export type CacheCount = (typeof CACHE_COUNTS)[number];

/**
 * The part of a Run's usage spent by a model the runtime named as its own, as a running total. The root agent's
 * share only: what sub-agents and derived sessions spent is in the Run's total and in no model's part.
 */
export interface ModelUsageDto {
  readonly model: string;
  readonly usage: TokenUsage;
}

/** How many models a usage report names at most; a daemon sends the largest parts. */
export const MODEL_USAGE_LIMIT = 16;

/**
 * One entry of a Run's transcript: what its agent was given and did. The daemon
 * keeps them on its machine, one JSON object per line, and sends them only when
 * asked (`run:logs`). `sub_agent` names a sub-agent's line of descent; absent
 * for the agent itself.
 */
export type RunLogEntry = { readonly at: string; readonly sub_agent?: string | undefined } & (
  | {
      readonly kind: "input";
      readonly text: string;
      /** Characters of the whole input, before it was cut, by part (`inputParts`); absent from older daemons. */
      readonly parts?: Readonly<Partial<Record<ContextInputPart, number>>> | undefined;
    }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "reasoning"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly tool: string;
      /**
       * The MCP server the runtime said the call went to; null when it named none. Written by every daemon from
       * T-603 on, so a tool entry without it comes from an older daemon, which did not keep the server.
       */
      readonly server?: string | null | undefined;
      readonly input?: string | undefined;
      readonly output?: string | undefined;
      /** The runtime's own verdict; absent when it gave none. */
      readonly ok?: boolean | undefined;
      readonly exit_code?: number | null | undefined;
    }
  | { readonly kind: "turn_ended"; readonly outcome: string; readonly reason?: string | undefined }
  | { readonly kind: "compacted" }
  | { readonly kind: "exited"; readonly code: number | null }
);

/** What a transcript keeps of one text, and of the whole Run, before it says the rest was left out. */
export const RUN_LOG_LIMITS = { textLength: 8_000, transcriptBytes: 20_000_000, answerBytes: 400_000 } as const;

/** Longest one-line summary of what a Run's agent is doing right now. */
export const MAX_RUN_ACTIVITY_LENGTH = 120;

/** What a Run's root agent is doing right now, and when its runtime last reported anything in the open turn. */
export interface RunActivityReport {
  readonly summary: string | null;
  readonly last_activity_at: string | null;
}

// --- Server to daemon ---

/**
 * The versions of the protocol between server and daemon that this build speaks. A daemon and a server
 * whose lists have no version in common do not work together: the server gives that daemon no work.
 * An ability one side may lack within a version is negotiated with `features` instead.
 */
export const RUNNER_PROTOCOLS: readonly number[] = [1];

/** What a daemon that leaves `protocols` out of `runner:ready` speaks. */
export const LEGACY_RUNNER_PROTOCOLS: readonly number[] = [1];

/** The longest id and reason of a runner's pause. */
export const RUNNER_PAUSE_LIMITS = { id: 100, reason: 500 } as const;

/** Who paused a runner: its daemon's own upgrade, or an owner. */
export const RUNNER_PAUSE_BY = ["upgrade", "owner"] as const;

/**
 * A runner the server gives no new work, kept across reconnects and server restarts until whoever set it
 * lifts it: the daemon's own upgrade (`pier daemon upgrade`), or an owner.
 */
export interface RunnerPauseDto {
  /** Chosen by whoever paused it; lifting it names it, so one pause is never lifted for another. */
  readonly id: string;
  readonly reason: string;
  readonly by: (typeof RUNNER_PAUSE_BY)[number];
  readonly since: string;
}

/** Answers `runner:ready`. Any Run the daemon has that is not listed has ended, and must be stopped. */
export interface RunnerWelcomeFrame {
  readonly type: "runner:welcome";
  readonly live_run_ids: readonly string[];
  /** Panel model runs the server still considers active on this machine; any other active one must be stopped. */
  readonly live_panel_run_ids?: readonly string[] | undefined;
  /**
   * Set while the runner is paused. Like `runner:paused`, it comes after everything sent before it, so
   * from here on the daemon is given no new work. Absent from a server older than pauses.
   */
  readonly pause?: RunnerPauseDto | undefined;
  /** How often this server needs a `run:event` of a Run between turns. Absent from older ones: at every heartbeat. */
  readonly idle_report_ms?: number | undefined;
}

/**
 * The runner is paused: no Run is started on it and nothing is delivered to its Runs until it is resumed.
 * Every frame sent before this one was sent before the pause, and none that gives work comes after it,
 * so a daemon that has this and has finished what it was given is idle for good.
 */
export interface RunnerPausedFrame {
  readonly type: "runner:paused";
  readonly pause: RunnerPauseDto;
}

/** The pause is lifted: the server gives the runner work again. */
export interface RunnerResumedFrame {
  readonly type: "runner:resumed";
}

/** Prepare a Run. Its runtime starts with the first `run:deliver`. */
export interface RunStartFrame {
  readonly type: "run:start";
  /** Overrides this daemon's idle timer for this Run alone. Zero disables the timer. */
  readonly idle_stop_minutes?: number | undefined;
  readonly run_id: string;
  /**
   * The first handle the agent had, without the `@`: the key of its directory, memory and background processes on the
   * runner, which stays when the agent is renamed, so its sessions go on where they began.
   */
  readonly agent_handle: string;
  /** The handle it has now, when it was renamed since; `agent_handle` still names it too. */
  readonly current_handle?: string | undefined;
  readonly runtime: string;
  readonly model?: string | undefined;
  /** The runtime's own name for a reasoning effort, such as `high`; the runtime's default when absent. */
  readonly effort?: string | undefined;
  /** The runtime session of an earlier Run in the same conversation, to continue. */
  readonly resume?: string | undefined;
  /** The Task the Run works on, such as `T-42`. Absent for a Run that is not a Task's. */
  readonly task_ref?: string | undefined;
  /**
   * The Task's `repo` label, such as `webapp`: the repository a new session of the Task starts in, when the
   * daemon knows a repository by that name (`TASK_REPOS_FILE`). Absent when the Task has no such label.
   */
  readonly repo?: string | undefined;
  /**
   * The Claude account chosen for the Run (T-2321, only to a `claude_accounts` daemon): every session of the Run is opened
   * on it, or not at all (`CLAUDE_ACCOUNT_CHANGED`). Absent when none was chosen: whatever the computer is signed in to.
   */
  readonly claude_account?: ClaudeAccountRef | undefined;
  /**
   * The account the `resume` session is on, when that is another than `claude_account` (T-2322, only to a `claude_handover`
   * daemon): the Run goes on in a copy of it, under a new id, or ends with `SESSION_NOT_CARRIED`.
   */
  readonly resume_account?: ClaudeAccountRef | undefined;
  /** The computer is not its agent's own (awayRuns.ts, only to an `away_runs` daemon): it starts with all it needs, or not at all. */
  readonly away?: true | undefined;
}

export interface RunDeliverFrame {
  readonly type: "run:deliver";
  readonly run_id: string;
  /**
   * `inline` carries the messages themselves and always reaches the agent.
   * `notice` only says that something is new; the daemon drops it while the
   * agent has an earlier notice it has not acted on, unless it is `urgent`.
   * `steer` (T-1462, only to a `steer` daemon, with `steer_id`) goes only into the turn running now, never begins one:
   * refused, it is answered with `run:steer_refused`; run by a turn that ended well, that turn's end lists it in `steered`.
   */
  readonly mode: "inline" | "notice" | "steer";
  /** Names a `steer` delivery; the runtime's input carries it too. */
  readonly steer_id?: string | undefined;
  readonly urgent: boolean;
  /** What the agent is given, ready to be handed to the runtime. */
  readonly text: string;
  readonly seen: readonly DeliveredMessages[];
  /**
   * On every `inline` delivery, and larger on each later one of the same Run. The daemon says how far it got
   * with them (`received_through`, `delivered_through`), and the server counts as given to a turn only what was.
   */
  readonly delivery_seq?: number | undefined;
  /**
   * On every `inline` delivery: the Doc bound to the channel the conversation belongs to, as it stands, or null when
   * there is none the agent can see. Absent on a notice, and from a server older than guides: nothing is known then.
   */
  readonly guide?: ChannelGuideSnapshot | null | undefined;
  /**
   * Begin the turn this delivery starts in a new session of the runtime, the old one closed, when the old one is
   * quiet: no turn running and no task of the runtime's own (a background command, a subagent) unfinished. Otherwise
   * it goes to the old session like any delivery, and nothing of what is running is stopped. Sent only to a daemon
   * that says `fresh_session` (`FRESH_SESSION_FEATURE`), with a delivery put together for a new session.
   */
  readonly fresh_session?: true | undefined;
}

/**
 * A channel's guide, one version of it, whole. The daemon decides what a session is shown of it: the text in a
 * new session, what changed in one that goes on, nothing when it has seen this version.
 */
export interface ChannelGuideSnapshot {
  /** The channel as the agent addresses it, such as `#dev`. */
  readonly channel: string;
  /** Such as `D-2`. */
  readonly doc: string;
  readonly doc_id: string;
  readonly version: number;
  /** The text of that version. */
  readonly content: string;
}

export interface RunStopFrame {
  readonly type: "run:stop";
  readonly run_id: string;
  /** `ended`: the server has already ended the Run, and nothing more from it will be accepted. */
  readonly reason: "requested" | "ended";
  /**
   * With `requested`, only to a `claude_accounts` daemon: once the Run is at rest, with nothing given to it left to do.
   * It begins no turn of Pier's own meanwhile. Sent again after a reconnection, it asks the same.
   */
  readonly when_quiet?: true | undefined;
}

/**
 * The Task is closed and no session of it is running: its worktree is to be
 * removed if nothing in it would be lost. Sent again until `workspace:settled` answers.
 */
export interface WorkspaceSettleFrame {
  readonly type: "workspace:settle";
  readonly task_ref: string;
  readonly repo_path: string;
  readonly path: string;
}

/**
 * Send the Run's transcript from entry `after` on (0 is the first), or without `after` the newest entries;
 * as many as fit `RUN_LOG_LIMITS.answerBytes`. Answered by `run:logs` with the same `request_id`.
 */
export interface RunLogsRequestFrame {
  readonly type: "run:logs_request";
  readonly request_id: string;
  readonly run_id: string;
  readonly after?: number | undefined;
}

/** How many Runs one `run:context_request` asks of at most, and how much of each transcript the daemon reads. */
export const RUN_CONTEXT_LIMITS = { runs: 20, bytesPerRun: 8_000_000, tools: 30 } as const;

/** Add up what the Runs' transcripts record, by part (`RunContextPartsDto`). Answered by `run:context`. */
export interface RunContextRequestFrame {
  readonly type: "run:context_request";
  readonly request_id: string;
  readonly run_ids: readonly string[];
}

/**
 * How many Runs one `run:mcp_request` asks of at most, how many MCP tools the answer lists for one Run (the most
 * recently called), and how long a server or tool name in it may be. Together they keep an answer well under what
 * the server takes in one frame.
 */
export const RUN_MCP_LIMITS = { runs: 50, calls: 20, nameLength: 100 } as const;

/** Which MCP tools the Runs' transcripts record calls of (T-603). Answered by `run:mcp`. */
export interface RunMcpRequestFrame {
  readonly type: "run:mcp_request";
  readonly request_id: string;
  readonly run_ids: readonly string[];
}

/** How long a side question's text and answer may be, and how long the daemon gives the runtime to answer. */
export const SIDE_QUESTION_LIMITS = { questionLength: 2_000, answerLength: 8_000, answerTimeoutMs: 90_000 } as const;

/**
 * Ask a Run's agent one question from a throwaway copy of its conversation, which ends with the answer: the
 * Run itself is not interrupted and never sees it. Answered by `run:side_answer` with the same `request_id`.
 */
export interface RunSideQuestionFrame {
  readonly type: "run:side_question";
  readonly request_id: string;
  readonly run_id: string;
  readonly question: string;
}

export interface PingFrame {
  readonly type: "ping";
}

/**
 * Which of a Task's pull requests are still open, and which merged, asked before the Task is done (T-39,
 * T-108). The daemon holds the Task's worktrees and has `gh`; it answers `task:prs` with those it finds to be
 * the Task's own.
 */
export interface TaskPrsRequestFrame {
  readonly type: "task:prs_request";
  readonly request_id: string;
  readonly task_ref: string;
  /** The Task's worktrees on this machine: the repository and the Task's branch in it. */
  readonly workspaces: readonly { readonly repo_path: string; readonly branch: string }[];
  /** Pull request links found in what the Task is closed with; each counts only once it is seen to be the Task's. */
  readonly links: readonly string[];
  /**
   * When the Task was made (T-108): its merged pull requests are looked for among those changed since. Absent
   * from servers from before; then only links are looked at for merged ones.
   */
  readonly since?: string | undefined;
}

/**
 * What became of the pull requests of the Tasks whose worktrees this machine holds (T-209): asked every
 * `PR_WATCH_INTERVAL_MS` of a daemon that says `TASK_PR_WATCH_FEATURE`, for the Tasks still being worked on. The
 * daemon reads them with its `gh` and answers `task:pr_watch` with what it sees now; the server compares that
 * with what it has said in each Task's workroom already, so a reading that is missed is made up by the next.
 */
export interface TaskPrWatchRequestFrame {
  readonly type: "task:pr_watch_request";
  readonly request_id: string;
  readonly tasks: readonly {
    readonly task_ref: string;
    /** The Task's worktrees on this machine. */
    readonly workspaces: readonly { readonly repo_path: string; readonly branch: string }[];
    /** When the Task was made: its pull requests are among those changed since. */
    readonly since: string;
    /** The feedback said in its workroom already (`PrFeedbackDto.id`), which need not be carried again. */
    readonly said_feedback?: readonly string[] | undefined;
  }[];
  /** Every handle an agent has or had, in lower case: feedback signed with one is the agent's (T-874). */
  readonly signers?: readonly string[] | undefined;
}

/** How often the server asks for `task:pr_watch_request`. */
export const PR_WATCH_INTERVAL_MS = 2 * 60_000;

export type ServerFrame =
  | RunLogsRequestFrame
  | RunContextRequestFrame
  | RunMcpRequestFrame
  | TaskPrsRequestFrame
  | TaskPrWatchRequestFrame
  | ReleaseWatchRequestFrame
  | RepoPullsRequestFrame
  | RepoItemsRequestFrame
  | TaskReviewMaterialRequestFrame
  | PanelStartFrame
  | ExecCodeRequestFrame
  | ExecStartFrame
  | PanelStopFrame
  | RuntimeUsageRequestFrame
  | RuntimeLimitResetFrame
  | RuntimeLoginRequestFrame
  | RunSideQuestionFrame
  | RunnerWelcomeFrame
  | RunnerPausedFrame
  | RunnerResumedFrame
  | RunStartFrame
  | RunDeliverFrame
  | RunStopFrame
  | WorkspaceSettleFrame
  | BackgroundStopFrame
  | BackgroundOutputRequestFrame
  | BackgroundWakeAnswerFrame
  | BackgroundWakesTakenFrame
  | PingFrame
  | PongFrame;

// --- Daemon to server ---

/** Sent after connecting, and again whenever the daemon wants the server's list of live Runs. */
export interface RunnerReadyFrame {
  readonly type: "runner:ready";
  /** A daemon that reports its local default accepts idle_stop_minutes on run:start. */
  readonly default_idle_stop_minutes?: number | undefined;
  readonly runner_version: string;
  /** Every Run the daemon is running. A Run the server thinks is live here and that is not listed is lost. */
  readonly active_run_ids: readonly string[];
  /** Every isolated panel model run the daemon is running (`PANEL_RUN_FEATURE`), those of `pier exec` included. */
  readonly active_panel_run_ids?: readonly string[] | undefined;
  /**
   * For each of those Runs, the `delivery_seq` of the last inline delivery that reached the daemon; 0 when none
   * did. A later one the server sent was lost with a connection and will never arrive. A daemon that leaves
   * this out is taken to have received everything.
   */
  readonly received_through?: Readonly<Record<string, number>> | undefined;
  /** The background processes running on this machine. */
  readonly background?: readonly BackgroundProcessDto[] | undefined;
  /** Those that ended lately. Absent from older daemons. */
  readonly background_ended?: readonly BackgroundEndedDto[] | undefined;
  /** For each Run at work here, what its agent is doing now and when its runtime last reported. */
  readonly run_activities?: Readonly<Record<string, RunActivityReport>> | undefined;
  /** What this daemon can be asked beyond what every daemon can, such as `task_prs`. Absent from older daemons. */
  readonly features?: readonly string[] | undefined;
  /** The protocol versions it speaks (`RUNNER_PROTOCOLS`). Absent from older daemons, which speak `LEGACY_RUNNER_PROTOCOLS`. */
  readonly protocols?: readonly number[] | undefined;
  /** The full commit the daemon was built from, 40 hex digits. Absent when it does not know, such as from a checkout without git. */
  readonly build_sha?: string | undefined;
}

/** A daemon that says this in `runner:ready` answers `task:prs_request`. */
export const TASK_PRS_FEATURE = "task_prs";
/** A daemon that answers `run:context_request`. */
export const RUN_CONTEXT_FEATURE = "run_context";
/** A daemon that answers `run:mcp_request`, and keeps the MCP server of each tool call in its transcripts (T-603). */
export const RUN_MCP_FEATURE = "run_mcp";

/** A daemon that says this in `runner:ready` answers `task:pr_watch_request` (T-209). */
export const TASK_PR_WATCH_FEATURE = "task_pr_watch";

/** A daemon that says this in `runner:ready` heeds `fresh_session` on `run:deliver` (T-629). */
export const FRESH_SESSION_FEATURE = "fresh_session";

/** A daemon that says this in `runner:ready` takes `run:deliver` in `mode: "steer"` (T-1462). */
export const STEER_FEATURE = "steer";
/** The most `steered` or `steering` one `run:turn_end` lists; more are left out, to be listed again by a later delivery. */
export const STEERS_PER_END = 100;

/**
 * Why a Run keeps a paused daemon from coming to rest: a turn running, input on its way to the runtime or waiting for
 * its next turn, tasks the runtime runs on its own between turns, or anything else (a side question, being stopped).
 */
export const DRAIN_BUSY_KINDS = ["turn", "input", "background", "other"] as const;
export type DrainBusyKind = (typeof DRAIN_BUSY_KINDS)[number];

/** How often a paused daemon sends `runner:drain` when nothing changed. */
export const DRAIN_REPORT_EVERY_MS = 30_000;

/**
 * The Run is alive and its runtime has done something since the last one: renews the Run's lease,
 * and while a turn runs may carry what the root agent is doing now and when its runtime last reported.
 */
export interface RunEventFrame {
  readonly type: "run:event";
  readonly run_id: string;
  readonly summary?: string | null | undefined;
  readonly last_activity_at?: string | null | undefined;
}

/**
 * A turn of the Run began. Sent before that turn's `run:turn_end`. The server learns of turns it did not start
 * this way: one begun by a notice, by input the runtime had queued, or by the daemon itself.
 */
export interface RunTurnStartFrame {
  readonly type: "run:turn_start";
  readonly run_id: string;
  /**
   * The turn's number within the Run, from 1, counted on across every runtime session the Run opens. Its
   * `run:turn_end` carries the same number, so a repeated frame is told from the next turn's. Absent from older daemons.
   */
  readonly turn_seq?: number | undefined;
}

/**
 * The Run's runtime took an inline delivery into a turn: the messages it showed in full, as listed in its `seen`
 * (none when it only pointed to one too long to show), have reached the agent. One handed into a running turn is reported
 * when the runtime says it has read it, by a daemon that knows (T-1800: Claude Code reads it only once the command it is
 * running ends), or else when the runtime accepts it. For the receipts people see, and for a
 * stop: of what was handed into a turn after it began, a turn that is stopped is done only with what was reported here
 * (T-1799). Lost with a connection, the receipt is made up for when the turn ends, and after a stop the agent is given
 * the messages once more.
 */
export interface RunReceivedFrame {
  readonly type: "run:received";
  readonly run_id: string;
  readonly message_ids: readonly string[];
  /** The `delivery_seq` of the delivery the runtime took. Absent from older daemons. */
  readonly delivery_seq?: number | undefined;
}

export interface RunTurnEndFrame {
  readonly type: "run:turn_end";
  readonly run_id: string;
  /** `error` covers a turn that failed and a runtime that would not take the input at all. */
  readonly outcome: "ok" | "error" | "aborted";
  /** A coarse class such as `auth`, `quota`, `rate_limited` or `runtime_exited`. */
  readonly error_class?: string | undefined;
  /** The runtime's own words. */
  readonly reason?: string | undefined;
  /**
   * For `quota`: when the runtime said the limit resets, as an ISO instant; absent when it did not say. It may be
   * past already, and then means nothing. A server that does not know the field ignores it.
   */
  readonly resets_at?: string | undefined;
  /** For `quota`: the runtime's own name for the limit that was reached, such as `five_hour`, where it said. */
  readonly limit_type?: string | undefined;
  /** The runtime session to resume later; absent when none was opened. */
  readonly runtime_session_id?: string | undefined;
  /** The Run's total so far. */
  readonly usage: TokenUsage;
  /** The parts of `usage` that a model the runtime named spent. Absent from older daemons. */
  readonly by_model?: readonly ModelUsageDto[] | undefined;
  /** The model the runtime says the Run's session uses now; absent when it has not said. */
  readonly model?: string | undefined;
  /**
   * The `delivery_seq` of the last inline delivery that this turn, or one before it, was given; 0 when none was.
   * A later one that has reached the daemon begins a turn of its own, which ends with its own frame. A daemon
   * that leaves this out is taken to have given the turn everything the server sent.
   */
  readonly delivered_through?: number | undefined;
  /**
   * The number its `run:turn_start` carried. Absent from older daemons, and when no turn began: a runtime that
   * would not take the input at all.
   */
  readonly turn_seq?: number | undefined;
  /**
   * How large the context of `runtime_session_id` is now, as the runtime reports it at the end of a root turn;
   * null when it cannot say, as right after a compaction. Absent from older daemons.
   */
  readonly context_tokens?: number | null | undefined;
  /**
   * When the turn ended, by the daemon's clock (ISO 8601). Sent again unchanged when the frame is repeated, so a
   * report repeated after a reconnection still dates the turn to its real end.
   */
  readonly ended_at?: string | undefined;
  /** Its session was opened before the sign-in changed, or may have (runtimeLogins.ts): its limit or success is that account's. */
  readonly account_switched?: true | undefined;
  /** The `steer_id`s this end settles: a turn that ended well ran them. */
  readonly steered?: readonly string[] | undefined;
  /** Those the runtime took and left for a turn it began after this one (T-1180), whose end settles them, or fails the Run. */
  readonly steering?: readonly string[] | undefined;
}

/** A `steer` delivery reached no turn: none was running, or the runtime would not take it. Nothing of it reached the agent. */
export interface RunSteerRefusedFrame {
  readonly type: "run:steer_refused";
  readonly run_id: string;
  readonly steer_id: string;
}

/** The Run's processes are gone. */
export interface RunStoppedFrame {
  readonly type: "run:stopped";
  readonly run_id: string;
  /**
   * `requested`: the server asked. `fenced`: the server refused a request of the Run.
   * `idle`: the runtime sat unused past its limit. `failed`: the Run could not go on.
   * `unknown`: the daemon was told about a Run it does not have.
   */
  readonly reason: "requested" | "fenced" | "idle" | "failed" | "unknown";
  /** The Run's final total; absent for `unknown`. */
  readonly usage?: TokenUsage | undefined;
  readonly by_model?: readonly ModelUsageDto[] | undefined;
  readonly model?: string | undefined;
}

/** The answer to `task:prs_request`: the Task's own pull requests that are open, or why they could not be read. */
export interface TaskPrsFrame {
  readonly type: "task:prs";
  readonly request_id: string;
  readonly open_prs: readonly TaskPullRequestDto[];
  /** Set when GitHub could not be asked, in words that follow "could not read the pull requests: ". */
  readonly error?: string | undefined;
  /**
   * The Task's own pull requests that are merged (T-108), kept with the Task once it is done. Absent from a
   * daemon from before them. Only the server computes deployment status when serving the Task.
   */
  readonly merged_prs?: readonly Omit<TaskMergedPrDto, "deployed" | "while_open">[] | undefined;
  /** Set when the merged ones could not all be read; those in `merged_prs` were. Same wording as `error`. */
  readonly merged_error?: string | undefined;
}

/**
 * One of a Task's own pull requests as it stands now (T-209), by the rules `task:prs` finds them by. Only what
 * the server may say of it: the result of the checks on its head, and Codex's reviews of its head, while it is
 * open; that it was merged or closed, once it is.
 */
export interface PrStatusDto {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "merged" | "closed";
  /** The commit its head is at, in full. */
  readonly head: string;
  /** The target branch name the pull request merges into (`main`, `release/1.0`), when reported. */
  readonly base_ref?: string | undefined;
  /** For a merged one, the commit GitHub made or used for the merge, in full. */
  readonly merge_commit?: string | undefined;
  /**
   * The checks on the head, once every one of them has finished; absent while any runs, when there are none, or
   * when they could not all be read. `signature` is `pass` when all passed, and otherwise stands for the runs that
   * failed, so a failure run again that fails again is another result.
   */
  readonly checks?:
    | {
        readonly signature: string;
        readonly total: number;
        /** The checks that did not pass, as `name (conclusion)`; empty when all passed. */
        readonly failed: readonly string[];
      }
    | undefined;
  /** Codex's reviews of the head that have finished, at most one of each kind. */
  readonly reviews?:
    | readonly {
        readonly kind: "code" | "security";
        /** `completed`, or another word Codex used for how the review ended. */
        readonly status: string;
        /** Whether it found anything; null when it did not say. */
        readonly findings: boolean | null;
      }[]
    | undefined;
  /** What the daemon's own `gh` account wrote on it while open, as comments and reviews (T-874, prFeedback.ts). */
  readonly feedback?: readonly PrFeedbackDto[] | undefined;
}

/** The answer to `task:pr_watch_request`, Task by Task. */
export interface TaskPrWatchFrame {
  readonly type: "task:pr_watch";
  readonly request_id: string;
  readonly tasks: readonly {
    readonly task_ref: string;
    readonly prs: readonly PrStatusDto[];
    /** Set when the Task's pull requests could not all be read: then nothing of it is said this time. */
    readonly error?: string | undefined;
  }[];
}

/** What became of a closed Task's worktree. */
export interface WorkspaceSettledFrame {
  readonly type: "workspace:settled";
  readonly task_ref: string;
  readonly path: string;
  /** `removed`: it is gone, and its branch is still there. `kept`: it was left as it is, for `reason`. */
  readonly outcome: "removed" | "kept";
  /** Why it was kept, to follow "because": `it has uncommitted changes`. */
  readonly reason?: string | undefined;
}

/** The answer to `run:context_request`: a Run this machine kept no transcript of is left out. */
export interface RunContextFrame {
  readonly type: "run:context";
  readonly request_id: string;
  readonly runs: readonly { readonly run_id: string; readonly parts: RunContextPartsDto }[];
}

/** The answer to `run:mcp_request`: a Run this machine kept no transcript of is left out. */
export interface RunMcpFrame {
  readonly type: "run:mcp";
  readonly request_id: string;
  readonly runs: readonly RunMcpReading[];
}

/** The answer to `run:logs_request`. */
export interface RunLogsFrame {
  readonly type: "run:logs";
  readonly request_id: string;
  /** `entries[0]` is entry number `first`; 0 is the first of the Run. */
  readonly first: number;
  readonly entries: readonly RunLogEntry[];
  /** How many entries the transcript has. */
  readonly total: number;
  /** Given while the Run's session is open on the machine and its runtime has reported how full the context is. */
  readonly context?: RunContextReading | undefined;
}

/**
 * Why a side question got no answer: the Run is not running here, has no conversation yet, its runtime cannot
 * fork one, the Run or the machine already has as many questions in flight as it takes, the runtime took longer
 * than `SIDE_QUESTION_LIMITS.answerTimeoutMs`, or it failed.
 */
export const SIDE_QUESTION_FAILURES = ["not_running", "no_conversation", "unsupported", "busy", "timed_out", "failed"] as const;
export type SideQuestionFailure = (typeof SIDE_QUESTION_FAILURES)[number];

/** The answer to `run:side_question`. `usage` is what the question spent, when the runtime said; it is never the Run's. */
export interface RunSideAnswerFrame {
  readonly type: "run:side_answer";
  readonly request_id: string;
  readonly outcome: "answered" | SideQuestionFailure;
  /** With `answered`: at most `SIDE_QUESTION_LIMITS.answerLength` characters, `truncated` when the runtime said more. */
  readonly answer?: string | undefined;
  readonly truncated?: boolean | undefined;
  /** Otherwise, why there is none. */
  readonly reason?: string | undefined;
  readonly usage?: TokenUsage | undefined;
}

export interface PongFrame {
  readonly type: "pong";
}

/** A model a runtime on the machine offers now, as `listModels` reports it. */
export interface RuntimeModelDto {
  /** What to ask the runtime for, as an agent's `model`. */
  readonly id: string;
  readonly display_name?: string | undefined;
  /** The efforts it takes, in the runtime's own words; absent when the runtime does not say. */
  readonly effort_levels?: readonly string[] | undefined;
  readonly default_effort?: string | undefined;
  /** The one a session uses when no model is asked for, where the runtime says so. */
  readonly default?: boolean | undefined;
}

/** How much of a runtime's list the server takes; the daemon trims what it sends to fit. */
export const RUNTIME_CATALOG_LIMITS = { models: 200, id: 200, effortLevels: 20, effort: 40, reason: 500 } as const;

/** What one runtime on the machine offers: its models, or why it lists none. */
export type RuntimeCatalogDto =
  | {
      readonly status: "ok";
      readonly models: readonly RuntimeModelDto[];
      /** It can answer a side question from a copy of a Run's conversation (`run:side_question`). */
      readonly side_question?: boolean | undefined;
      /** Verified zero-tool, zero-host-MCP, ephemeral isolated execution is available for `panel:start`. */
      readonly isolated_panel?: boolean | undefined;
      /** Why `isolated_panel` is not enabled on this machine when `status === "ok"`. */
      readonly isolated_panel_reason?: string | undefined;
      /** It can be called with `pier exec` here (execs.ts). */
      readonly exec?: RuntimeExecDto | undefined;
    }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      /**
       * It is installed, and unavailable only because it is signed in nowhere, so a sign-in is what it needs. Not every
       * runtime says so: Codex lists its models signed out too. Absent from older daemons.
       */
      readonly signed_out?: true | undefined;
    };

/** The models each runtime on the machine offers, sent once the daemon has asked them. */
export interface RunnerModelsFrame {
  readonly type: "runner:models";
  /** `runtimes.claude` is the computer's own sign-in alone, whatever other accounts there are. */
  readonly runtimes: Readonly<Record<string, RuntimeCatalogDto>>;
  /** From a `claude_accounts` daemon. */
  readonly claude_accounts?: ClaudeAccountsReport | undefined;
}

/**
 * The machine's memory as its daemon read it, in bytes. `available` is what new work can still get without
 * swapping: on Linux MemAvailable within the cgroups' hard limits, on macOS what Activity Monitor leaves out of
 * "Memory Used" (app memory, wired and compressed).
 */
export interface MachineMemoryReading {
  readonly total: number;
  readonly available: number;
}

/**
 * The disk holding the daemon's state directory (`path`, normally `~/.pier`) as its daemon read it, in bytes:
 * `used` is what is taken, `free` what an ordinary process may still write. On a disk with reserved blocks the two
 * add up to less than `total`.
 */
export interface MachineDiskReading {
  readonly path: string;
  readonly total: number;
  readonly used: number;
  readonly free: number;
}

/** Longest `MachineDiskReading.path` a daemon sends. */
export const MACHINE_DISK_PATH_LIMIT = 1_000;

/** A reading as the server keeps it, with when it arrived (by the server's clock). */
export type MachineMemoryDto = MachineMemoryReading & { readonly read_at: string };
export type MachineDiskDto = MachineDiskReading & { readonly read_at: string };

export const MACHINE_DEVICES = ["mac_mini", "macbook", "macbook_air", "macbook_pro", "linux", "linux_cloud"] as const;
export type MachineDevice = (typeof MACHINE_DEVICES)[number];

/** Sent on connection and every `MACHINE_REPORT_INTERVAL_MS`. Failed readings leave the last good ones in place. */
export interface RunnerMachineFrame {
  readonly type: "runner:machine";
  /** Omitted on failure and by older daemons. Null means a known generic computer. */
  readonly device?: MachineDevice | null | undefined;
  readonly memory: MachineMemoryReading | null;
  readonly disk: MachineDiskReading | null;
  /** The names, never the paths, of the repositories a Task can start in here now (awayRuns.ts). Omitted by older daemons. */
  readonly repositories?: readonly string[] | undefined;
}

/** How often a connected daemon reports its machine's memory and disk. */
export const MACHINE_REPORT_INTERVAL_MS = 60_000;

/** The daemon is shutting down: give it no new Runs. */
export interface RunnerDrainingFrame {
  readonly type: "runner:draining";
}

/**
 * While its runner is paused, which of the daemon's Runs keep it from coming to rest, and why; sent when that changes
 * and every `DRAIN_REPORT_EVERY_MS` (T-737). Empty `busy`: it is at rest.
 */
export interface RunnerDrainFrame {
  readonly type: "runner:drain";
  /** The pause it drains for. */
  readonly pause_id: string;
  readonly busy: readonly { readonly run_id: string; readonly why: DrainBusyKind }[];
  /** Whether the daemon is at rest: false also while it has work in hand outside any Run, as a request to its runtime. */
  readonly quiet: boolean;
}

export type DaemonFrame =
  | RunnerReadyFrame
  | RunLogsFrame
  | RunContextFrame
  | RunMcpFrame
  | RunSideAnswerFrame
  | RunEventFrame
  | RunTurnStartFrame
  | RunReceivedFrame
  | RunTurnEndFrame
  | RunSteerRefusedFrame
  | RunStoppedFrame
  | WorkspaceSettledFrame
  | TaskPrsFrame
  | TaskPrWatchFrame
  | ReleaseWatchFrame
  | RepoPullsFrame
  | RepoItemsFrame
  | TaskReviewMaterialFrame
  | PanelEventFrame
  | PanelAnswerFrame
  | ExecCodeFrame
  | BackgroundSnapshotFrame
  | BackgroundOutputFrame
  | BackgroundWakeRequestFrame
  | BackgroundWakesFrame
  | PingFrame
  | PongFrame
  | RunnerDrainingFrame
  | RunnerDrainFrame
  | RunnerModelsFrame
  | RunnerMachineFrame
  | RuntimeUsageFrame
  | RuntimeLimitResetResultFrame
  | RuntimeAccountResultFrame
  | RuntimeLoginFrame;
