/**
 * Pure presentation, live status derivation, section summaries, and filter
 * helpers for `#/manage` (Token usage link, Computers, Agents, and Channels).
 */

import {
  AGENT_RUNTIMES,
  isRunAtWork,
  TASK_REF_PATTERN,
  type ActorDto,
  type AgentRole,
  type ConversationDto,
  type CredentialLimitDto,
  type DrainBusyKind,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
  type WakeWaitReason,
  type WorkspaceUsageResponse,
} from "@pier/shared/protocol";

import { runtimeName } from "../agents/agentDetails.ts";
import { UNKNOWN_USAGE } from "../agents/agentUsage.ts";
import { formatChannelAttentionCounts, type ChannelWithAttention } from "../channels/channelDetails.ts";
import { WAKE_WAIT_LABEL } from "../runs/activity.ts";
import type { ComputerRuntimeSlotGroup } from "../runs/slots.ts";
import { formatCompactTokens, metricValue } from "../usage/workspaceUsage.ts";

type ManageTone = "emerald" | "amber" | "neutral";

/** Strips punctuation and whitespace from an 8-character runner pairing code. */
export const normalizePairCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** A runner's name from what the computer calls itself: `Marlows-MacBook-Air.local` -> `marlows-macbook-air`. */
export function suggestedName(machine: string): string {
  return machine
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
}

/** First 7 characters of a daemon build commit SHA, or `null` when absent. */
export function shortBuildSha(sha: string | null | undefined): string | null {
  const trimmed = sha?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed.slice(0, 7);
}

interface ComputerStatusView {
  readonly label: "Online" | "Paused" | "Needs upgrade" | "Draining" | "Offline" | "Never connected";
  readonly tone: ManageTone;
  readonly dotTone: "emerald" | "amber" | "muted";
  readonly detail: string;
  readonly shortSha: string | null;
}

/** Summarizes a computer's connectivity, protocol compatibility, and pause state. */
export function describeComputerStatus(
  runner: Pick<RunnerDto, "online" | "connected_at" | "speaks" | "pause" | "accepts_work" | "build_sha">,
  formatWhen: (iso: string) => string,
): ComputerStatusView {
  const shortSha = shortBuildSha(runner.build_sha);
  if (!runner.online) {
    if (runner.connected_at === null) {
      return {
        label: "Never connected",
        tone: "neutral",
        dotTone: "muted",
        detail: "Waiting for its daemon to connect",
        shortSha,
      };
    }
    return {
      label: "Offline",
      tone: "neutral",
      dotTone: "muted",
      detail: `Last connected ${formatWhen(runner.connected_at)}`,
      shortSha,
    };
  }
  if (runner.speaks === false) {
    return {
      label: "Needs upgrade",
      tone: "amber",
      dotTone: "amber",
      detail: "Daemon protocol is incompatible — given no work",
      shortSha,
    };
  }
  if (runner.pause !== null) {
    const byWho = runner.pause.by === "upgrade" ? "Paused by upgrade" : "Paused";
    return {
      label: "Paused",
      tone: "amber",
      dotTone: "amber",
      detail: `${byWho} since ${formatWhen(runner.pause.since)}`,
      shortSha,
    };
  }
  if (runner.accepts_work) {
    return {
      label: "Online",
      tone: "emerald",
      dotTone: "emerald",
      detail: "Connected and accepting work",
      shortSha,
    };
  }
  return {
    label: "Draining",
    tone: "amber",
    dotTone: "amber",
    detail: "Connected, not taking new work",
    shortSha,
  };
}

const isFutureLimit = (limit: Pick<CredentialLimitDto, "until">, nowMs: number): boolean => {
  const untilMs = Date.parse(limit.until);
  return !Number.isFinite(untilMs) || untilMs > nowMs;
};

const isFutureIso = (iso: string | null | undefined, nowMs: number): iso is string => {
  if (iso === null || iso === undefined || iso === "") return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > nowMs;
};

/** Compact single-line 14-day summary for the `#/manage` link into `#/manage/usage`. */
export function formatManageUsageSummary(usage: WorkspaceUsageResponse | undefined): string {
  if (usage === undefined) return "Last 14 days";
  const total = metricValue(usage.total.tokens, "all");
  if (usage.total.runs === 0 && !total.value) return "No Runs in 14 days";
  const compact = total.value === null ? UNKNOWN_USAGE : formatCompactTokens(total.value);
  return `${compact} in 14 days${total.status === "partial" ? " (partial)" : ""}`;
}

