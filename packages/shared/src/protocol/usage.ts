/**
 * What an agent's Runs spent, for its details page (`GET /api/agents/:handle/usage`): by Task, by the conversation
 * each Run was started for, Run by Run, and turn by turn. Costs are estimates at the API's list prices, worked out by
 * the server from the model each Run's runtime named and the price list the Run was stamped with when it started.
 */

import type { ConversationDto, MessageKind, RunStatus } from "./index.ts";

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
 * writes are priced at the shortest-lived rate a model's list has (`estimate.cache_write_rate`), and a model priced
 * request by request (by its length or the time of day) at its lowest tier; writes kept longer, and requests in a
 * higher tier, cost more, so a cost with either in it is a lower bound and `partial` as well.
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
   * Costs are always estimates at the API's standard list prices, each Run's with the list current when it started
   * (`current_price_version` is the one Runs start with now), with every cache write priced at the shortest-lived
   * rate of its model (Anthropic and Kimi: 5 minutes; OpenAI: 30 minutes; others: the input rate) as the lower bound.
   */
  readonly estimate: {
    readonly basis: "api_list_price";
    readonly current_price_version: string;
    readonly cache_write_rate: "shortest";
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

/**
 * `GET /api/usage`: the owner and all agents can read the current usage period. Tokens count on the day they were used,
 * by the same rule as `RecapTokens`: a turn whole on the day it ended.
 */
export interface WorkspaceUsageResponse {
  readonly period: WorkspaceUsagePeriod;
  /** Validated IANA time zone used to bucket calendar days (`UTC` when none was requested). */
  readonly time_zone: string;
  /** Start of the earliest calendar day included (`00:00` in `time_zone`, as an ISO UTC instant). */
  readonly since: string;
  /** Exclusive upper bound (`00:00` of tomorrow in `time_zone`, as an ISO UTC instant). */
  readonly until: string;
  readonly estimate: AgentUsageResponse["estimate"];
  /**
   * What every Run across the workspace used within `[since, until)`. A Run counts in `runs` on each day it used tokens
   * and once in the period total and its series, so the days' `runs` can add up to more. One that used none counts on
   * the day it started.
   */
  readonly total: UsageSummaryDto;
  /** Every calendar day in the window (`7`, `14`, `30`, or `90` entries), oldest first, 0-Run days included. */
  readonly days: readonly WorkspaceUsageDayDto[];
  /** Period totals per dimension, most spent first. */
  readonly by_model: readonly WorkspaceUsageSeriesDto[];
  readonly by_agent: readonly WorkspaceUsageSeriesDto[];
  readonly by_runtime: readonly WorkspaceUsageSeriesDto[];
  readonly by_computer: readonly WorkspaceUsageSeriesDto[];
}

/** How a Run's runtime session began (`runs.session_start`); null on a Run from before it was kept. */
export type RunSessionStart = "resumed" | "fresh" | "fresh_cold";

/**
 * `GET /api/conversations/:id/usage/summary`: what the Runs started for one conversation (a direct conversation, a
 * thread or a Task's workroom) spent, by every agent, as the header's badge shows it. No Run: `runs` is 0.
 */
export interface ConversationUsageSummaryResponse {
  readonly conversation_id: string;
  readonly total: UsageSummaryDto;
}

/** Each Run counted once, by how its session began. `resumed` is what the server asked for: the runtime may have begun anew. */
export interface ConversationSessionStarts {
  readonly fresh: number;
  readonly fresh_cold: number;
  readonly resumed: number;
  readonly unknown: number;
}

/** A message that led to a Run or to a delivery into it, with what tells who said it and when. */
export interface ConversationWakeMessageDto {
  readonly id: string;
  readonly conv_seq: number;
  readonly author_handle: string | null;
  readonly created_at: string;
  readonly kind: MessageKind;
  /** The server wrote it on its own, such as a pull request's result, under the name of the Task's assignee (`MessageDto.by_server`). */
  readonly by_server?: true | undefined;
  /** The event of an agent's own wake coming back: the wake's number (`MessageDto.wake_return`). */
  readonly wake_return?: number | undefined;
}

/** What led to a Run, or to a delivery into it, from the records of what messages led to (kept for a week). */
export interface ConversationWakeSourceDto {
  /** The messages it answered, oldest first; those the caller cannot see are left out. */
  readonly messages: readonly ConversationWakeMessageDto[];
  readonly from_human: boolean | null;
  /** Set when it was a turn done again after one failed. */
  readonly retry: string | null;
}

/** One Run started for the conversation. */
export interface ConversationRunDto {
  readonly id: string;
  readonly agent_handle: string;
  readonly status: RunStatus;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly runtime: string | null;
  readonly model: string | null;
  readonly runner_name: string;
  readonly session_start: RunSessionStart | null;
  /** How many turns its daemon numbered; null when it numbered none. */
  readonly turns: number | null;
  /** How large its runtime said the context was when its last turn ended; null when it did not say. */
  readonly last_context_tokens: number | null;
  readonly tokens: UsageTokens;
  readonly cost: UsageCost;
  /** What started it; null when nothing of it is recorded any more (older than a week) or ever was. */
  readonly started_by: ConversationWakeSourceDto | null;
  /**
   * Deliveries into it after it started, once each, however many messages one carried: `woke` began a turn of an
   * idle Run, `joined` went into a turn already at work. Null when its start is no longer recorded.
   */
  readonly later_deliveries: { readonly woke: number; readonly joined: number } | null;
  /** Its deliveries and turns as they happened, from the same records; empty lists when none is recorded any more. */
  readonly timeline: ConversationRunTimelineDto;
}

/** How many of a Run's deliveries, and of its turns, `ConversationRunDto.timeline` lists at most: the newest. */
export const CONVERSATION_RUN_TIMELINE_LISTED = 200;

/** One turn of a Run, paired from its start and end records; either may be missing (not recorded, or kept no longer). */
export interface ConversationRunTurnDto {
  /** Its number, where the daemon numbered it. */
  readonly seq: number | null;
  readonly started_at: string | null;
  /** Null while it is at work, or when its end was not recorded. */
  readonly ended_at: string | null;
  /** `ok`, `error` or `aborted`, as its end said. */
  readonly outcome: string | null;
}

/** One delivery into a Run: the one that started it, or a later one. */
export interface ConversationRunDeliveryDto {
  readonly at: string;
  readonly started_run: boolean;
  /** For a later one: whether the Run was at rest when it came (it then began a turn). Not which turn took it in. */
  readonly starts_turn: boolean | null;
  /**
   * The index in `turns` of the turn that was given it: the first of the Run's turns to end after it whose end
   * reported it delivered. Null while none has, or when that turn is not listed.
   */
  readonly turn: number | null;
  readonly source: ConversationWakeSourceDto;
}

export interface ConversationRunTimelineDto {
  /** Oldest first. */
  readonly deliveries: readonly ConversationRunDeliveryDto[];
  /** Oldest first. */
  readonly turns: readonly ConversationRunTurnDto[];
  /** True when older deliveries or turns than those listed are recorded. */
  readonly trimmed: boolean;
}

/** How many Runs `GET /api/conversations/:id/usage` lists at most, newest first. */
export const CONVERSATION_USAGE_RUNS_LISTED = 50;

/** `GET /api/conversations/:id/usage`: the summary, how the Runs began, and the newest Runs one by one. */
export interface ConversationUsageResponse {
  readonly conversation_id: string;
  readonly estimate: AgentUsageResponse["estimate"];
  readonly total: UsageSummaryDto;
  readonly starts: ConversationSessionStarts;
  /** Turns numbered across the Runs; `partial` when some Runs numbered none. */
  readonly turns: UsageValue;
  readonly runs: readonly ConversationRunDto[];
  readonly more_runs: boolean;
}

/** The parts of what went into a Run's sessions as its inputs, by where in Pier's input they stand. */
export const CONTEXT_INPUT_PARTS = ["memory", "release", "guide", "task", "doc", "messages", "other", "unsplit"] as const;
export type ContextInputPart = (typeof CONTEXT_INPUT_PARTS)[number];

/**
 * What a Run's transcript records, in characters: what it was given, what its tools returned, and what its agent
 * wrote. Characters of recorded text, never tokens: a runtime may send a text to its model many times or never.
 */
export interface RunContextPartsDto {
  /** `unsplit`: inputs from a daemon that did not split them. */
  readonly input: Readonly<Partial<Record<ContextInputPart, number>>>;
  /** Most first. */
  readonly tool_output: readonly { readonly tool: string; readonly calls: number; readonly chars: number }[];
  readonly text: number;
  readonly reasoning: number;
  /** Everything its sub-agents' lines hold, together. */
  readonly sub_agents: number;
  readonly compactions: number;
  /** The transcript was longer than what was read of it (`RUN_CONTEXT_LIMITS.bytesPerRun`): these are its first part. */
  readonly partial: boolean;
}

/**
 * How full a Run's context is, from its root agent's latest report that named the model's window (T-1174). Claude
 * reports it when a turn ends; Codex and Antigravity after each model call.
 */
export interface RunContextReading {
  /** Tokens the context holds: what the next model call sends again. Null after a compaction, until the next report. */
  readonly tokens: number | null;
  /** The model's context window. */
  readonly window: number;
  /** When the runtime reported it. */
  readonly at: string;
  /** Reported in the turn at work now (or the last, between turns); false when a newer turn has said nothing yet. */
  readonly this_turn: boolean;
}

/** Calls of one MCP tool in one Run's transcript, its sub-agents' included. */
export interface RunMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly calls: number;
  /** When the last of them ended. */
  readonly last_at: string;
}

