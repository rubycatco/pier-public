/**
 * How the page describes what a live Run is doing right now, and how long it
 * has gone without a runtime event.
 *
 * Under one minute: `just now`. From one minute on: `no activity for N min`,
 * turning `stale` (amber) at three minutes. Idle Runs and Runs in conversations
 * the viewer cannot see show nothing.
 */

import type {
  ActiveRunStatus,
  HeldBy,
  QueuedWakeDto,
  RunDto,
  TaskActiveRunDto,
  TaskDto,
  TaskQueuedWakeDto,
  WakeWaitReason,
} from "@pier/shared/protocol";

export const QUIET_MINUTES = 1;
export const STALE_MINUTES = 3;

export interface ShownRunActivity {
  /** What the root agent is doing (such as `Running pnpm test`), when reported. */
  readonly summary: string | null;
  /** `just now` under 1 min, `no activity for N min` from 1 min on; null when unreported. */
  readonly age: string | null;
  /** True once no runtime event has arrived for 3 minutes or more: shown in amber. */
  readonly stale: boolean;
}

export function describeRunActivity(
  run: {
    readonly status: ActiveRunStatus;
    readonly conversation?: RunDto["conversation"];
    readonly activity?: string | null | undefined;
    readonly last_activity_at?: string | null | undefined;
  },
  nowMs: number = Date.now(),
): ShownRunActivity | null {
  if (run.status === "idle") return null;
  if ("conversation" in run && run.conversation === null) return null;
  const summary = run.activity ?? null;
  const rawAt = run.last_activity_at ?? null;
  const parsedAt = rawAt === null ? Number.NaN : Date.parse(rawAt);
  if (Number.isNaN(parsedAt)) {
    return summary === null ? null : { summary, age: null, stale: false };
  }
  const minutes = Math.floor(Math.max(0, nowMs - parsedAt) / 60_000);
  const age = minutes < QUIET_MINUTES ? "just now" : `no activity for ${minutes} min`;
  return { summary, age, stale: minutes >= STALE_MINUTES };
}

/** Picks the Run currently at work in a Task's workroom, preferring the assignee's own Run. */
export function activeRunForTask(
  task: Pick<TaskDto, "workroom_conversation_id" | "assignee">,
  runs: readonly RunDto[],
): RunDto | undefined {
  const inWorkroom = runs.filter(
    (run) => run.status !== "idle" && run.conversation !== null && run.conversation.id === task.workroom_conversation_id,
  );
  if (inWorkroom.length === 0) return undefined;
  return (task.assignee === null ? undefined : inWorkroom.find((run) => run.agent_handle === task.assignee)) ?? inWorkroom[0];
}

export interface ShownTaskActivity extends ShownRunActivity {
  readonly agentHandle: string;
  /** True when the working agent is someone other than the Task's assignee (such as an agent answering a question). */
  readonly byOtherAgent: boolean;
  readonly status: "starting" | "running";
  /** When the Run began, if known. */
  readonly startedAt: string | null;
}

/**
 * Describes what is running in a Task's workroom right now, from the live `/api/runs`
 * list when loaded or else from the Task's own `active_run` snapshot.
 */
export function describeTaskActivity(
  task: Pick<TaskDto, "workroom_conversation_id" | "assignee" | "active_run">,
  runs: readonly RunDto[] | undefined,
  nowMs: number = Date.now(),
): ShownTaskActivity | null {
  const candidate: Pick<TaskActiveRunDto, "agent_handle" | "status" | "activity" | "last_activity_at" | "started_at"> | undefined =
    runs !== undefined
      ? (() => {
          const found = activeRunForTask(task, runs);
          return found === undefined || found.status === "idle"
            ? undefined
            : {
                agent_handle: found.agent_handle,
                status: found.status,
                activity: found.activity ?? null,
                last_activity_at: found.last_activity_at ?? null,
                started_at: found.started_at,
              };
        })()
      : (task.active_run ?? undefined);
  if (candidate === undefined) return null;
  const shown = describeRunActivity(candidate, nowMs);
  return {
    agentHandle: candidate.agent_handle,
    byOtherAgent: candidate.agent_handle !== task.assignee,
    status: candidate.status,
    summary: shown?.summary ?? null,
    age: shown?.age ?? null,
    stale: shown?.stale ?? false,
    startedAt: candidate.started_at ?? null,
  };
}

/** A word or two for why something waits for a Run, on a chip; `formatWakeWait` says it in full. */
export const WAKE_WAIT_LABEL: Record<WakeWaitReason, string> = {
  no_runner: "No machine set",
  runner_offline: "Machine offline",
  runner_paused: "Machine paused",
  runtime_disabled: "Runtime off",
  backoff: "Retrying after a failure",
  usage_limit: "Usage limit",
  no_slot: "Waiting for a slot",
  no_task_slot: "Waiting for a slot",
  busy: "Busy",
};

/** Resolves the live Runs a queued wake waits on, keeping hidden conversations as `target: null`. */
export function heldByForWake(wake: Pick<QueuedWakeDto, "held_by">, runs: readonly RunDto[]): HeldBy[] {
  return wake.held_by.flatMap((id) => {
    const run = runs.find((candidate) => candidate.id === id);
    return run === undefined ? [] : [{ agent_handle: run.agent_handle, target: run.conversation?.target ?? null }];
  });
}

/**
 * Visible conversation target where the agent's one non-Task Run is at work when `reason === "busy"`,
 * or `null` when the Run has ended or works in a conversation the viewer cannot see.
 */
export function busyTargetForWake(wake: Pick<QueuedWakeDto, "reason" | "held_by">, runs: readonly RunDto[]): string | null {
  if (wake.reason !== "busy") return null;
  const runId = wake.held_by[0];
  if (runId === undefined) return null;
  return runs.find((candidate) => candidate.id === runId)?.conversation?.target ?? null;
}

export interface ShownTaskQueuedWake extends TaskQueuedWakeDto {
  readonly runner_name: string | null;
  readonly heldBy: readonly HeldBy[];
  /** Visible conversation where the agent's non-Task Run is at work for `busy`; null for snapshots, vanished Runs, or hidden conversations. */
  readonly busyTarget: string | null;
}

/**
 * What waits longest in a Task's workroom for a Run, from the live `/api/runs` list when loaded or else from the
 * Task's own `queued_wake` snapshot. Nothing while a Run is at work there.
 */
export function queuedWakeForTask(
  task: Pick<TaskDto, "workroom_conversation_id" | "queued_wake">,
  runs: readonly RunDto[] | undefined,
  queued: readonly QueuedWakeDto[] | undefined,
): ShownTaskQueuedWake | undefined {
  if (queued === undefined) {
    const snapshot = task.queued_wake ?? undefined;
    return snapshot === undefined ? undefined : { ...snapshot, runner_name: null, heldBy: [], busyTarget: null };
  }
  const live = queued.find((wake) => wake.conversation?.id === task.workroom_conversation_id);
  if (live === undefined) return undefined;
  const liveRuns = runs ?? [];
  return {
    agent_handle: live.agent_handle,
    reason: live.reason,
    since: live.since,
    until: live.until,
    runner_name: live.runner_name,
    heldBy: heldByForWake(live, liveRuns),
    busyTarget: busyTargetForWake(live, liveRuns),
  };
}
