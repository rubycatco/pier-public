/**
 * Pure slot occupancy, queue grouping, and per-agent current-work snapshots for
 * Computers and Agent details (T-76).
 *
 * Slots belong to a `(computer, runtime)` pair: at most `1 + task_slots` Runs may
 * be at work (`starting` or `running`) at once per runtime on a computer, of which
 * at most `task_slots` are for Tasks (`orchestrator.ts`). An `idle` Run's process
 * is alive between turns and holds no slot.
 */

import {
  AGENT_RUNTIMES,
  isRunAtWork,
  MAX_TASK_SLOTS,
  type ActiveRunStatus,
  type CredentialLimitDto,
  type HeldBy,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
} from "@pier/shared/protocol";

import { lasted, runtimeName } from "../agents/agentDetails.ts";
import { accountName, CLAUDE, hasOtherAccounts } from "../agents/claudeAccounts.ts";
import { busyTargetForWake, describeRunActivity, heldByForWake, wakeWaitLabel, type ShownRunActivity } from "./activity.ts";

export type TaskSlotsParseResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string };

/** Validates an owner's input for `task_slots` (`0..MAX_TASK_SLOTS`, whole integer). */
export function parseTaskSlotsDraft(raw: string): TaskSlotsParseResult {
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/.test(trimmed)) {
    return { ok: false, error: `Enter a whole number from 0 to ${MAX_TASK_SLOTS}.` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TASK_SLOTS) {
    return { ok: false, error: `Enter a whole number from 0 to ${MAX_TASK_SLOTS}.` };
  }
  return { ok: true, value: parsed };
}

/** Explains how one `task_slots` number applies to every runtime on the computer. */
export function describeTaskSlotsCap(taskSlots: number): string {
  const total = 1 + taskSlots;
  if (taskSlots === 0) {
    return "Up to 1 turn at once per runtime, reserved outside Tasks (0 for Tasks). Turns in flight finish.";
  }
  if (taskSlots === 1) {
    return "Up to 2 turns at once per runtime: 1 for Tasks, plus 1 reserved outside Tasks. Turns in flight finish.";
  }
  return `Up to ${total} turns at once per runtime: ${taskSlots} for Tasks, plus 1 reserved outside Tasks. Turns in flight finish.`;
}

export interface SlotRunEntry {
  readonly run: RunDto;
  readonly status: ActiveRunStatus;
  readonly forTask: boolean;
  readonly activity: ShownRunActivity | null;
  readonly elapsed: string;
}

export interface SlotQueuedEntry {
  readonly wake: QueuedWakeDto;
  readonly label: string;
  readonly waitingFor: string;
  readonly heldBy: readonly HeldBy[];
  readonly busyTarget: string | null;
}

export interface RuntimeSlotCounts {
  readonly atWorkTotal: number;
  readonly totalLimit: number;
  readonly atWorkTasks: number;
  readonly taskLimit: number;
  readonly overTotalLimit: boolean;
  readonly overTaskLimit: boolean;
  readonly totalFull: boolean;
  readonly taskFull: boolean;
  /**
   * What is at work, each count against its own limit: `"Tasks 1 / 4 · 1 conversation"`, `"Tasks 0 / 4"`, or
   * `"Tasks 4 / 2 · 4 / 3 in all"` when a lowered cap leaves more at work than it allows.
   */
  readonly summary: string;
}

/** An account that waits for a limit. `account` is what to call it, where the computer has several for the runtime. */
export interface AccountLimit {
  readonly limit: CredentialLimitDto;
  readonly account?: string | undefined;
}

export interface ComputerRuntimeSlotGroup {
  /** Runtime key (`"claude"`, `"codex"`, `"antigravity"`, etc.), or `null` when an agent has no runtime set. */
  readonly runtime: string | null;
  readonly label: string;
  readonly counts: RuntimeSlotCounts | null;
  /** The accounts of the runtime here that wait for a limit, the computer's own sign-in first. */
  readonly limits: readonly AccountLimit[];
  /** Runs holding a slot (`starting` or `running`), oldest `started_at` first. */
  readonly atWork: readonly SlotRunEntry[];
  /** Conversations waiting for a Run on this `(runner_id, runtime)`, oldest `since` first. */
  readonly queued: readonly SlotQueuedEntry[];
  /** Alive Runs between turns (`idle`, holding no slot), oldest `started_at` first. */
  readonly idle: readonly SlotRunEntry[];
}