/** What one Run's transcript records of MCP calls. */
export interface RunMcpReading {
  readonly run_id: string;
  /** The most recently called first. */
  readonly calls: readonly RunMcpCall[];
  /**
   * Tool calls written by a daemon older than T-603, which did not keep the MCP server: on a runtime that names
   * the server apart from the tool (Codex), these may be MCP calls nobody can tell now.
   */
  readonly unmarked: number;
  /** Only part of it was read, or it called more tools than `RUN_MCP_LIMITS.calls`. */
  readonly partial: boolean;
}

/**
 * Why a Run's parts are not given: its machine's daemon is not connected, is older than this (`RUN_CONTEXT_FEATURE`),
 * did not answer in time, or kept no transcript of it.
 */
export const RUN_CONTEXT_MISSING = ["runner_offline", "not_supported", "timeout", "no_transcript"] as const;
export type RunContextMissing = (typeof RUN_CONTEXT_MISSING)[number];

export type RunContextDto =
  | { readonly run_id: string; readonly parts: RunContextPartsDto; readonly missing?: undefined }
  | { readonly run_id: string; readonly parts?: undefined; readonly missing: RunContextMissing };

/**
 * `GET /api/conversations/:id/usage/context` (the owner and admin agents, as transcripts are): the parts of the
 * newest `RUN_CONTEXT_LIMITS.runs` Runs started for the conversation, read from their machines.
 */