interface ComputersSectionSummary {
  readonly alertNotes: readonly string[];
  readonly activityNotes: readonly string[];
  /** `2 waiting`: the one activity note each computer's card does not already show in its own count. */
  readonly waitingNote: string | null;
}

/** Concise header pulse for `Manage -> Computers`, separating problems from normal activity. */
export function buildComputersSectionSummary({
  runners,
  runs = [],
  queued = [],
}: {
  readonly runners: readonly RunnerDto[] | undefined;
  readonly runs?: readonly RunDto[] | undefined;
  readonly queued?: readonly QueuedWakeDto[] | undefined;
}): ComputersSectionSummary {
  if (runners === undefined || runners.length === 0) {
    return { alertNotes: [], activityNotes: [], waitingNote: null };
  }
  const paused = runners.filter((runner) => runner.pause !== null).length;
  const needsUpgrade = runners.filter((runner) => runner.online && runner.speaks === false).length;
  const draining = runners.filter(
    (runner) => runner.online && runner.speaks !== false && runner.pause === null && !runner.accepts_work,
  ).length;
  const offline = runners.filter((runner) => !runner.online).length;
  const atWorkCount = runs.filter((run) => isRunAtWork(run.status)).length;
  const queuedCount = queued.length;

  const alertNotes: string[] = [];
  if (paused > 0) alertNotes.push(`${paused} paused`);
  if (needsUpgrade > 0) alertNotes.push(`${needsUpgrade} needs upgrade`);
  if (draining > 0) alertNotes.push(`${draining} draining`);
  if (offline > 0) alertNotes.push(`${offline} offline`);

  const activityNotes: string[] = [];
  if (atWorkCount > 0) activityNotes.push(`${atWorkCount} at work`);
  if (queuedCount > 0) activityNotes.push(`${queuedCount} waiting`);

  return { alertNotes, activityNotes, waitingNote: queuedCount > 0 ? `${queuedCount} waiting` : null };
}

interface ComputerLimitAlert {
  readonly runtime: string | null;
  readonly runtimeLabel: string;
  readonly limit: CredentialLimitDto;
}

interface ComputerSlotSummary {
  readonly atWorkCount: number;
  readonly queuedCount: number;
  readonly overCap: boolean;
  readonly limits: readonly ComputerLimitAlert[];
}

/** Bubbles active work, waiting wakes, over-cap flags, and runtime limits up to a collapsed computer card. */
export function summarizeComputerSlotGroups(
  slotGroups: readonly ComputerRuntimeSlotGroup[] | undefined,
): ComputerSlotSummary {
  if (slotGroups === undefined || slotGroups.length === 0) {
    return { atWorkCount: 0, queuedCount: 0, overCap: false, limits: [] };
  }
  let atWorkCount = 0;
  let queuedCount = 0;
  let overCap = false;
  const limits: ComputerLimitAlert[] = [];

  for (const group of slotGroups) {
    atWorkCount += group.atWork.length;
    queuedCount += group.queued.length;
    if (group.counts !== null && (group.counts.overTaskLimit || group.counts.overTotalLimit)) {
      overCap = true;
    }
    if (group.limit !== null) {
      limits.push({ runtime: group.runtime, runtimeLabel: group.label, limit: group.limit });
    }
  }

  return { atWorkCount, queuedCount, overCap, limits };
}

interface AgentsSectionSummary {
  readonly activeCount: number;
  readonly workingCount: number;
  readonly waitingCount: number;
  readonly attentionCount: number;
  readonly limitedCount: number;
  readonly activeLabel: string | null;
  readonly attentionLabel: string | null;
}