const KNOWN_RUNTIME_ORDER: ReadonlyMap<string, number> = new Map(
  AGENT_RUNTIMES.map((runtime, index) => [runtime, index]),
);

function sortRuntimes(runtimes: Iterable<string>): string[] {
  return [...new Set(runtimes)].toSorted((a, b) => {
    const rankA = KNOWN_RUNTIME_ORDER.get(a);
    const rankB = KNOWN_RUNTIME_ORDER.get(b);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return a.localeCompare(b);
  });
}

function byIsoAsc<T>(items: readonly T[], readIso: (item: T) => string): T[] {
  return items.toSorted((a, b) => {
    const diff = Date.parse(readIso(a)) - Date.parse(readIso(b));
    return Number.isNaN(diff) ? 0 : diff;
  });
}

function toSlotRunEntry(run: RunDto, nowMs: number, nowDate: Date): SlotRunEntry {
  return {
    run,
    status: run.status,
    forTask: run.for_task,
    activity: describeRunActivity(run, nowMs),
    elapsed: lasted(run.started_at, null, nowDate),
  };
}

function toSlotQueuedEntry(wake: QueuedWakeDto, allRuns: readonly RunDto[], nowDate: Date): SlotQueuedEntry {
  return {
    wake,
    label: wakeWaitLabel(wake),
    waitingFor: lasted(wake.since, null, nowDate),
    heldBy: heldByForWake(wake, allRuns),
    busyTarget: busyTargetForWake(wake, allRuns),
  };
}

function computeSlotCounts(atWork: readonly SlotRunEntry[], taskSlots: number): RuntimeSlotCounts {
  const taskLimit = Math.max(0, taskSlots);
  const totalLimit = 1 + taskLimit;
  const atWorkTotal = atWork.length;
  const atWorkTasks = atWork.filter((entry) => entry.forTask).length;
  return {
    atWorkTotal,
    totalLimit,
    atWorkTasks,
    taskLimit,
    overTotalLimit: atWorkTotal > totalLimit,
    overTaskLimit: atWorkTasks > taskLimit,
    totalFull: atWorkTotal >= totalLimit,
    taskFull: atWorkTasks >= taskLimit,
    summary: slotSummary(atWorkTotal, totalLimit, atWorkTasks, taskLimit),
  };
}

/**
 * Task turns count against `task_slots`; conversations may take the one reserved slot and any Task slot left free,
 * so they have no limit of their own to show. The total is named only when it binds: full, or over a lowered cap.
 */
function slotSummary(atWorkTotal: number, totalLimit: number, atWorkTasks: number, taskLimit: number): string {
  const others = atWorkTotal - atWorkTasks;
  const parts = [`Tasks ${atWorkTasks} / ${taskLimit}`];
  if (others > 0) parts.push(`${others} ${others === 1 ? "conversation" : "conversations"}`);
  if (atWorkTotal > totalLimit) parts.push(`${atWorkTotal} / ${totalLimit} in all`);
  else if (atWorkTotal === totalLimit) parts.push("full");
  return parts.join(" · ");
}

/**
 * Groups live Runs, queued wakes, and credential limits for one computer by stable
 * `runner.id` and `runtime`, showing real occupancy even when `task_slots` was
 * lowered below turns still in flight.
 */
