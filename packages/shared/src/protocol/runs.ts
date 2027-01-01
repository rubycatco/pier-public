/** Runs on the HTTP API: live Runs, side questions, logs, queued wakes, and what an agent runs on and has spent. */

import type { ActorDto } from "./actors.ts";
import type { ComputerObstacle } from "./awayRuns.ts";
import type { ConversationBackgroundDto } from "./background.ts";
import type { ClaudeAccountObstacle } from "./claudeAccounts.ts";
import type { ConversationDto } from "./conversations.ts";
import type { RunLogEntry, RunnerPauseDto, TokenUsage } from "./daemonFrames.ts";
import type { DocBeingEditedDto } from "./docs.ts";
import type { LivePanelRunDto } from "./panels.ts";
import type { TaskModelDto } from "./tasks.ts";
import type { RunContextReading } from "./usage.ts";
import type { ActiveRunStatus, RunStatus } from "./vocabulary.ts";

export interface RunDto {
  readonly id: string;
  readonly agent_handle: string;
  readonly runner_id: string;
  readonly runner_name: string;
  /** The harness that runs the agent, such as `claude` or `codex`; null when none is set. */
  readonly runtime: string | null;
  /** What it was started with: chosen for its Task, or its agent's own. Null when that was left to the runtime; absent from older servers. */
  readonly model?: TaskModelDto | null | undefined;
  /** The name of the Claude account it is on; absent for the computer's own sign-in, and from older servers. */
  readonly account?: string | undefined;
  /** True when the Run works on a Task (`runs.task_id IS NOT NULL`), without naming the Task when hidden. */
  readonly for_task: boolean;
  readonly status: ActiveRunStatus;
  /** The conversation the Run works in; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly started_at: string;
  /** Whether the caller can ask the Run's agent a side question now (`POST /api/runs/:id/side-questions`), and if not, why. */
  readonly side_question: SideQuestionAvailability;
  /** What the root agent is doing right now; null when idle, unreported, or in a conversation the caller cannot see. */
  readonly activity?: string | null | undefined;
  /** When the runtime last reported anything in the open turn; null when idle, unreported, or in a conversation the caller cannot see. */
  readonly last_activity_at?: string | null | undefined;
  /**
   * What the Run's agent last said in the Task's workroom the Run works in; null when it has said nothing there, the
   * Run is idle or in another kind of conversation, or the caller cannot see it. Absent from older servers.
   */
  readonly last_said?: RunLastSaid | null | undefined;
  /**
   * The Docs the Run, at work, changed in this turn and has said nothing of yet (T-1722). Absent when there are none the
   * caller may see, when the caller cannot see the conversation, and from older servers.
   */
  readonly editing?: readonly DocBeingEditedDto[] | undefined;
}

/** An agent's own words on where a Task is: `activity` names a tool, and never what it is for (T-1525). */
export interface RunLastSaid {
  /** On one line, without Markdown marks, cut short when long. */
  readonly text: string;
  readonly at: string;
}

/**
 * `allowed` says whether the caller may ever ask this Run (the owner of its machine, or an owner or admin of the
 * workspace): when it is false the page offers no way to ask at all; when true, `reason` is why not now.
 */
export type SideQuestionAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly allowed: boolean; readonly reason: string };

/** `pending` until the Run's machine answers; `failed` and `timed_out` say why in `reason`. */
export const SIDE_QUESTION_STATUSES = ["pending", "answered", "failed", "timed_out"] as const;
export type SideQuestionStatus = (typeof SIDE_QUESTION_STATUSES)[number];

/** The longest `GET /api/side-questions/:id?wait=<seconds>` waits for an answer before saying it is still pending. */
export const SIDE_QUESTION_MAX_WAIT_SECONDS = 25;

/** How long the server keeps an answer for the person who asked; it never keeps one across a restart. */
export const SIDE_ANSWER_KEPT_MS = 10 * 60 * 1_000;

/**
 * A question put to a Run's agent from a throwaway copy of its conversation (`POST /api/runs/:id/side-questions`,
 * answered 202), and how it stands (`GET /api/side-questions/:id[?wait=<seconds>]`). Only the person who asked
 * can read it. Neither the question nor the answer reaches the Run or any conversation.
 */
