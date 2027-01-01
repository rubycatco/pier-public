/**
 * How the page describes what a live Run is doing right now, and how long it
 * has gone without a runtime event.
 *
 * Under one minute: `just now`. From one minute on: `no activity for N min`,
 * turning `stale` (amber) at three minutes. Idle Runs and Runs in conversations
 * the viewer cannot see show nothing.
 */

import {
  withoutTldrLabel,
  type ActiveRunStatus,
  type HeldBy,
  type QueuedWakeDto,
  type RunDto,
  type RunLastSaid,
  type RunsResponse,
  type TaskActiveRunDto,
  type TaskDto,
  type TaskQueuedWakeDto,
  type WakeWaitReason,
} from "@pier/shared/protocol";

import { agentsAsked } from "../tasks/asks.ts";
import { elapsed } from "../tasks/liveLabels.ts";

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

/**
 * Picks the Run currently at work in a Task's workroom: that of an agent the Task asks while it waits on its answer
 * (T-1525: with the asker at work there too, the answerer was named beside what the asker did), or else the assignee's.
 */
export function activeRunForTask(
  task: Pick<TaskDto, "workroom_conversation_id" | "assignee"> & Partial<Pick<TaskDto, "status" | "waiting_for" | "waiting_for_kind" | "asks">>,
  runs: readonly RunDto[],
): RunDto | undefined {
  const inWorkroom = runs.filter(
    (run) => run.status !== "idle" && run.conversation !== null && run.conversation.id === task.workroom_conversation_id,
  );
  if (inWorkroom.length === 0) return undefined;
  const { status, asks, waiting_for = null, waiting_for_kind } = task;
  // Only of a Task that asks agents alone: what it asks a person comes first in its own `waiting_*`.
  const asked = status === "waiting" && waiting_for_kind === "agent" ? agentsAsked({ status, asks, waiting_for, waiting_for_kind }) : [];
  return inWorkroom.find((run) => asked.includes(run.agent_handle)) ?? inWorkroom.find((run) => run.agent_handle === task.assignee) ?? inWorkroom[0];
}

export interface ShownTaskActivity extends ShownRunActivity {
  readonly agentHandle: string;
  /** True when the working agent is someone other than the Task's assignee (such as an agent answering a question). */
  readonly byOtherAgent: boolean;
  readonly status: "starting" | "running";
  /** When the Run began, if known. */
  readonly startedAt: string | null;
  /** What that agent last said in the workroom, once the live Runs tell. */
  readonly said: RunLastSaid | null;
}

/**
 * Describes what is running in a Task's workroom right now, from the live `/api/runs`
 * list when loaded or else from the Task's own `active_run` snapshot.
 */
export function describeTaskActivity(
  task: Parameters<typeof activeRunForTask>[0] & Pick<TaskDto, "active_run">,
  runs: readonly RunDto[] | undefined,
  nowMs: number = Date.now(),
): ShownTaskActivity | null {
  const candidate: Pick<TaskActiveRunDto, "agent_handle" | "status" | "activity" | "last_activity_at" | "started_at"> & Pick<RunDto, "last_said"> | undefined =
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
                last_said: found.last_said,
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
    said: candidate.last_said ?? null,
  };
}

/** What a runtime reports of any work, whatever it is on. */
const SAYS_NOTHING: ReadonlySet<string> = new Set(["Running command", "Using a tool", "Thinking…", "Writing reply…", "Waiting…"]);

/**
 * How far the agent at work is, in a few words: what it last said in the Task and how long ago, the time first, so that
 * it is not taken for how long the agent has been at work (T-1525), and a narrow line cuts only the words. Before it
 * says anything, what its tool works on, when the runtime tells (`Editing src/app.ts`); null when it does not.
 */
export function doingNow({ said, summary }: Pick<ShownTaskActivity, "said" | "summary">, nowMs: number): string | null {
  if (said === null) return summary === null || SAYS_NOTHING.has(summary) ? null : summary;
  const { age, quote } = lastUpdate(said, nowMs);
  return `${age} ${quote}`;
}