export function buildComputerRuntimeSlots({
  runner,
  agents = [],
  runs,
  queued = [],
  limits = [],
  nowMs = Date.now(),
}: {
  readonly runner: Pick<RunnerDto, "id" | "name" | "task_slots" | "runtimes" | "claude_accounts">;
  readonly agents?: readonly Pick<ManagedAgentDto, "handle" | "runtime" | "runner_name">[] | undefined;
  readonly runs: readonly RunDto[];
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  readonly limits?: readonly CredentialLimitDto[] | undefined;
  readonly nowMs?: number | undefined;
}): ComputerRuntimeSlotGroup[] {
  const nowDate = new Date(nowMs);
  const runnerRuns = runs.filter((run) => run.runner_id === runner.id);
  const runnerQueued = queued.filter((wake) => wake.runner_id === runner.id);
  const runnerLimits = limits.filter((limit) => {
    if (limit.runner_id !== runner.id) return false;
    const untilMs = Date.parse(limit.until);
    return !Number.isFinite(untilMs) || untilMs > nowMs;
  });

  const discovered = new Set<string>();
  for (const agent of agents) {
    if (agent.runner_name === runner.name && agent.runtime !== null) discovered.add(agent.runtime);
  }
  for (const run of runnerRuns) {
    if (run.runtime !== null) discovered.add(run.runtime);
  }
  for (const wake of runnerQueued) {
    if (wake.runtime !== null) discovered.add(wake.runtime);
  }
  for (const limit of runnerLimits) {
    discovered.add(limit.runtime);
  }
  if (discovered.size === 0 && runner.runtimes !== null) {
    for (const [runtime, catalog] of Object.entries(runner.runtimes)) {
      if (catalog.status === "ok") discovered.add(runtime);
    }
  }

  const orderedRuntimes: (string | null)[] = sortRuntimes(discovered);
  const hasNullRuntime =
    runnerRuns.some((run) => run.runtime === null) || runnerQueued.some((wake) => wake.runtime === null);
  if (hasNullRuntime) orderedRuntimes.push(null);

  return orderedRuntimes.map((runtime): ComputerRuntimeSlotGroup => {
    const groupRuns = runnerRuns.filter((run) => run.runtime === runtime);
    const atWork = byIsoAsc(
      groupRuns.filter((run) => isRunAtWork(run.status)),
      (run) => run.started_at,
    ).map((run) => toSlotRunEntry(run, nowMs, nowDate));
    const idle = byIsoAsc(
      groupRuns.filter((run) => !isRunAtWork(run.status)),
      (run) => run.started_at,
    ).map((run) => toSlotRunEntry(run, nowMs, nowDate));
    const groupQueued = byIsoAsc(
      runnerQueued.filter((wake) => wake.runtime === runtime),
      (wake) => wake.since,
    ).map((wake) => toSlotQueuedEntry(wake, runs, nowDate));
    const several = runtime === CLAUDE && hasOtherAccounts(runner);
    const groupLimits = runnerLimits
      .filter((limit) => limit.runtime === runtime)
      .toSorted((a, b) => Number(a.account !== undefined) - Number(b.account !== undefined))
      .map((limit): AccountLimit => ({ limit, ...(several || limit.account !== undefined ? { account: accountName(limit.account) } : {}) }));

    return {
      runtime,
      label: runtime === null ? "No runtime set" : runtimeName(runtime),
      counts: runtime === null ? null : computeSlotCounts(atWork, runner.task_slots),
      limits: groupLimits,
      atWork,
      queued: groupQueued,
      idle,
    };
  });
}

export interface AgentSharedPoolSummary {
  readonly runnerName: string;
  readonly runtime: string;
  readonly runtimeLabel: string;
  readonly atWorkTotal: number;
  readonly atWorkTasks: number;
  /** Present when `runners` is loaded (for workspace owners); `null` for non-owners. */
  readonly totalLimit: number | null;
  readonly taskLimit: number | null;
  readonly overLimit: boolean;
  readonly summary: string;
}

export interface AgentWorkSnapshot {
  /** Concise status count for the section header, e.g. `"2 at work · 1 waiting"` or `"Idle"`. */
  readonly headline: string;
  /** Shared `(computer, runtime)` slot pool this agent draws from, when `runner_name` and `runtime` are set. */
  readonly pool: AgentSharedPoolSummary | null;
  /** Runs holding a slot (`starting` or `running`), oldest `started_at` first. */
  readonly atWork: readonly SlotRunEntry[];
  /** Conversations waiting to wake this agent, oldest `since` first. */
  readonly queued: readonly SlotQueuedEntry[];
  /** Alive Runs between turns (`idle`, holding no slot), oldest `started_at` first. */
  readonly idle: readonly SlotRunEntry[];
}