/** Concise clickable header counts for `Manage -> Agents` that map directly to the existing status filters. */
export function buildAgentsSectionSummary(views: readonly ManagedAgentView[]): AgentsSectionSummary {
  let activeCount = 0;
  let workingCount = 0;
  let waitingCount = 0;
  let attentionCount = 0;
  let limitedCount = 0;

  for (const view of views) {
    if (view.isActive) activeCount += 1;
    if (view.working !== null) workingCount += 1;
    if (view.queued.length > 0) waitingCount += 1;
    if (view.needsAttention) {
      attentionCount += 1;
      const isLimited = view.usageLimit !== null || view.queued.some((wake) => wake.reason === "usage_limit");
      if (isLimited) limitedCount += 1;
    }
  }

  const activeLabel =
    activeCount === 0
      ? null
      : waitingCount === 0
        ? `${activeCount} working`
        : workingCount === 0
          ? `${activeCount} waiting`
          : `${activeCount} active`;

  const attentionLabel =
    attentionCount === 0
      ? null
      : limitedCount === attentionCount
        ? `${limitedCount} limited`
        : attentionCount === 1
          ? "1 needs attention"
          : `${attentionCount} need attention`;

  return {
    activeCount,
    workingCount,
    waitingCount,
    attentionCount,
    limitedCount,
    activeLabel,
    attentionLabel,
  };
}

interface ChannelsSectionSummary {
  readonly openCount: number;
  readonly archivedCount: number;
  readonly detailNotes: readonly string[];
}

/** Concise header counts for the collapsed `Manage -> Channels` bar. */
export function buildChannelsSectionSummary(counts: ChannelFilterCounts): ChannelsSectionSummary {
  const detailNotes: string[] = [];
  if (counts.totalPrivate > 0) detailNotes.push(`${counts.totalPrivate} private`);
  if (counts.totalGuided > 0) detailNotes.push(`${counts.totalGuided} with guide`);
  return {
    openCount: counts.totalOpen,
    archivedCount: counts.totalArchived,
    detailNotes,
  };
}

// --- Agents ---

export const ALL_COMPUTERS_FILTER = "all";
export const NO_COMPUTER_FILTER = "none";
export const ALL_RUNTIMES_FILTER = "all";
export const NO_RUNTIME_FILTER = "none";

/**
 * Encodes a concrete computer as a collision-free filter option value, by its id: renamed, it is the same computer, so
 * a filter on it holds whichever of the computers and the agents lists the page has fetched again first (T-162).
 */
export const computerFilterValue = (runnerId: string): string => `computer:${runnerId}`;

/** Encodes a concrete runtime id as a collision-free filter option value. */
export const runtimeFilterValue = (runtime: string): string => `runtime:${runtime}`;

export type AgentActivityFilter = "all" | "active" | "attention" | "admin";

export interface AgentListFilter {
  readonly query: string;
  readonly computer: string;
  readonly runtime: string;
  readonly activity: AgentActivityFilter;
}

export const DEFAULT_AGENT_LIST_FILTER: AgentListFilter = {
  query: "",
  computer: ALL_COMPUTERS_FILTER,
  runtime: ALL_RUNTIMES_FILTER,
  activity: "all",
};

interface ManagedAgentWorkingSummary {
  readonly count: number;
  readonly label: string;
  readonly conversation: ConversationDto | null;
}

export interface ManagedAgentQueuedSummary {
  readonly reason: WakeWaitReason;
  readonly label: string;
  readonly forTask: boolean;
  readonly conversation: ConversationDto | null;
  readonly until: string | null;
}

export interface ManagedAgentView {
  readonly agent: ManagedAgentDto;
  readonly role: AgentRole;
  readonly displayName: string;
  readonly hasDistinctDisplayName: boolean;
  readonly description: string | null;
  readonly avatarSeed: string | null;
  readonly runtimeLabel: string;
  readonly runner: RunnerDto | undefined;
  readonly runnerStateNote: "offline" | "paused" | "needs upgrade" | "draining" | null;
  readonly working: ManagedAgentWorkingSummary | null;
  readonly queued: readonly ManagedAgentQueuedSummary[];
  readonly idleCount: number;
  readonly usageLimit: CredentialLimitDto | null;
  readonly backoffUntil: string | null;
  readonly configIssue: string | null;
  readonly isActive: boolean;
  readonly needsAttention: boolean;
}