export interface SideQuestionDto {
  readonly id: string;
  readonly run_id: string;
  readonly status: SideQuestionStatus;
  /** For `answered`, while the server still keeps it. */
  readonly answer?: string | undefined;
  /** The agent said more than `SIDE_QUESTION_LIMITS.answerLength` characters, and `answer` ends there. */
  readonly truncated?: boolean | undefined;
  /** Why there is no answer: a `failed` or `timed_out` one, or one the server no longer keeps. */
  readonly reason?: string | undefined;
  /** The answer, or why there is none, is no longer kept: it was over `SIDE_ANSWER_KEPT_MS` ago, or the server restarted since. */
  readonly gone?: boolean | undefined;
  readonly asked_at: string;
  readonly answered_at?: string | undefined;
}

/** `GET /api/runs/:id/logs[?after=<n>]`: the Run's transcript, read from its machine. */
export interface RunLogsResponse {
  readonly run_id: string;
  /** `entries[0]` is entry number `first`; 0 is the first of the Run. Ask with `after=<first + entries.length>` for what follows. */
  readonly first: number;
  readonly entries: readonly RunLogEntry[];
  readonly total: number;
  /** How full the Run's context is, while its session is open on its machine and its runtime has said; absent otherwise. */
  readonly context?: RunContextReading | undefined;
}

/**
 * A runtime's account on a machine that reached a usage or rate limit: its agents start no turn before `until`,
 * and what they have to do waits; nothing counts as failed. They may start later than that, when slots are full.
 */
export interface CredentialLimitDto {
  readonly runner_id: string;
  readonly runner_name: string;
  readonly runtime: string;
  /** What the account is called where the runtime has several there (claudeAccounts.ts); absent for the computer's own sign-in. */
  readonly account?: string | undefined;
  /** `quota`: a usage limit, until it resets. `rate_limited`: short throttling. */
  readonly failure: "quota" | "rate_limited";
  /** The runtime's own name for the limit, such as `five_hour`, where it said. */
  readonly limit_type: string | null;
  /** The runtime's words, first line. */
  readonly reason: string;
  /** True: `until` is the reset the runtime reported. False: it is when Pier tries again, as the runtime did not say. */
  readonly reset_reported: boolean;
  readonly until: string;
  /** When the limit was reached. */
  readonly since: string;
}

/**
 * Why something that needs an agent has no Run working on it yet:
 * - `no_runner`: the agent has no runtime or machine set, and cannot be woken.
 * - `runner_offline`: its machine is not connected, or is shutting down.
 * - `runtime_disabled`: the owner turned off the agent's runtime on its computer.
 * - `runner_paused`: its machine is connected but paused (`paused_by`), and is given no new work until it is resumed.
 * - `backoff`: its last Run in the conversation failed; it is tried again at `until`.
 * - `usage_limit`: the account it uses waits for a limit (see `limits`), which `account` names as there.
 * - `account_unavailable`: the Claude account chosen for it (`account`) cannot be used on its machine, by `account_obstacle`.
 * - `computer_unfit`: its Task has to start on `computer`, where it cannot for the reason in `computer_obstacle`, until somebody changes that.
 * - `no_slot`: as many Runs as the machine allows for the runtime are at work (`held_by`).
 * - `no_task_slot`: as many Runs of Tasks as the machine allows are at work (`held_by`); the last slot is kept for what is not a Task.
 * - `busy`: the agent's one Run outside its Tasks is at work in another conversation (`held_by`).
 */
export const WAKE_WAIT_REASONS = ["no_runner", "runner_offline", "runner_paused", "runtime_disabled", "backoff", "usage_limit", "account_unavailable", "computer_unfit", "no_slot", "no_task_slot", "busy"] as const;
export type WakeWaitReason = (typeof WAKE_WAIT_REASONS)[number];

