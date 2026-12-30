/**
 * Pure priority ordering, section partitioning, and concise copy derivation for `#/runs` (T-167).
 *
 * Keep setup, failure and limit notices in sight even with many active Runs (T-167).
 * Offline machines follow active work so a backlog cannot obscure what is running (T-1382).
 * Normal slot waits come next, then folded idle and background processes.
 */

import {
  formatWakeWait,
  isRunAtWork,
  type BackgroundProcessesResponse,
  type ConversationDto,
  type CredentialLimitDto,
  type HeldBy,
  type QueuedWakeDto,
  type RunDto,
  type RunsResponse,
  type TaskDto,
  type WakeWaitReason,
} from "@pier/shared/protocol";

import { lasted, limitNote, runtimeName } from "../agents/agentDetails.ts";
import { accountName } from "../agents/claudeAccounts.ts";
import { livePanelHeading } from "../panels/livePanels.ts";
import { busyTargetForWake, describeRunActivity, awaitsUsageCheck, QUIET_MINUTES, STALE_MINUTES, WAKE_WAIT_LABEL, wakeWaitLabel } from "./activity.ts";

export type BackgroundProcessItem = BackgroundProcessesResponse["processes"][number];

/** A newer server may report an unfamiliar reason. Only known slot waits belong in the normal queue. */
export function isHardBlockedWakeReason(reason: WakeWaitReason): boolean {
  return reason !== "no_slot" && reason !== "no_task_slot" && reason !== "busy";
}

export interface RunsLimitView {
  readonly key: string;
  readonly limit: CredentialLimitDto;
  /** What it is of: the runtime, and its account where that is not plain. */
  readonly name: string;
  /** Single-line summary distinguishing runtime-reported reset times from Pier's retry estimate. */
  readonly headline: string;
  readonly fullNote: string;
  readonly rawReason: string | null;
}

export interface WakeSlotHolder {
  readonly agentHandle: string;
  readonly conversation: ConversationDto | null;
  readonly target: string | null;
}

export interface RunsQueuedItemView {
  readonly key: string;
  readonly wake: QueuedWakeDto;
  readonly hardBlocked: boolean;
  readonly chipLabel: string;
  readonly chipTone: "amber" | "neutral";
  readonly taskTitle: string | null;
  readonly waitingFor: string;
  readonly reasonText: string;
  readonly holders: readonly WakeSlotHolder[];
  readonly busyTarget: string | null;
}

export interface OfflineMachine {
  readonly key: string;
  readonly name: string | null;
  readonly items: readonly RunsQueuedItemView[];
}

/** Keep the oldest wait first, both across machines and within each machine. Names need not be unique. */
function groupOfflineWakes(wakes: readonly RunsQueuedItemView[]): OfflineMachine[] {
  const machines = new Map<string, RunsQueuedItemView[]>();
  for (const item of wakes) {
    const { runner_id, runner_name } = item.wake;
    // An unidentified machine gets a row of its own, even when several of them have the same label.
    const key = runner_id && runner_name?.trim() ? runner_id : `wake/${item.key}`;
    const items = machines.get(key);
    if (items === undefined) machines.set(key, [item]);
    else items.push(item);
  }
  return Array.from(machines, ([key, items]) => ({ key, name: items[0]!.wake.runner_name, items }));
}

export interface RunsItemActivityView {
  readonly summary: string | null;
  readonly age: string | null;
  readonly stale: boolean;
  /** Milliseconds spent quiet in the current turn (or spent in `starting`), used for attention ordering. */
  readonly quietDurationMs: number;
}

export interface RunsLiveItemView {
  readonly run: RunDto;
  readonly statusLabel: "starting" | "working" | "idle";
  readonly statusTone: "active" | "neutral";
  readonly taskTitle: string | null;
  readonly activity: RunsItemActivityView | null;
  readonly canManage: boolean;
  /** With the Claude account it is on, where the server names one. */
  readonly runtimeLabel: string | null;
  readonly shortId: string;
}

export interface RunRowPanelState {
  readonly transcript: boolean;
  readonly ask: boolean;
  readonly details: boolean;
}

