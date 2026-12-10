/**
 * What an agent's Runs spent, for its details page (`GET /api/agents/:handle/usage`): by Task, by the conversation
 * each Run was started for, Run by Run, and turn by turn. Costs are estimates at the API's list prices, worked out by
 * the server from the model each Run's runtime named and the price list the Run was stamped with when it started.
 */

import type { ConversationDto, RunStatus } from "./index.ts";

/** Runs that started in the last 24 hours, the last 7 days, or at any time. */
export const USAGE_PERIODS = ["24h", "7d", "all"] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];

/**
 * How much of a value is known.
 * - `complete`: every Run counted reported it.
 * - `partial`: some did; the value covers only theirs. A cost is then a lower bound.
 * - `unknown`: none did; the value is null. Shown as "—".
 */
export const USAGE_STATUSES = ["complete", "partial", "unknown"] as const;
export type UsageStatus = (typeof USAGE_STATUSES)[number];

export interface UsageValue {
  readonly value: number | null;
  readonly status: UsageStatus;
}

export interface UsageTokens {
  /** All input, cache reads and writes included. */
  readonly input: UsageValue;
  /** Input neither read from nor written to the prompt cache: unknown while either cache count is. */
  readonly input_new: UsageValue;
  readonly cache_read: UsageValue;
  readonly cache_write: UsageValue;
  readonly output: UsageValue;
}

/**
 * An estimate in US dollars at the API's list prices, whatever the account actually pays (a subscription pays
 * none of it per token). `partial` leaves out what could not be priced: tokens of a model the price list does not
 * have or that no model was named for, such as sub-agents', and input not known to be new or a cache write. Cache
 * writes are priced at the 5-minute rate (`estimate.cache_write_rate`); writes kept for an hour cost more, so a
 * cost with cache writes in it is a lower bound and `partial` as well.
 */
export interface UsageCost {
  readonly usd: number | null;
  readonly status: UsageStatus;
}

export interface UsageSummaryDto {
  readonly runs: number;
  readonly tokens: UsageTokens;
  readonly cost: UsageCost;
}

export interface UsageTaskDto {
  /** `T-42`. */
  readonly ref: string;
  readonly title: string;
}

/**
 * Runs grouped by the Task they were for, or by the conversation they were started for. A Run also answers
 * messages from elsewhere as they come; it counts only in the conversation it was started for.
 */
export interface UsageGroupDto {
  /**
   * What `?group=` takes to list the group's Runs: `task:<id>`, `conversation:<id>`, `no_task` (the Runs that were
   * not for a Task), `hidden_task` (the Runs for Tasks the caller cannot see, together) or `hidden_conversation`
   * (the Runs started for conversations the caller cannot see, together).
   */
  readonly key: string;
  /** Set on a group of `by_task` the caller can see. */
  readonly task: UsageTaskDto | null;
  /** The conversation of a group of `by_conversation`, or the Task's workroom; null for the other groups. */
  readonly conversation: ConversationDto | null;
  readonly summary: UsageSummaryDto;
}

/** One turn of a Run: what the Run's total grew by from the turn before. */
export interface TurnUsageDto {
  /** From 1, counting on across the runtime sessions of the Run. */
  readonly seq: number;
  readonly ended_at: string;
  readonly tokens: UsageTokens;
  readonly cost: UsageCost;
}

/**
 * What a Run spent that no single turn can be given.
 * - `gap`: the reports of turns `after_seq + 1` to `through_seq - 1` were lost, or, before the earliest turn
 *   given, are not given one by one (`AGENT_USAGE_TURNS_LISTED`); this is those turns and turn
 *   `through_seq` together.
 * - `after_last_turn`: reported when the Run stopped, after its last turn `after_seq`.
 */
export interface UnattributedUsageDto {
  readonly kind: "gap" | "after_last_turn";
  /** 0: from the Run's start. */
  readonly after_seq: number;
  /** Null for `after_last_turn`. */
  readonly through_seq: number | null;
  readonly tokens: UsageTokens;
  readonly cost: UsageCost;
}

export interface RunUsageDto {
  readonly id: string;
  readonly status: RunStatus;
  readonly started_at: string;
  /** Null while the Run is alive. */
  readonly ended_at: string | null;
  /** The machine the Run ran on, as `AgentRunDto.runner_name`. */
  readonly runner_name: string;
  /** The runtime the Run started, such as `claude`; null for a Run from before this was kept. */
  readonly runtime: string | null;
  /** The model its runtime last named, its own report and never the agent's setting; null until it has named one. */
  readonly model: string | null;
  /** The price list the Run's cost is worked out with, fixed when it started; null for a Run from before price lists. */
  readonly price_version: string | null;
  /** Null when the Run was not for a Task, or the caller cannot see it. */
  readonly task: UsageTaskDto | null;
  /** The conversation the Run was started for; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly tokens: UsageTokens;
  readonly cost: UsageCost;
  /** False for a Run whose daemon numbered no turns: only its total is known. */
  readonly turns_recorded: boolean;
  /**
   * Oldest first: those numbered within `AGENT_USAGE_TURNS_LISTED` of its latest. Only turns whose report and the
   * report of the turn before arrived; the earlier turns are the gap before the first.
   */
  readonly turns: readonly TurnUsageDto[];
  readonly unattributed: readonly UnattributedUsageDto[];
}

