/**
 * What needs an agent but got no Run in the last pass, and why: a full machine,
 * a wait after a failure there, a machine that is away, and the like. Without this a
 * message that wakes nobody looks the same as one nobody noticed.
 *
 * Kept in memory only and replaced whole by every pass, so it is never older
 * than one pass and a restart loses nothing: the next pass says it again. The
 * orchestrator decides nothing from it, and it is never stored in the database.
 *
 * Read by the `queued` field of `GET /api/runs` (listLiveRuns.ts, which adds the Runs holding the slots for
 * `no_slot` and `no_task_slot`), "Waiting for a Run" in `pier runs`, the Runs page, and a Task's `queued_wake`
 * (tasks/taskView.ts: the amber label on Board cards and in the Task panel, the `now` line of `pier task show`).
 * When it changes, browsers are told to refresh runs, and which Tasks (T-2118).
 */

import type { ClaudeAccountObstacle, ComputerObstacle, QueuedWakeDto, RunnerPauseDto } from "@pier/shared/protocol";
import type { Delivery } from "./composeDelivery.ts";
import type { PendingDeliveries } from "./runLifecycle.ts";
import type { Wait } from "./wakeTraces.ts";
import type { Need } from "./wake.ts";

export type WaitCause =
  /** The agent has no runtime or no machine set. */
  | { readonly reason: "no_runner" }
  /** Its machine is not connected, or is draining. */
  | { readonly reason: "runner_offline"; readonly runnerId: string }
  /** Its machine is connected but paused (runnerPause.ts): by an owner, or by an upgrade of its daemon. */
  | { readonly reason: "runner_paused"; readonly runnerId: string; readonly by: RunnerPauseDto["by"] }
  /** Its last Run in the conversation failed; it is tried again at `until`. */
  | { readonly reason: "backoff"; readonly until: Date }
  /** The owner turned off this runtime on the machine. */
  | { readonly reason: "runtime_disabled"; readonly runnerId: string; readonly runtime: string }
  /** The account of its runtime on its machine waits for a limit; of several in its order (accountOrder.ts), the one that can be used first, at `until`. */
  | { readonly reason: "usage_limit"; readonly runnerId: string; readonly runtime: string; readonly account?: string | undefined; readonly until?: Date | undefined }
  /**
   * The Claude account chosen for it cannot be used on its machine (claudeAccounts.ts), by its name there; looked at again at
   * `until`, if that is known. No name when it is one of two that could not be confirmed (unconfirmedAccounts.ts).
   */
  | { readonly reason: "account_unavailable"; readonly runnerId: string; readonly runtime: string; readonly account?: string | undefined; readonly obstacle: ClaudeAccountObstacle; readonly until?: Date | undefined }
  /** Its Task has to start on a computer where it cannot (placement.ts), by its name; `runnerId` is absent when there is none of that name. */
  | { readonly reason: "computer_unfit"; readonly runnerId?: string; readonly computer: string; readonly obstacle: ComputerObstacle }
  /** As many Runs as the machine allows for the runtime are at work; for a Task, as many as allowed for Tasks. */
  | { readonly reason: "no_slot" | "no_task_slot"; readonly runnerId: string; readonly runtime: string }
  /** The agent's one Run outside its Tasks is at work in another conversation. */
  | { readonly reason: "busy"; readonly runId: string };

export interface WaitingWake {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
  /** When the oldest message that needs the agent there was sent. */
  readonly since: Date;
  readonly cause: WaitCause;
}

/** What people are shown of a wait cause, in the list of Runs and on a Task. */
export const causeShown = (cause: WaitCause): Pick<QueuedWakeDto, "reason" | "until" | "account" | "account_obstacle" | "computer" | "computer_obstacle"> => ({
  reason: cause.reason,
  until: "until" in cause ? (cause.until?.toISOString() ?? null) : null,
  ...("account" in cause && cause.account !== undefined ? { account: cause.account } : {}),
  ...(cause.reason === "account_unavailable" ? { account_obstacle: cause.obstacle } : {}),
  ...(cause.reason === "computer_unfit" ? { computer: cause.computer, computer_obstacle: cause.obstacle } : {}),
});