export const CLOSED_RUN_PANELS: RunRowPanelState = {
  transcript: false,
  ask: false,
  details: false,
};

export function hasOpenRunPanel(panels: RunRowPanelState | undefined): boolean {
  return panels !== undefined && (panels.transcript || panels.ask || panels.details);
}

/**
 * Updates per-Run open panel state (`transcript`, `ask`, `details`) keyed by `run.id` so open
 * drawers survive `At work <-> Idle` transitions on the same live Run, while pruning ended Runs.
 */
export function updateRunPanelState(
  current: Readonly<Record<string, RunRowPanelState>>,
  runId: string,
  panel: keyof RunRowPanelState,
  open: boolean,
  liveRunIds?: ReadonlySet<string>,
): Readonly<Record<string, RunRowPanelState>> {
  const next: Record<string, RunRowPanelState> = {};
  for (const [id, state] of Object.entries(current)) {
    if (id === runId) continue;
    if (liveRunIds !== undefined && !liveRunIds.has(id)) continue;
    if (hasOpenRunPanel(state)) next[id] = state;
  }
  if (liveRunIds === undefined || liveRunIds.has(runId)) {
    const updated: RunRowPanelState = {
      ...(current[runId] ?? CLOSED_RUN_PANELS),
      [panel]: open,
    };
    if (hasOpenRunPanel(updated)) {
      next[runId] = updated;
    }
  }
  return next;
}

export interface RunsPageModel {
  /** `null` while `/api/runs` is still loading or failed, avoiding a fake `0 at work` count. */
  readonly headerAtWorkLabel: string | null;
  readonly limits: readonly RunsLimitView[];
  readonly blockedWakes: readonly RunsQueuedItemView[];
  readonly offlineMachines: readonly OfflineMachine[];
  readonly offlineCount: number;
  readonly atWork: readonly RunsLiveItemView[];
  readonly slotWakes: readonly RunsQueuedItemView[];
  readonly idle: readonly RunsLiveItemView[];
  readonly showEmptyState: boolean;
}

const isActiveLimit = (limit: Pick<CredentialLimitDto, "until">, nowMs: number): boolean => {
  const untilMs = Date.parse(limit.until);
  return !Number.isFinite(untilMs) || untilMs > nowMs;
};

/**
 * Formats a compact first-line summary for an account limit banner, explicitly distinguishing
 * a runtime-reported reset clock from Pier's own retry estimate.
 */
export function summarizeLimitHeadline(limit: CredentialLimitDto, formatAt: (iso: string) => string): string {
  const name = runtimeName(limit.runtime);
  const where = `${name} on ${limit.runner_name}${limit.account === undefined ? "" : ` (${limit.account})`}`;
  const when = formatAt(limit.until);
  const recovery = limit.reset_reported ? `resets at ${when}` : `Pier tries again after ${when}`;
  if (limit.failure === "rate_limited") {
    return `${where} · Rate limited · ${recovery}`;
  }
  const kind = limit.limit_type === null ? "Usage limit" : `Usage limit (${limit.limit_type})`;
  return `${where} · ${kind} · ${recovery}`;
}

function findMatchingLimit(
  wake: Pick<QueuedWakeDto, "runner_id" | "runner_name" | "runtime" | "account">,
  limits: readonly CredentialLimitDto[],
): CredentialLimitDto | undefined {
  if (wake.runtime === null) return undefined;
  return limits.find(
    (limit) =>
      limit.runtime === wake.runtime &&
      limit.account === wake.account &&
      (wake.runner_id !== null
        ? limit.runner_id === wake.runner_id
        : wake.runner_name !== null && limit.runner_name === wake.runner_name),
  );
}