const WEB_ADDRESS = "https?://[!-'*-~]*[\\w/]";
/** One in brackets of its own, also where the text was cut short inside it. */
const BRACKETED_ADDRESS = new RegExp(`\\s*[（(]\\s*${WEB_ADDRESS}\\s*(?:[）)]|…?$)`, "gu");
const PULL_REQUEST_ADDRESS = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?:[/#?][!-'*-~]*[\w/])?/gu;
const ADDRESS_HOST = new RegExp("https?://([\\w.-]*\\w)(?:[:/?#][!-'*-~]*[\\w/])?", "gu");

/**
 * The same words where a line has room for only the first few of them (T-1774): no time, no quotation marks, and a web
 * address left out where it stands in brackets, or else told by its pull request or host.
 */
export function doingBriefly(run: Pick<ShownTaskActivity, "said" | "summary">, nowMs: number): string | null {
  if (run.said === null) return doingNow(run, nowMs);
  return withoutTldrLabel(run.said.text).replace(BRACKETED_ADDRESS, "").replace(PULL_REQUEST_ADDRESS, "PR #$1").replace(ADDRESS_HOST, "$1").trim() || null;
}

export function shortAge(at: string, now: number) {
  const age = elapsed(at, now);
  return age === undefined || age === "<1m" ? "just now" : `${age} ago`;
}

export function lastUpdate(said: RunLastSaid, now: number) {
  return { age: shortAge(said.at, now), quote: `“${withoutTldrLabel(said.text)}”` };
}

/** A word or two for why something waits for a Run, on a chip; `formatWakeWait` says it in full. */
export const WAKE_WAIT_LABEL: Record<WakeWaitReason, string> = {
  no_runner: "No computer set",
  runner_offline: "Computer offline",
  runner_paused: "Computer paused",
  runtime_disabled: "Runtime off",
  backoff: "Retrying after a failure",
  usage_limit: "Usage limit",
  account_unavailable: "Account unavailable",
  computer_unfit: "Cannot start there",
  no_slot: "Waiting for a slot",
  no_task_slot: "Waiting for a slot",
  busy: "Busy",
};

/** What tells a wait from another, of the live list or of a Task's own snapshot. */
export type WaitsFor = Pick<QueuedWakeDto, "reason"> & Partial<Pick<QueuedWakeDto, "until" | "account_obstacle">>;

/**
 * What an account of the agent's own has left is still to be read before a turn begins on it (T-2322): nothing is wrong.
 * Whether it is being read now is not known: while a Run of the agent is at work on the account before, it is not. With a
 * time it could not be read, and is asked again then.
 */
export const awaitsUsageCheck = ({ reason, account_obstacle: obstacle, until }: WaitsFor): boolean =>
  reason === "account_unavailable" && obstacle === "usage_unread" && until == null;

export const wakeWaitLabel = (wake: WaitsFor): string => (awaitsUsageCheck(wake) ? "Usage check pending" : WAKE_WAIT_LABEL[wake.reason]);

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

/** What waits for a Run, with where the Runs it waits for are at work, as far as the viewer may see. */
export interface ShownQueuedWake extends QueuedWakeDto {
  readonly heldBy: readonly HeldBy[];
  readonly busyTarget: string | null;
}

/**
 * Why `agent` has no Run yet for what waits for it in one conversation, from the live `/api/runs` list. Undefined
 * when the list does not say, or gives a reason only a newer server knows.
 */
export function queuedWakeIn(
  conversationId: string,
  agent: string,
  live: Pick<RunsResponse, "runs" | "queued"> | undefined,
): ShownQueuedWake | undefined {
  const wake = live?.queued?.find((each) => each.agent_handle === agent && each.conversation?.id === conversationId);
  if (live === undefined || wake === undefined || !Object.hasOwn(WAKE_WAIT_LABEL, wake.reason)) return undefined;
  return { ...wake, heldBy: heldByForWake(wake, live.runs), busyTarget: busyTargetForWake(wake, live.runs) };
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
    account: live.account,
    account_obstacle: live.account_obstacle,
    computer: live.computer,
    computer_obstacle: live.computer_obstacle,
    runner_name: live.runner_name,
    heldBy: heldByForWake(live, liveRuns),
    busyTarget: busyTargetForWake(live, liveRuns),
  };
}