export interface ConversationContextResponse {
  readonly conversation_id: string;
  /** All the Runs started for the conversation. */
  readonly runs_total: number;
  /** Newest first. */
  readonly runs: readonly RunContextDto[];
}

/** How many days `GET /api/conversations/:target/usage/peers` compares, the conversation and its peers alike. */
export const CONVERSATION_PEERS_DAYS = 30;
/** Fewer peers than this, and no median is compared against: too few to say what is usual. */
export const CONVERSATION_PEERS_MIN = 5;
/** The size classes peers are drawn from, by chat messages in the window: up to 10, up to 50, more. */
export const CONVERSATION_SIZES = ["small", "medium", "large"] as const;
export type ConversationSize = (typeof CONVERSATION_SIZES)[number];

/** What one conversation's Runs did in the window. */
export interface ConversationPeerMetrics {
  /** Chat messages written in the window. */
  readonly messages: number;
  readonly runs: number;
  /** Input (cache included) and output, as each Run reported them. */
  readonly tokens: number;
  /** Runs whose session began anew (`fresh` or `fresh_cold`). */
  readonly fresh_starts: number;
}

/**
 * Each agent's new sessions here in the window, by what came before each: no earlier Run of that agent here
 * (`first`); the last turn of its previous Run here ending less than an hour before (`within_hour`: what going on
 * in one session could have saved); an hour or more before, or a start Pier made anew because the old session had
 * gone cold (`later`); or a previous Run that failed, or whose last turn is not known (`unknown`).
 */