function describeQueuedWakeReason(
  wake: QueuedWakeDto,
  heldBy: readonly HeldBy[],
  activeLimits: readonly CredentialLimitDto[],
  formatAt: (iso: string) => string,
): string {
  if (wake.reason === "usage_limit") {
    const account = wake.account === undefined ? "its account" : `its Claude account "${wake.account}"`;
    const matched = findMatchingLimit(wake, activeLimits);
    // Told of another time, it waits for more than that limit.
    if (matched !== undefined && (wake.until === null || Date.parse(wake.until) === Date.parse(matched.until))) {
      const when = formatAt(matched.until);
      const recovery = matched.reset_reported ? `resets at ${when}` : `Pier tries again after ${when}`;
      if (matched.failure === "rate_limited") {
        return `${account} is rate limited; ${recovery}`;
      }
      const suffix = matched.limit_type === null ? "" : ` (${matched.limit_type})`;
      return `${account} waits for a usage limit${suffix}; ${recovery}`;
    }
  }
  return formatWakeWait(wake, heldBy, formatAt);
}

export function resolveWakeHolders(wake: Pick<QueuedWakeDto, "held_by">, runs: readonly RunDto[]): WakeSlotHolder[] {
  return wake.held_by.flatMap((id) => {
    const found = runs.find((candidate) => candidate.id === id);
    return found === undefined
      ? []
      : [
          {
            agentHandle: found.agent_handle,
            conversation: found.conversation,
            target: found.conversation?.target ?? null,
          },
        ];
  });
}

/**
 * Formats the non-`busy` slot-contention phrase (`no_slot` / `no_task_slot`), matching
 * `formatWakeWait` word-for-word so callers can either render plain text or link each holder's target.
 */
export function slotWaitLead(wake: Pick<QueuedWakeDto, "reason" | "runner_name">): string {
  const machine = wake.runner_name ?? "its computer";
  return wake.reason === "no_task_slot"
    ? `no slot for Tasks is free on ${machine}`
    : `no slot is free on ${machine}`;
}

/**
 * Derives live activity and slow-starting age for a Run at work (`starting` or `running`).
 * Idle Runs and Runs in conversations hidden from the viewer return `null`.
 */
export function describeAtWorkRunActivity(run: RunDto, nowMs: number): RunsItemActivityView | null {
  if (run.status === "idle" || run.conversation === null) return null;

  const base = describeRunActivity(run, nowMs);
  if (base !== null && base.age !== null) {
    const parsedLast = run.last_activity_at == null ? Number.NaN : Date.parse(run.last_activity_at);
    const quietDurationMs = Number.isFinite(parsedLast) ? Math.max(0, nowMs - parsedLast) : 0;
    return {
      summary: base.summary,
      age: base.age,
      stale: base.stale,
      quietDurationMs,
    };
  }

  if (run.status === "starting") {
    const parsedStart = Date.parse(run.started_at);
    const startingDurationMs = Number.isFinite(parsedStart) ? Math.max(0, nowMs - parsedStart) : 0;
    const startingMinutes = Math.floor(startingDurationMs / 60_000);
    if (startingMinutes >= QUIET_MINUTES) {
      return {
        summary: base?.summary ?? null,
        age: `starting for ${startingMinutes} min`,
        stale: startingMinutes >= STALE_MINUTES,
        quietDurationMs: startingDurationMs,
      };
    }
  }

  if (base !== null) {
    return {
      summary: base.summary,
      age: null,
      stale: false,
      quietDurationMs: 0,
    };
  }

  return null;
}

function buildTaskTitleLookup(
  tasks: readonly Pick<TaskDto, "ref" | "title" | "workroom_conversation_id">[],
): (conversation: ConversationDto | null) => string | null {
  if (tasks.length === 0) return () => null;
  const byConversationId = new Map<string, string>();
  const byRef = new Map<string, string>();
  for (const task of tasks) {
    const clean = task.title.trim();
    if (clean === "") continue;
    byConversationId.set(task.workroom_conversation_id, clean);
    byRef.set(task.ref.toUpperCase(), clean);
  }
  return (conversation) => {
    if (conversation === null) return null;
    const byId = byConversationId.get(conversation.id);
    if (byId !== undefined) return byId;
    if (conversation.kind === "task") {
      return byRef.get(conversation.target.toUpperCase()) ?? null;
    }
    return null;
  };
}

