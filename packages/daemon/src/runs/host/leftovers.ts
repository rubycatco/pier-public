/**
 * What a Run leaves running once its process has gone (T-1598): killed, and looked for again until a scan finds
 * nothing. Each round finds processes anew by the Run's id in their environment (`processSweep.ts`), never by a pid it
 * saw before. The Run stays in `active-runs.json` meanwhile, for the next daemon to go on with when this one closes.
 *
 * Nearly always the first round is enough. What outlives it may still write in its Task's worktree, so the Task's next
 * Run waits a while, and is then refused by name of what is in its way, where the owner hears of it.
 */

import { killRunProcesses } from "../processSweep.ts";

/** How long until the next round: twice as long each time, up to the longest. */
const SWEEP_AGAIN_MS = { first: 1_000, longest: 60_000 };

export interface LeftoversOptions {
  readonly killGraceMs?: number | undefined;
  /** Waits that long, or until the daemon closes. */
  readonly pause: (ms: number) => Promise<void>;
  readonly closed: () => boolean;
}

export interface Leftovers {
  /**
   * Kills what carries the Run's id, and settles after the first round: `clean` says whether it left nothing.
   * `done` settles true once nothing is left, and false when the daemon closed before.
   */
  sweep(runId: string, taskRef: string | undefined): Promise<{ readonly clean: boolean; readonly done: Promise<boolean> }>;
  /** Whether something an earlier Run of the Task left is still running. */
  holds(taskRef: string): boolean;
  /** Settles once nothing is left of the Task's earlier Runs; fails, naming what is, when that takes longer. */
  cleared(taskRef: string, withinMs: number): Promise<void>;
}

interface Left {
  readonly taskRef: string | undefined;
  /** What the last round found alive; undefined when the machine's processes could not be listed. */
  pids: readonly number[] | undefined;
  readonly done: Promise<boolean>;
}

const named = (pids: readonly number[] | undefined): string => (pids === undefined ? "unknown" : pids.join(", "));

export function createLeftovers({ killGraceMs, pause, closed }: LeftoversOptions): Leftovers {
  const left = new Map<string, Left>();
  const ofTask = (taskRef: string): [string, Left][] => [...left].filter(([, each]) => each.taskRef === taskRef);

  const round = async (runId: string): Promise<readonly number[] | undefined> => {
    try {
      return (await killRunProcesses(runId, killGraceMs === undefined ? {} : { graceMs: killGraceMs })).survivors;
    } catch (error) {
      console.error(`Run ${runId}: looking for what it left running failed.`, error);
      return undefined;
    }
  };

  const untilClean = async (runId: string): Promise<boolean> => {
    for (let wait = SWEEP_AGAIN_MS.first; ; wait = Math.min(wait * 2, SWEEP_AGAIN_MS.longest)) {
      await pause(wait);
      if (closed()) return false;
      const pids = await round(runId);
      if (pids?.length === 0) {
        left.delete(runId);
        console.info(`Run ${runId}: nothing it left is running any more.`);
        return true;
      }
      const entry = left.get(runId);
      if (entry !== undefined) entry.pids = pids;
    }
  };

  return {
    async sweep(runId, taskRef) {
      const pids = await round(runId);
      if (pids?.length === 0) return { clean: true, done: Promise.resolve(true) };
      console.error(`Run ${runId}: processes it left are still running after SIGKILL (pid ${named(pids)}); trying again until they are gone.`);
      const done = untilClean(runId);
      left.set(runId, { taskRef, pids, done });
      return { clean: false, done };
    },

    holds: (taskRef) => ofTask(taskRef).length > 0,

    async cleared(taskRef, withinMs) {
      const waited = ofTask(taskRef);
      if (waited.length === 0) return;
      await Promise.race([Promise.all(waited.map(([, each]) => each.done)), pause(withinMs)]);
      const still = ofTask(taskRef);
      if (still.length === 0) return;
      const what = still.map(([runId, { pids }]) => `Run ${runId} (pid ${named(pids)})`).join(", ");
      throw new Error(`What an earlier Run of ${taskRef} left is still running and could not be ended: ${what}. It may still work in the Task's worktree, so no other Run starts there.`);
    },
  };
}