function summarizeAgentWorking(activeRuns: readonly RunDto[]): ManagedAgentWorkingSummary | null {
  if (activeRuns.length === 0) return null;
  const firstVisible = activeRuns.find((run) => run.conversation !== null)?.conversation ?? null;
  if (activeRuns.length === 1) {
    if (firstVisible !== null) {
      const isTask = firstVisible.kind === "task" || TASK_REF_PATTERN.test(firstVisible.target);
      return {
        count: 1,
        label: isTask ? `Working on ${firstVisible.target}` : `Working in ${firstVisible.target}`,
        conversation: firstVisible,
      };
    }
    return { count: 1, label: "Working", conversation: null };
  }
  return {
    count: activeRuns.length,
    label: `${activeRuns.length} working`,
    conversation: firstVisible,
  };
}

/**
 * Enriches `ManagedAgentDto` rows with `ActorDto` profile fields (`display_name`,
 * `description`, `avatar_seed`), assigned computer liveness, and live Run / queue /
 * account-limit status.
 */
export function buildManagedAgentViews({
  agents,
  actors = [],
  runners = [],
  runs = [],
  queued = [],
  limits = [],
  nowMs = Date.now(),
}: {
  readonly agents: readonly ManagedAgentDto[];
  readonly actors?: readonly ActorDto[] | undefined;
  readonly runners?: readonly RunnerDto[] | undefined;
  readonly runs?: readonly RunDto[] | undefined;
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  readonly limits?: readonly CredentialLimitDto[] | undefined;
  readonly nowMs?: number | undefined;
}): readonly ManagedAgentView[] {
  const actorsByHandle = new Map(actors.map((actor) => [actor.handle, actor]));
  const runnersById = new Map(runners.map((runner) => [runner.id, runner]));
  const activeLimits = limits.filter((limit) => isFutureLimit(limit, nowMs));

  return agents.map((agent): ManagedAgentView => {
    const actor = actorsByHandle.get(agent.handle);
    // A second computer can take the old name before the agents query catches up with a rename.
    const runner = agent.runner_id == null ? runners.find((r) => r.name === agent.runner_name) : runnersById.get(agent.runner_id);
    const displayName = actor?.display_name ?? agent.handle;
    const rawDescription = actor?.description?.trim() ?? "";
    const description = rawDescription === "" ? null : rawDescription;
    const role: AgentRole = agent.role ?? "member";
    const runtimeLabel = agent.runtime === null ? "No runtime" : runtimeName(agent.runtime);

    const agentRuns = runs.filter((run) => run.agent_handle === agent.handle);
    const activeRuns = agentRuns
      .filter((run) => isRunAtWork(run.status))
      .toSorted((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
    const idleCount = agentRuns.length - activeRuns.length;
    const working = summarizeAgentWorking(activeRuns);

    const agentQueued = queued
      .filter((wake) => wake.agent_handle === agent.handle)
      .toSorted((a, b) => Date.parse(a.since) - Date.parse(b.since))
      .map(
        (wake): ManagedAgentQueuedSummary => ({
          reason: wake.reason,
          label: WAKE_WAIT_LABEL[wake.reason],
          forTask: wake.for_task,
          conversation: wake.conversation,
          until: wake.until,
        }),
      );

    let backoffUntil: string | null = null;
    for (const wake of agentQueued) {
      if (wake.reason === "backoff" && isFutureIso(wake.until, nowMs)) {
        if (backoffUntil === null || Date.parse(wake.until) > Date.parse(backoffUntil)) {
          backoffUntil = wake.until;
        }
      }
    }

    const usageLimit =
      agent.runtime === null || agent.runner_name === null
        ? null
        : (activeLimits.find(
            (limit) =>
              limit.runtime === agent.runtime &&
              (agent.runner_id != null ? limit.runner_id === agent.runner_id : limit.runner_name === agent.runner_name),
          ) ?? null);

    let runnerStateNote: ManagedAgentView["runnerStateNote"] = null;
    if (runner !== undefined) {
      if (!runner.online) runnerStateNote = "offline";
      else if (runner.speaks === false) runnerStateNote = "needs upgrade";
      else if (runner.pause !== null) runnerStateNote = "paused";
      else if (!runner.accepts_work) runnerStateNote = "draining";
    }

    let configIssue: string | null = null;
    if (agent.runtime === null) {
      configIssue = "No runtime set";
    } else if (agent.runner_name === null) {
      configIssue = "No computer set";
    } else if (runner !== undefined && runnerStateNote !== null) {
      configIssue = `${runner.name} ${runnerStateNote}`;
    }

    const isActive = working !== null || agentQueued.length > 0;
    const hasHardWakeBlock = agentQueued.some(
      (wake) =>
        wake.reason === "no_runner" ||
        wake.reason === "runner_offline" ||
        wake.reason === "runner_paused" ||
        wake.reason === "backoff" ||
        wake.reason === "usage_limit",
    );
    const needsAttention = configIssue !== null || usageLimit !== null || backoffUntil !== null || hasHardWakeBlock;

    return {
      agent,
      role,
      displayName,
      hasDistinctDisplayName: displayName.trim().toLowerCase() !== agent.handle.toLowerCase(),
      description,
      avatarSeed: actor?.avatar_seed ?? agent.avatar_seed ?? null,
      runtimeLabel,
      runner,
      runnerStateNote,
      working,
      queued: agentQueued,
      idleCount,
      usageLimit,
      backoffUntil,
      configIssue,
      isActive,
      needsAttention,
    };
  });
}

interface ManageFilterOption {
  readonly value: string;
  readonly label: string;
  /** Concrete runtime id when this option filters by one runtime; omitted for `All runtimes` and `No runtime`. */
  readonly runtime?: string | undefined;
}

interface AgentFilterCounts {
  readonly all: number;
  readonly active: number;
  readonly attention: number;
  readonly admin: number;
  readonly totalActive: number;
  readonly totalAttention: number;
  readonly totalAdmin: number;
}

interface FilteredManagedAgents {
  readonly items: readonly ManagedAgentView[];
  readonly counts: AgentFilterCounts;
  readonly computerOptions: readonly ManageFilterOption[];
  readonly runtimeOptions: readonly ManageFilterOption[];
  readonly hasActiveFilter: boolean;
}

const KNOWN_RUNTIME_RANK: ReadonlyMap<string, number> = new Map(
  AGENT_RUNTIMES.map((runtime, index) => [runtime, index]),
);

function matchesTokens(tokens: readonly string[], fields: readonly (string | null | undefined)[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = fields
    .filter((value): value is string => value !== null && value !== undefined && value !== "")
    .join("\n")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function matchesAgentSearch(view: ManagedAgentView, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const { agent } = view;
  return matchesTokens(tokens, [
    `@${agent.handle}`,
    view.displayName,
    view.description,
    agent.runtime,
    view.runtimeLabel,
    agent.model ?? "default model",
    agent.effort === null ? null : `${agent.effort} effort`,
    view.runner?.name ?? agent.runner_name ?? "no computer",
    view.role,
    ...agent.channels.map((name) => `#${name}`),
    view.working?.label,
    ...view.queued.map((wake) => wake.label),
    view.configIssue,
    view.usageLimit === null ? null : view.usageLimit.failure === "rate_limited" ? "rate limited" : "usage limit",
  ]);
}

/** Filters enriched agent rows by search query, computer, runtime, and live status category. */
export function filterManagedAgents(
  views: readonly ManagedAgentView[],
  filter: AgentListFilter,
  runners: readonly Pick<RunnerDto, "id" | "name">[] = [],
): FilteredManagedAgents {
  // By computer id, each with the name to show: the computers list's, else the one the agents list gave.
  const computerCounts = new Map<string, { name: string; count: number }>();
  let noComputerCount = 0;
  const runtimeCounts = new Map<string, number>();
  let noRuntimeCount = 0;

  let totalActive = 0;
  let totalAttention = 0;
  let totalAdmin = 0;

  for (const runner of runners) {
    computerCounts.set(runner.id, { name: runner.name, count: 0 });
  }
  for (const view of views) {
    const runnerId = view.runner?.id ?? view.agent.runner_id;
    const runnerName = view.agent.runner_name;
    if (runnerId === null) {
      noComputerCount += 1;
    } else {
      const counted = computerCounts.get(runnerId);
      computerCounts.set(runnerId, { name: counted?.name ?? runnerName ?? "?", count: (counted?.count ?? 0) + 1 });
    }
    if (view.agent.runtime === null) {
      noRuntimeCount += 1;
    } else {
      runtimeCounts.set(view.agent.runtime, (runtimeCounts.get(view.agent.runtime) ?? 0) + 1);
    }
    if (view.isActive) totalActive += 1;
    if (view.needsAttention) totalAttention += 1;
    if (view.role === "admin") totalAdmin += 1;
  }

  const computerOptions: ManageFilterOption[] = [{ value: ALL_COMPUTERS_FILTER, label: "All computers" }];
  for (const [id, { name, count }] of [...computerCounts.entries()].toSorted(([, a], [, b]) => a.name.localeCompare(b.name))) {
    computerOptions.push({ value: computerFilterValue(id), label: `${name} (${count})` });
  }
  if (noComputerCount > 0) {
    computerOptions.push({ value: NO_COMPUTER_FILTER, label: `No computer (${noComputerCount})` });
  }

  const orderedRuntimes = [...runtimeCounts.keys()].toSorted((a, b) => {
    const rankA = KNOWN_RUNTIME_RANK.get(a);
    const rankB = KNOWN_RUNTIME_RANK.get(b);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.localeCompare(b);
  });
  const runtimeOptions: ManageFilterOption[] = [{ value: ALL_RUNTIMES_FILTER, label: "All runtimes" }];
  for (const runtime of orderedRuntimes) {
    runtimeOptions.push({
      value: runtimeFilterValue(runtime),
      label: `${runtimeName(runtime)} (${runtimeCounts.get(runtime) ?? 0})`,
      runtime,
    });
  }
  if (noRuntimeCount > 0) {
    runtimeOptions.push({ value: NO_RUNTIME_FILTER, label: `No runtime (${noRuntimeCount})` });
  }

  const effectiveComputer = computerOptions.some((opt) => opt.value === filter.computer)
    ? filter.computer
    : ALL_COMPUTERS_FILTER;
  const effectiveRuntime = runtimeOptions.some((opt) => opt.value === filter.runtime)
    ? filter.runtime
    : ALL_RUNTIMES_FILTER;
  const tokens = filter.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== "");

  const scoped = views.filter((view) => {
    const runnerId = view.runner?.id ?? view.agent.runner_id;
    if (effectiveComputer === NO_COMPUTER_FILTER) {
      if (runnerId !== null) return false;
    } else if (
      effectiveComputer !== ALL_COMPUTERS_FILTER &&
      (runnerId === null || computerFilterValue(runnerId) !== effectiveComputer)
    ) {
      return false;
    }
    if (effectiveRuntime === NO_RUNTIME_FILTER) {
      if (view.agent.runtime !== null) return false;
    } else if (
      effectiveRuntime !== ALL_RUNTIMES_FILTER &&
      (view.agent.runtime === null || runtimeFilterValue(view.agent.runtime) !== effectiveRuntime)
    ) {
      return false;
    }
    return matchesAgentSearch(view, tokens);
  });

  let active = 0;
  let attention = 0;
  let admin = 0;
  for (const view of scoped) {
    if (view.isActive) active += 1;
    if (view.needsAttention) attention += 1;
    if (view.role === "admin") admin += 1;
  }

  const items = scoped.filter((view) => {
    if (filter.activity === "active") return view.isActive;
    if (filter.activity === "attention") return view.needsAttention;
    if (filter.activity === "admin") return view.role === "admin";
    return true;
  });

  const hasActiveFilter =
    tokens.length > 0 ||
    effectiveComputer !== ALL_COMPUTERS_FILTER ||
    effectiveRuntime !== ALL_RUNTIMES_FILTER ||
    filter.activity !== "all";

  return {
    items,
    counts: {
      all: scoped.length,
      active,
      attention,
      admin,
      totalActive,
      totalAttention,
      totalAdmin,
    },
    computerOptions,
    runtimeOptions,
    hasActiveFilter,
  };
}

// --- Channels ---

export type ChannelVisibilityFilter = "all" | "public" | "private" | "guided" | "archived";

export interface ChannelListFilter {
  readonly query: string;
  readonly visibility: ChannelVisibilityFilter;
}

export const DEFAULT_CHANNEL_LIST_FILTER: ChannelListFilter = {
  query: "",
  visibility: "all",
};

export interface ManagedChannelView {
  readonly channel: ChannelWithAttention;
  readonly name: string;
  readonly kind: "channel" | "private";
  readonly archivedAt: string | null;
  readonly attention: string | null;
  readonly formerNames: readonly string[];
}

interface ChannelFilterCounts {
  readonly all: number;
  readonly public: number;
  readonly private: number;
  readonly guided: number;
  readonly archived: number;
  readonly totalOpen: number;
  readonly totalPrivate: number;
  readonly totalGuided: number;
  readonly totalArchived: number;
}

interface FilteredManagedChannels {
  readonly items: readonly ManagedChannelView[];
  readonly counts: ChannelFilterCounts;
  readonly hasActiveFilter: boolean;
}

/** Normalizes and filters visible open and archived channels for `Manage -> Channels`. */
export function filterManagedChannels(
  channels: readonly ChannelWithAttention[],
  filter: ChannelListFilter,
): FilteredManagedChannels {
  const allRows: ManagedChannelView[] = [];
  let totalOpen = 0;
  let totalPrivate = 0;
  let totalGuided = 0;
  let totalArchived = 0;

  for (const channel of channels) {
    if (channel.name === null) continue;
    const kind = channel.kind === "private" ? "private" : "channel";
    const archivedAt = channel.archived_at ?? null;
    if (archivedAt !== null) {
      totalArchived += 1;
    } else {
      totalOpen += 1;
      if (kind === "private") totalPrivate += 1;
      if (channel.guide != null) totalGuided += 1;
    }
    allRows.push({
      channel,
      name: channel.name,
      kind,
      archivedAt,
      attention: archivedAt === null ? formatChannelAttentionCounts(channel) : null,
      formerNames: channel.former_names ?? [],
    });
  }

  const tokens = filter.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== "");

  const searched = allRows.filter((row) =>
    matchesTokens(tokens, [
      `#${row.name}`,
      ...row.formerNames.map((old) => `#${old}`),
      row.kind === "private" ? "private" : "public",
      row.archivedAt !== null ? "archived" : null,
      row.channel.guide?.doc,
      row.channel.guide?.title,
    ]),
  );

  let openCount = 0;
  let publicCount = 0;
  let privateCount = 0;
  let guidedCount = 0;
  let archivedCount = 0;
  for (const row of searched) {
    if (row.archivedAt !== null) {
      archivedCount += 1;
      continue;
    }
    openCount += 1;
    if (row.kind === "private") privateCount += 1;
    else publicCount += 1;
    if (row.channel.guide != null) guidedCount += 1;
  }

  const items = searched.filter((row) => {
    if (filter.visibility === "archived") return row.archivedAt !== null;
    if (row.archivedAt !== null) return false;
    if (filter.visibility === "public") return row.kind === "channel";
    if (filter.visibility === "private") return row.kind === "private";
    if (filter.visibility === "guided") return row.channel.guide != null;
    return true;
  });

  return {
    items,
    counts: {
      all: openCount,
      public: publicCount,
      private: privateCount,
      guided: guidedCount,
      archived: archivedCount,
      totalOpen,
      totalPrivate,
      totalGuided,
      totalArchived,
    },
    hasActiveFilter: tokens.length > 0 || filter.visibility !== "all",
  };
}

const DRAIN_KIND_WORDS: Record<DrainBusyKind, string> = {
  turn: "a turn",
  input: "input on its way",
  background: "tasks of its own",
  other: "finishing up",
};

/**
 * What a paused computer waits for before its daemon comes to rest, from its daemon's last `runner:drain` (T-737):
 * each Run that keeps it busy, named by agent and where it works. Null when the daemon has not said (not paused, or
 * too old to say); "Nothing: it is at rest" once nothing does.
 */
export function drainWaitingFor(runner: Pick<RunnerDto, "drain">, runs: readonly RunDto[] | undefined): string | null {
  const drain = runner.drain;
  if (drain === undefined) return null;
  if (drain.busy.length === 0) return drain.quiet ? "Waiting for nothing: its daemon is at rest." : "Waiting for its daemon to finish what it has in hand outside any Run.";
  const named = drain.busy.map(({ run_id, why }) => {
    const run = runs?.find((candidate) => candidate.id === run_id);
    const who = run === undefined ? `Run ${run_id.slice(0, 8)}` : `@${run.agent_handle} in ${run.conversation?.target ?? "a conversation you cannot see"}`;
    return `${who} (${DRAIN_KIND_WORDS[why]})`;
  });
  return `Waiting for ${named.join(", ")}.`;
}