function parseMsOrZero(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toLiveItemView(
  run: RunDto,
  nowMs: number,
  taskTitleFor: (conversation: ConversationDto | null) => string | null,
): RunsLiveItemView {
  const statusLabel = run.status === "running" ? "working" : run.status;
  const statusTone = run.status === "running" || run.status === "starting" ? "active" : "neutral";
  const sideQuestion = (run as { readonly side_question?: RunDto["side_question"] | undefined }).side_question;
  const canManage = sideQuestion === undefined || sideQuestion.available || sideQuestion.allowed;

  return {
    run,
    statusLabel,
    statusTone,
    taskTitle: taskTitleFor(run.conversation),
    activity: describeAtWorkRunActivity(run, nowMs),
    canManage,
    runtimeLabel: run.runtime === null ? null : `${runtimeName(run.runtime)}${run.account === undefined ? "" : ` (${run.account})`}`,
    shortId: run.id.slice(0, 8),
  };
}

/**
 * Builds the complete prioritized `#/runs` view model from `GET /api/runs`,
 * `GET /api/background`, and cached open Tasks.
 */
export function buildRunsPageModel({
  runsResponse,
  processes = [],
  openTasks = [],
  nowMs = Date.now(),
  formatAt,
}: {
  readonly runsResponse: RunsResponse | undefined;
  readonly processes?: readonly BackgroundProcessItem[] | undefined;
  readonly openTasks?: readonly Pick<TaskDto, "ref" | "title" | "workroom_conversation_id">[] | undefined;
  readonly nowMs?: number | undefined;
  readonly formatAt: (iso: string) => string;
}): RunsPageModel {
  if (runsResponse === undefined) {
    return {
      headerAtWorkLabel: null,
      limits: [],
      blockedWakes: [],
      offlineMachines: [],
      offlineCount: 0,
      atWork: [],
      slotWakes: [],
      idle: [],
      showEmptyState: false,
    };
  }

  const nowDate = new Date(nowMs);
  const rawRuns = runsResponse.runs;
  const activeLimits = (runsResponse.limits ?? []).filter((limit) => isActiveLimit(limit, nowMs));
  const rawQueued = runsResponse.queued ?? [];
  const taskTitleFor = buildTaskTitleLookup(openTasks);

  const limits: RunsLimitView[] = activeLimits.map((limit) => {
    const trimmedReason = limit.reason.trim();
    // The computer's own sign-in is named only beside another account of the computer.
    const beside = activeLimits.some((other) => other.runner_id === limit.runner_id && other.runtime === limit.runtime && other.account !== limit.account);
    const named = beside ? { ...limit, account: accountName(limit.account) } : limit;
    return {
      key: `${limit.runner_id}/${limit.runtime}/${limit.account ?? ""}`,
      limit,
      name: `${runtimeName(limit.runtime)}${named.account === undefined ? "" : ` (${named.account})`}`,
      headline: summarizeLimitHeadline(named, formatAt),
      fullNote: limitNote(named, formatAt),
      rawReason: trimmedReason === "" ? null : trimmedReason,
    };
  });

  const atWork = rawRuns
    .filter((run) => isRunAtWork(run.status))
    .map((run) => toLiveItemView(run, nowMs, taskTitleFor))
    .toSorted((a, b) => {
      const aStale = a.activity?.stale === true;
      const bStale = b.activity?.stale === true;
      if (aStale !== bStale) return aStale ? -1 : 1;
      if (aStale && bStale) {
        const quietDiff = (b.activity?.quietDurationMs ?? 0) - (a.activity?.quietDurationMs ?? 0);
        if (quietDiff !== 0) return quietDiff;
      }
      const startDiff = parseMsOrZero(a.run.started_at) - parseMsOrZero(b.run.started_at);
      return startDiff !== 0 ? startDiff : a.run.id.localeCompare(b.run.id);
    });

  const idle = rawRuns
    .filter((run) => !isRunAtWork(run.status))
    .map((run) => toLiveItemView(run, nowMs, taskTitleFor))
    .toSorted((a, b) => {
      const startDiff = parseMsOrZero(a.run.started_at) - parseMsOrZero(b.run.started_at);
      return startDiff !== 0 ? startDiff : a.run.id.localeCompare(b.run.id);
    });

  const sortedQueued = rawQueued.toSorted((a, b) => {
    const diff = parseMsOrZero(a.since) - parseMsOrZero(b.since);
    return diff !== 0 ? diff : a.agent_handle.localeCompare(b.agent_handle);
  });

  const blockedWakes: RunsQueuedItemView[] = [];
  const offlineWakes: RunsQueuedItemView[] = [];
  const slotWakes: RunsQueuedItemView[] = [];

  sortedQueued.forEach((wake, index) => {
    const hardBlocked = isHardBlockedWakeReason(wake.reason) && !awaitsUsageCheck(wake);
    const holders = resolveWakeHolders(wake, rawRuns);
    const heldBy: HeldBy[] = holders.map((holder) => ({
      agent_handle: holder.agentHandle,
      target: holder.target,
    }));
    const item: RunsQueuedItemView = {
      key: `${wake.agent_handle}/${wake.reason}/${wake.conversation?.id ?? `${wake.since}-${index}`}`,
      wake,
      hardBlocked,
      chipLabel: Object.hasOwn(WAKE_WAIT_LABEL, wake.reason) ? wakeWaitLabel(wake) : "Unknown reason",
      chipTone: hardBlocked ? "amber" : "neutral",
      taskTitle: taskTitleFor(wake.conversation),
      waitingFor: lasted(wake.since, null, nowDate),
      reasonText: describeQueuedWakeReason(wake, heldBy, activeLimits, formatAt) ?? "The agent is still waiting for a Run.",
      holders,
      busyTarget: busyTargetForWake(wake, rawRuns),
    };
    if (wake.reason === "runner_offline") {
      offlineWakes.push(item);
    } else if (hardBlocked) {
      blockedWakes.push(item);
    } else {
      slotWakes.push(item);
    }
  });

  const panelRuns = runsResponse.panels ?? [];
  const showEmptyState =
    limits.length === 0 &&
    blockedWakes.length === 0 &&
    offlineWakes.length === 0 &&
    atWork.length === 0 &&
    slotWakes.length === 0 &&
    idle.length === 0 &&
    processes.length === 0 &&
    panelRuns.length === 0;

  return {
    // Count models separately from agents.
    headerAtWorkLabel: `${atWork.length} at work${panelRuns.length > 0 ? ` · ${panelRuns.length} in ${livePanelHeading(panelRuns).toLowerCase()}` : ""}`,
    limits,
    blockedWakes,
    offlineMachines: groupOfflineWakes(offlineWakes),
    offlineCount: offlineWakes.length,
    atWork,
    slotWakes,
    idle,
    showEmptyState,
  };
}

/** Maps vertical list navigation keys (`j` / `k` / `ArrowDown` / `ArrowUp`) to a row step delta. */
export function runStepForKey(key: string): 1 | -1 | undefined {
  if (key === "ArrowDown" || key === "j" || key === "J") return 1;
  if (key === "ArrowUp" || key === "k" || key === "K") return -1;
  return undefined;
}

/** Ordered `run.id` list of currently visible `RunRow` items on `#/runs` (`At work`, plus `Idle` when expanded). */
export function visibleNavigableRunIds(
  model: Pick<RunsPageModel, "atWork" | "idle">,
  idleOpen: boolean,
): readonly string[] {
  const ids = model.atWork.map((item) => item.run.id);
  if (idleOpen) {
    for (const item of model.idle) {
      ids.push(item.run.id);
    }
  }
  return ids;
}

/**
 * Returns the next `run.id` to focus when stepping `delta` (`1` down, `-1` up)
 * through `runIds`, clamping at the first and last visible Run rows.
 */
export function stepRunRowId(
  runIds: readonly string[],
  currentRunId: string | undefined,
  delta: 1 | -1,
): string | undefined {
  if (runIds.length === 0) return undefined;
  if (currentRunId === undefined) {
    return delta === 1 ? runIds[0] : runIds[runIds.length - 1];
  }
  const index = runIds.indexOf(currentRunId);
  if (index === -1) {
    return delta === 1 ? runIds[0] : runIds[runIds.length - 1];
  }
  const nextIndex = Math.max(0, Math.min(runIds.length - 1, index + delta));
  return runIds[nextIndex];
}