function buildHeadline(atWorkCount: number, queuedCount: number, idleCount: number): string {
  if (atWorkCount === 0 && queuedCount === 0 && idleCount === 0) return "Idle";
  if (atWorkCount === 0 && queuedCount === 0) {
    return `${idleCount} idle · 0 slots used`;
  }
  const parts: string[] = [];
  if (atWorkCount > 0) parts.push(`${atWorkCount} at work`);
  if (queuedCount > 0) parts.push(`${queuedCount} waiting`);
  if (idleCount > 0) parts.push(`${idleCount} idle`);
  return parts.join(" · ");
}

/**
 * Summarizes everything an agent is doing right now from `GET /api/runs` (and
 * optionally `GET /api/runners` when the viewer is an owner).
 */
export function buildAgentWorkSnapshot({
  agent,
  runs,
  queued = [],
  runners,
  nowMs = Date.now(),
}: {
  readonly agent: {
    readonly handle: string;
    readonly runtime: string | null;
    readonly runner_name: string | null;
  };
  readonly runs: readonly RunDto[];
  readonly queued?: readonly QueuedWakeDto[] | undefined;
  readonly runners?: readonly Pick<RunnerDto, "id" | "name" | "task_slots">[] | undefined;
  readonly nowMs?: number | undefined;
}): AgentWorkSnapshot {
  const nowDate = new Date(nowMs);
  const mine = runs.filter((run) => run.agent_handle === agent.handle);
  const atWork = byIsoAsc(
    mine.filter((run) => isRunAtWork(run.status)),
    (run) => run.started_at,
  ).map((run) => toSlotRunEntry(run, nowMs, nowDate));
  const idle = byIsoAsc(
    mine.filter((run) => !isRunAtWork(run.status)),
    (run) => run.started_at,
  ).map((run) => toSlotRunEntry(run, nowMs, nowDate));
  const myQueued = byIsoAsc(
    queued.filter((wake) => wake.agent_handle === agent.handle),
    (wake) => wake.since,
  ).map((wake) => toSlotQueuedEntry(wake, runs, nowDate));

  let pool: AgentSharedPoolSummary | null = null;
  if (agent.runtime !== null && agent.runner_name !== null) {
    const matchedRunner = runners?.find((candidate) => candidate.name === agent.runner_name);
    const inferredRunnerId =
      matchedRunner?.id ??
      runs.find((run) => run.runner_name === agent.runner_name)?.runner_id ??
      queued.find((wake) => wake.runner_name === agent.runner_name)?.runner_id ??
      null;
    const poolAtWork = runs.filter(
      (run) =>
        isRunAtWork(run.status) &&
        run.runtime === agent.runtime &&
        (inferredRunnerId !== null ? run.runner_id === inferredRunnerId : run.runner_name === agent.runner_name),
    );
    const atWorkTotal = poolAtWork.length;
    const atWorkTasks = poolAtWork.filter((run) => run.for_task).length;
    const taskLimit = matchedRunner === undefined ? null : Math.max(0, matchedRunner.task_slots);
    const totalLimit = taskLimit === null ? null : 1 + taskLimit;
    const overLimit =
      (totalLimit !== null && atWorkTotal > totalLimit) || (taskLimit !== null && atWorkTasks > taskLimit);
    const summary =
      totalLimit !== null && taskLimit !== null
        ? `${atWorkTotal} / ${totalLimit} at work (${atWorkTasks} / ${taskLimit} Task)`
        : `${atWorkTotal} at work (${atWorkTasks} Task)`;
    pool = {
      runnerName: agent.runner_name,
      runtime: agent.runtime,
      runtimeLabel: runtimeName(agent.runtime),
      atWorkTotal,
      atWorkTasks,
      totalLimit,
      taskLimit,
      overLimit,
      summary,
    };
  }

  return {
    headline: buildHeadline(atWork.length, myQueued.length, idle.length),
    pool,
    atWork,
    queued: myQueued,
    idle,
  };
}
