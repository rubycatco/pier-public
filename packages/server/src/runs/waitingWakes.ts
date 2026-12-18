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
 * When it changes, browsers are told to refresh runs and tasks.
 */

import type { RunnerPauseDto } from "@pier/shared/protocol";

export type WaitCause =
  /** The agent has no runtime or no machine set. */
  | { readonly reason: "no_runner" }
  /** Its machine is not connected, or is draining. */
  | { readonly reason: "runner_offline"; readonly runnerId: string }
  /** Its machine is connected but paused (runnerPause.ts): by an owner, or by an upgrade of its daemon. */
  | { readonly reason: "runner_paused"; readonly runnerId: string; readonly by: RunnerPauseDto["by"] }
  /** Its last Run in the conversation failed; it is tried again at `until`. */
  | { readonly reason: "backoff"; readonly until: Date }
  /** The account of its runtime on its machine waits for a limit. */
  | { readonly reason: "usage_limit"; readonly runnerId: string; readonly runtime: string }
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

export interface WaitingWakesReader {
  list(): readonly WaitingWake[];
}

export interface WaitingWakesRegistry extends WaitingWakesReader {
  /** Replaces what is waiting with what the last pass found. True when what callers see changed. */
  replace(waiting: readonly WaitingWake[]): boolean;
}

export function createWaitingWakesRegistry(): WaitingWakesRegistry {
  let current: readonly WaitingWake[] = [];
  let shown = "[]";
  return {
    list: () => current,
    replace(waiting) {
      current = waiting;
      const next = JSON.stringify(waiting);
      if (next === shown) return false;
      shown = next;
      return true;
    },
  };
}