/** What a wait cause says besides its reason, for the record: `runner_id`, `runtime`, `until`, `run_id`, `account`, `computer`, `obstacle`. */
export function detailOf(cause: WaitCause): Record<string, unknown> {
  const { reason: _reason, ...rest } = cause;
  return Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined).map(([key, value]) => [key.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`), value instanceof Date ? value.toISOString() : value]),
  );
}

/** What waits, one entry per conversation, each since its own oldest message. */
export function waitingFor(wanted: readonly Need[], cause: WaitCause): WaitingWake[] {
  const byConversation = Map.groupBy(wanted, (need) => need.conversationId);
  return [...byConversation.values()].flatMap(([need]) =>
    need === undefined ? [] : [{ agentId: need.agentId, conversationId: need.conversationId, taskId: need.taskId, since: need.since, cause }],
  );
}

interface DeliveredRun {
  readonly targetConversationId: string;
  readonly pending: PendingDeliveries;
}

/**
 * The messages a need answers: those that need the agent in its conversation and that its Run there was not given
 * yet (each conversation numbers its own messages, so only the Run's delivery there counts), and for a turn to be
 * done again, what the failed turn's Run was handed (`handed`, by Run). A reply carried to a Task comes with its event.
 */
export function sourcesOf(need: Need, run: DeliveredRun | undefined, handed: ReadonlyMap<string, readonly string[]> = new Map()): string[] {
  const given = run?.targetConversationId === need.conversationId ? (run.pending[need.conversationId]?.delivered ?? 0) : 0;
  const unread = need.causes.filter((cause) => cause.convSeq > given).flatMap(({ id, carries }) => (carries === undefined ? [id] : [id, carries]));
  const failedRun = need.retry?.runId;
  return failedRun === undefined ? unread : [...new Set([...(handed.get(failedRun) ?? []), ...unread])];
}

/** The messages a delivery answers: what caused it, and for a turn done again, what the failed turn was handed. */
export function answeredBy(need: Need, delivery: Pick<Delivery, "causes">, handed: ReadonlyMap<string, readonly string[]>): string[] {
  const failedRun = need.retry?.runId;
  return [...new Set([...(failedRun === undefined ? [] : (handed.get(failedRun) ?? [])), ...delivery.causes])];
}

/**
 * What waits, for the record: one entry per need, with the messages it waits with. A Run named in `detail.run_id`
 * is the one that holds the need up, and the record names it.
 */
export function waitsFor(
  wanted: readonly Need[],
  run: DeliveredRun | undefined,
  handed: ReadonlyMap<string, readonly string[]>,
  reason: string,
  detail: Record<string, unknown> = {},
): Wait[] {
  return wanted.map((need) => ({
    agentId: need.agentId,
    conversationId: need.conversationId,
    reason,
    detail: need.retry === undefined ? detail : { ...detail, retry: need.retry.reason },
    sources: sourcesOf(need, run, handed),
    ...(typeof detail.run_id === "string" ? { runId: detail.run_id } : {}),
  }));
}

export interface WaitingWakesReader {
  list(): readonly WaitingWake[];
}

export interface WaitingWakesRegistry extends WaitingWakesReader {
  /**
   * Replaces what is waiting with what the last pass found. Answers with the conversations where what callers see waits
   * changed, or undefined when nothing did.
   */
  replace(waiting: readonly WaitingWake[]): readonly string[] | undefined;
}

/** What waits in each conversation, as callers see it. */
const shownIn = (waiting: readonly WaitingWake[]): Map<string, string> =>
  new Map([...Map.groupBy(waiting, (wake) => wake.conversationId)].map(([id, wakes]) => [id, JSON.stringify(wakes)]));

export function createWaitingWakesRegistry(): WaitingWakesRegistry {
  let current: readonly WaitingWake[] = [];
  let shown = "[]";
  return {
    list: () => current,
    replace(waiting) {
      const previous = current;
      current = waiting;
      const next = JSON.stringify(waiting);
      if (next === shown) return undefined;
      shown = next;
      const [before, after] = [shownIn(previous), shownIn(waiting)];
      return [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id));
    },
  };
}