/** How many Runs `GET /api/agents/:handle/usage` lists at most, newest first. */
export const AGENT_USAGE_RUNS_LISTED = 50;

/** How many of a listed Run's latest turns, by number, `GET /api/agents/:handle/usage` gives one by one. */
export const AGENT_USAGE_TURNS_LISTED = 100;

/** `GET /api/agents/:handle/usage?period=24h|7d|all[&group=<key>]`; `period` defaults to `7d`. */
export interface AgentUsageResponse {
  readonly period: UsagePeriod;
  /** The earliest start of a Run counted; null for `all`. */
  readonly since: string | null;
  /**
   * Costs are always estimates at the API's list prices, of the price list named, with every cache write priced at
   * the 5-minute rate as the lower bound.
   */
  readonly estimate: {
    readonly basis: "api_list_price";
    readonly current_price_version: string;
    readonly cache_write_rate: "5m";
  };
  /** Every Run of the agent that started in the period. */
  readonly total: UsageSummaryDto;
  /** Most spent first. */
  readonly by_task: readonly UsageGroupDto[];
  /** Most spent first. */
  readonly by_conversation: readonly UsageGroupDto[];
  /** The group `runs` is limited to, as asked; null for all. */
  readonly group: string | null;
  /** The newest `AGENT_USAGE_RUNS_LISTED` of the period (and group), with their turns. */
  readonly runs: readonly RunUsageDto[];
  /** More Runs than are listed match. */
  readonly more_runs: boolean;
}

/** Calendar-day windows for workspace token usage (`GET /api/usage`). */
export const WORKSPACE_USAGE_PERIODS = ["7d", "14d", "30d", "90d"] as const;
export type WorkspaceUsagePeriod = (typeof WORKSPACE_USAGE_PERIODS)[number];

/** Dimensions a workspace's daily token usage can be grouped by. */
export const WORKSPACE_USAGE_DIMENSIONS = ["model", "agent", "runtime", "computer"] as const;
export type WorkspaceUsageDimension = (typeof WORKSPACE_USAGE_DIMENSIONS)[number];

/**
 * One series in a workspace usage breakdown (a model, an agent, a runtime, or a computer).
 * `key` is shared between `by_<dimension>` and each day's `by_<dimension>`:
 * - `model:<normalized_model>` or `no_model`
 * - `agent:<handle>`
 * - `runtime:<runtime>` or `no_runtime`
 * - `computer:<runner_id>`
 */
export interface WorkspaceUsageSeriesDto {
  readonly key: string;
  readonly dimension: WorkspaceUsageDimension;
  /** Normalized model id (`claude-opus-5-5`, `gpt-6.2-astra`), or null for `no_model` and non-model dimensions. */
  readonly model: string | null;
  /** Agent handle (`max`), or null for non-agent dimensions. */
  readonly agent_handle: string | null;
  /** Agent display name, or null for non-agent dimensions. */
  readonly agent_display_name: string | null;
  /** Agent custom avatar seed, or null. */
  readonly agent_avatar_seed: string | null;
  /** Runtime id (`claude`, `codex`, `antigravity`), or null for `no_runtime` and non-runtime dimensions. */
  readonly runtime: string | null;
  /** Runner/computer name (`mini`), or null for non-computer dimensions. */
  readonly runner_name: string | null;
  readonly summary: UsageSummaryDto;
}

/** One slice of a single day's spending, referencing `WorkspaceUsageSeriesDto.key`. */
export interface WorkspaceUsageDaySliceDto {
  readonly key: string;
  readonly summary: UsageSummaryDto;
}

/** One calendar day (`YYYY-MM-DD` in `time_zone`) in chronological order, oldest first. */
export interface WorkspaceUsageDayDto {
  readonly date: string;
  readonly total: UsageSummaryDto;
  readonly by_model: readonly WorkspaceUsageDaySliceDto[];
  readonly by_agent: readonly WorkspaceUsageDaySliceDto[];
  readonly by_runtime: readonly WorkspaceUsageDaySliceDto[];
  readonly by_computer: readonly WorkspaceUsageDaySliceDto[];
}

/** `GET /api/usage?period=7d|14d|30d|90d[&tz=<IANA time zone>]` (owners only). */
export interface WorkspaceUsageResponse {
  readonly period: WorkspaceUsagePeriod;
  /** Validated IANA time zone used to bucket calendar days (`UTC` when none was requested). */
  readonly time_zone: string;
  /** Start of the earliest calendar day included (`00:00` in `time_zone`, as an ISO UTC instant). */
  readonly since: string;
  /** Exclusive upper bound (`00:00` of tomorrow in `time_zone`, as an ISO UTC instant). */
  readonly until: string;
  readonly estimate: AgentUsageResponse["estimate"];
  /** Every Run across the workspace that started within `[since, until)`. */
  readonly total: UsageSummaryDto;
  /** Every calendar day in the window (`7`, `14`, `30`, or `90` entries), oldest first, 0-Run days included. */
  readonly days: readonly WorkspaceUsageDayDto[];
  /** Period totals per dimension, most spent first. */
  readonly by_model: readonly WorkspaceUsageSeriesDto[];
  readonly by_agent: readonly WorkspaceUsageSeriesDto[];
  readonly by_runtime: readonly WorkspaceUsageSeriesDto[];
  readonly by_computer: readonly WorkspaceUsageSeriesDto[];
}