/** Something that needs an agent and got no Run in the server's last pass. */
export interface QueuedWakeDto {
  readonly agent_handle: string;
  /** Id of the machine the agent waits for; null when it has none. */
  readonly runner_id: string | null;
  /** The machine the agent runs on; null when it has none. */
  readonly runner_name: string | null;
  /** The harness that runs the agent; null when none is set. */
  readonly runtime: string | null;
  /** True when what waits is a Task's Run (`taskId !== null`), without naming the Task when hidden. */
  readonly for_task: boolean;
  /** The conversation that needs the agent; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly reason: WakeWaitReason;
  /** When the oldest message that needs the agent there was sent. */
  readonly since: string;
  /**
   * For `backoff`: when the agent is tried again. For `usage_limit` and `account_unavailable` of an agent with Claude accounts
   * of its own: when `account`, the one that can be used soonest, may be used or is looked at again, if that is known.
   */
  readonly until: string | null;
  /**
   * For `usage_limit` and `account_unavailable`: the account's name, absent for the computer's own sign-in with `usage_limit`,
   * and with `unknown` when it is not known which of two accounts could not be confirmed.
   */
  readonly account?: string | undefined;
  readonly account_obstacle?: ClaudeAccountObstacle | undefined;
  /** For `computer_unfit`: the computer's name, or what the Task's label `computer` says, and what is in the way. */
  readonly computer?: string | undefined;
  readonly computer_obstacle?: ComputerObstacle | undefined;
  /** For `runner_paused`: who paused the machine. Absent from a server older than it, and for other reasons. */
  readonly paused_by?: RunnerPauseDto["by"] | undefined;
  /** Ids of the Runs at work that it waits for, oldest first: for `no_slot` and `no_task_slot` those holding the slots, for `busy` the agent's Run. */
  readonly held_by: readonly string[];
}

/** `GET /api/runs`: live Runs. With `?local=true`, only those on the caller's own machine. */
export interface RunsResponse {
  readonly runs: readonly RunDto[];
  /** Accounts whose agents wait for a limit, on the same machines as `runs`. Absent from a server older than this. */
  readonly limits?: readonly CredentialLimitDto[];
  /** What needs an agent but has no Run yet, longest waiting first. Absent from a server older than this. */
  readonly queued?: readonly QueuedWakeDto[];
  /**
   * For the owner alone: what agents started with `pier bg` in conversations, running or ended in the last day.
   * Absent for anyone else, from a server older than this, and when there is none.
   */
  readonly background?: readonly ConversationBackgroundDto[];
  /** In-flight isolated `task review` model runs (`panels.ts`), on the same machines as `runs`. */
  readonly panels?: readonly LivePanelRunDto[];
}

/** A Run of an agent, alive or ended, with what it has spent so far. */
export interface AgentRunDto {
  readonly id: string;
  readonly status: RunStatus;
  readonly runner_name: string;
  /** The conversation the Run works in; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly started_at: string;
  /** Null while the Run is alive. */
  readonly ended_at: string | null;
  readonly usage: TokenUsage;
}

/** What a number of Runs spent together. */
export interface AgentUsageDto extends TokenUsage {
  readonly runs: number;
}

/** How many of an agent's latest Runs `GET /api/agents/:handle` lists. */
export const AGENT_RUNS_LISTED = 20;

/** `GET /api/agents/:handle`: what runs an agent, what it has spent, and its latest Runs. */
export interface AgentDetailsResponse {
  readonly agent: ActorDto & {
    readonly description: string | null;
    /** The harness its Runs start, such as `claude` or `codex`; null when none is set, and the agent cannot be woken. */
    readonly runtime: string | null;
    /** The runtime's own name for the model; null when the runtime is left to its default. */
    readonly model: string | null;
    /** The runtime's own name for a reasoning effort; null when the runtime is left to its default. */
    readonly effort: string | null;
    /** The machine its Runs start on; null when none is set. */
    readonly runner_name: string | null;
    readonly created_at: string;
    /**
     * Set while the account of its runtime on its machine waits for a limit. Absent from a server older than this.
     */
    readonly usage_limit?: CredentialLimitDto | null;
    /** When an owner archived it (`ActorDto.archived_at`); null when it is not. Absent from older servers. */
    readonly archived_at?: string | null | undefined;
  };
  /** A Run counts, with all it spent, in the periods it started in. */
  readonly usage: {
    readonly last_24_hours: AgentUsageDto;
    readonly last_7_days: AgentUsageDto;
    readonly all_time: AgentUsageDto;
  };
  /** The newest `AGENT_RUNS_LISTED`, newest first. */
  readonly runs: readonly AgentRunDto[];
}
