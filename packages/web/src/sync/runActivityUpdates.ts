/**
 * Shows what a Run is doing now in the list of live Runs the page holds, as the server's event tells it, without
 * asking for the list again (T-1742).
 *
 * The event is older than any read that begins after it came, so it is written only over what the page had by then:
 * at once, or once a read already on its way has settled, whose answer may be from before it. When an event says that
 * the Runs themselves changed, or everything is asked for again, what still waits is dropped (`forget`): the read that
 * follows brings it, and by then the Run may be in another turn.
 */

import type { QueryClient } from "@tanstack/react-query";

import type { RunActivityUpdate, RunsResponse } from "@pier/shared/protocol";

import { LIVE_RUNS, settled } from "./queryRefresh.ts";

export interface RunActivityUpdates {
  show(update: RunActivityUpdate): void;
  /** Drops what waits for a read on its way. */
  forget(): void;
}

interface Row {
  readonly id: string;
  readonly status?: string;
  readonly conversation: unknown;
  readonly activity?: string | null | undefined;
  readonly last_activity_at?: string | null | undefined;
}

/** Whether `update` tells of the row's turn what the row does not have yet. A Run at rest does nothing, and one whose conversation is hidden does not say. */
function isNews(row: Row, update: RunActivityUpdate): boolean {
  if (row.id !== update.run_id || row.status === "idle" || row.conversation === null) return false;
  const [shown, told] = [row.last_activity_at ?? null, update.last_activity_at];
  if (shown !== null && (told === null || Date.parse(told) < Date.parse(shown))) return false;
  return shown !== told || (row.activity ?? null) !== update.summary;
}

/** `data` with what the updates tell, or undefined when none of them is news. */
export function withRunActivity(data: RunsResponse, updates: Iterable<RunActivityUpdate>): RunsResponse | undefined {
  let changed = false;
  const told = new Map([...updates].map((update) => [update.run_id, update]));
  const apply = <T extends Row>(row: T): T => {
    const update = told.get(row.id);
    if (update === undefined || !isNews(row, update)) return row;
    changed = true;
    return { ...row, activity: update.summary, last_activity_at: update.last_activity_at };
  };
  const next = { ...data, runs: data.runs.map(apply), ...(data.panels === undefined ? {} : { panels: data.panels.map(apply) }) };
  return changed ? next : undefined;
}

export function createRunActivityUpdates(queries: QueryClient): RunActivityUpdates {
  const cache = queries.getQueryCache();
  /** The newest of each Run that came while the list was being read. */
  const waiting = new Map<string, RunActivityUpdate>();

  const write = (updates: Iterable<RunActivityUpdate>): void => {
    const query = cache.find<RunsResponse>(LIVE_RUNS);
    const data = query?.state.data === undefined ? undefined : withRunActivity(query.state.data, updates);
    if (query === undefined || data === undefined) return;
    const { dataUpdatedAt, isInvalidated } = query.state;
    // The rest of the list is as old as it was, and as stale.
    queries.setQueryData(LIVE_RUNS.queryKey, data, { updatedAt: dataUpdatedAt });
    if (isInvalidated) query.invalidate();
  };

  return {
    show(update) {
      const query = cache.find(LIVE_RUNS);
      if (query === undefined) return;
      if (query.state.fetchStatus === "idle") return write([update]);
      const first = waiting.size === 0;
      waiting.set(update.run_id, update);
      if (!first) return;
      void settled(cache, query, query.promise).then(() => {
        const updates = [...waiting.values()];
        waiting.clear();
        write(updates);
      });
    },
    forget: () => waiting.clear(),
  };
}