export interface ConversationFreshByAgent {
  readonly agent_handle: string;
  readonly fresh_starts: number;
  readonly first: number;
  readonly within_hour: number;
  readonly later: number;
  readonly unknown: number;
}

/**
 * `GET /api/conversations/:target/usage/peers`: the conversation against conversations of its kind and size over the
 * last `CONVERSATION_PEERS_DAYS` days, itself left out, among those the caller sees and that had a Run in the window.
 */
export interface ConversationPeersResponse {
  readonly conversation_id: string;
  /** `dm`, `thread` or `task`; null for a kind that is not compared (a channel). */
  readonly kind: "dm" | "thread" | "task" | null;
  readonly size: ConversationSize;
  readonly since: string;
  readonly current: ConversationPeerMetrics;
  readonly fresh_by_agent: readonly ConversationFreshByAgent[];
  /** How many peers the medians are of. */
  readonly peers: number;
  /** Null with fewer than `CONVERSATION_PEERS_MIN` peers. */
  readonly medians: ConversationPeerMetrics | null;
}

/** How many days of an agent's Runs `GET /api/agents/:handle/mcp` reads, and how many of the newest of them at most. */
export const AGENT_MCP_WINDOW = { days: 30, runs: 1_000 } as const;

/** One MCP tool an agent called. */
export interface AgentMcpToolDto {
  readonly tool: string;
  readonly calls: number;
  readonly last_at: string;
}

/** One MCP server an agent called tools of, as its runtime named the server. */
export interface AgentMcpServerDto {
  readonly server: string;
  readonly calls: number;
  readonly last_at: string;
  /** Where the last call was made: the conversation the Run was started for. Null when the caller does not see it. */
  readonly last_conversation: ConversationDto | null;
  /** The most recently called first. */
  readonly tools: readonly AgentMcpToolDto[];
}

/**
 * Why some of the Runs read may hold MCP calls that are not listed.
 * - `unreported_runtime`: the runtime does not say which calls are MCP tools, or which runtime it was is not known.
 * - `unmarked`: Codex Runs whose transcripts were written before Pier kept the MCP server of a call.
 * - `partial`: only part of the transcript was read, or the Run called more tools than are listed for one Run.
 * - `runner_offline`, `not_supported`, `timeout`: the machine's daemon is not connected, is older than T-603, or did
 *   not answer in time; its Runs were not read.
 * - `no_transcript`: the machine kept no transcript of them.
 * - `older_runs`: Runs in the window beyond the newest `AGENT_MCP_WINDOW.runs`, not read.
 */
export const AGENT_MCP_GAPS = ["unreported_runtime", "unmarked", "partial", "runner_offline", "not_supported", "timeout", "no_transcript", "older_runs"] as const;
export type AgentMcpGap = (typeof AGENT_MCP_GAPS)[number];

export interface AgentMcpGapDto {
  readonly reason: AgentMcpGap;
  readonly runs: number;
  /** The runtime, for `unreported_runtime` and `unmarked`; null there when it is not known. */
  readonly runtime: string | null;
  /** The machine, for a Run that was not read because of it. */
  readonly runner: string | null;
}

/**
 * `GET /api/agents/:handle/mcp` (the owner and admin agents, as transcripts are): the MCP tools an agent's Runs of
 * the last `days` called, read from the transcripts on the machines they ran on. Only names, counts and times come
 * back, never what a call was given or returned.
 */
export interface AgentMcpResponse {
  readonly days: number;
  /** The agent's Runs in the window. */
  readonly runs_total: number;
  /** Those whose transcripts were read, whole or in part. */
  readonly runs_read: number;
  /** The most recently called first. */
  readonly servers: readonly AgentMcpServerDto[];
  /** Empty when every Run in the window was read whole on a runtime that names its MCP calls. */
  readonly gaps: readonly AgentMcpGapDto[];
}
