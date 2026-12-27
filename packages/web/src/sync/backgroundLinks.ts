/**
 * Decides whether a `task:updated` event can skip refreshing `GET /api/runs` for background process links (T-1743).
 *
 * `RunsResponse.background` carries `origin.tasks` (Task refs and titles for a Task workroom or a thread). Only the
 * Board shows those links, and most `task:updated` events are status, assignee, or PR changes that leave them alone.
 */

import type { QueryClient } from "@tanstack/react-query";

import type { ConversationBackgroundDto, RunsResponse, TaskDto, TaskResponse, TasksResponse } from "@pier/shared/protocol";

import { withFetchCause } from "../api/fetchCause.ts";
import { threadOf } from "../routes.ts";
import { LIVE_RUNS, settled, type QueryRefresher } from "./queryRefresh.ts";

/**
 * True only when fresh cached Task snapshots prove no background process's `origin.tasks` could have changed.
 *
 * Returns false whenever:
 * - any background process lacks `origin` or started in a thread (a new Task from the root post or any reply — even
 *   one closed immediately or past the Board's page cap — adds a link in `backgroundRegistry.ts`),
 * - any referenced Task ref is missing from fresh cached Task queries (for example, closed past the page cap or a
 *   failed list refresh), or
 * - any referenced Task's title changed.
 */
export function backgroundTaskLinksUnchanged(
  queries: QueryClient,
  background: readonly ConversationBackgroundDto[],
): boolean {
  if (background.length === 0) return true;
  const required = new Map<string, string>();
  for (const entry of background) {
    if (entry.origin === undefined || threadOf(entry.origin.target) !== undefined) return false;
    for (const task of entry.origin.tasks) {
      required.set(task.ref.toUpperCase(), task.title);
    }
  }
  if (required.size === 0) return true;

  const knownTitles = new Map<string, string>();
  const add = (task: Pick<TaskDto, "ref" | "title"> | undefined): void => {
    if (task !== undefined) knownTitles.set(task.ref.toUpperCase(), task.title);
  };
  for (const query of queries.getQueryCache().findAll({ queryKey: ["tasks"] })) {
    if (query.state.status !== "success" || query.state.fetchStatus !== "idle" || query.state.isInvalidated) continue;
    const data = query.state.data as TasksResponse | TaskResponse | undefined;
    if (data === undefined) continue;
    if ("tasks" in data && Array.isArray(data.tasks)) {
      for (const task of data.tasks) add(task);
    } else if ("task" in data && data.task !== undefined) {
      add(data.task);
    }
  }

  for (const [ref, title] of required) {
    if (knownTitles.get(ref) !== title) return false;
  }
  return true;
}

/**
 * Refreshes `LIVE_RUNS` after a `task:updated` only when background process links are shown on the Board and fresh
 * Task snapshots cannot rule out a rename or new thread-origin Task; off-Board, records dirty for next Board mount.
 */
export async function syncBackgroundLinksAfterTaskUpdate(
  queries: QueryClient,
  refresher: QueryRefresher,
  /** Resolves false when the Tasks the page holds could not be brought up to date now, as in a hidden tab. */
  refreshTasks: (waitForFollowUp: boolean) => Promise<boolean>,
  options: {
    readonly isBoardVisible?: (() => boolean) | undefined;
    readonly onBackgroundLinksDirty?: (() => void) | undefined;
  } = {},
): Promise<void> {
  const liveQuery = queries.getQueryCache().find(LIVE_RUNS);
  const bg = (liveQuery?.state.data as RunsResponse | undefined)?.background;
  const hasBg = bg !== undefined && bg.length > 0;
  const runsFetching = liveQuery?.state.fetchStatus === "fetching";
  const boardVisible = options.isBoardVisible === undefined || options.isBoardVisible();
  if (!boardVisible && (hasBg || runsFetching)) options.onBackgroundLinksDirty?.();
  const upToDate = await refreshTasks(boardVisible && hasBg);
  if (!boardVisible) return;
  if (hasBg) {
    const latestBg = queries.getQueryData<RunsResponse>(LIVE_RUNS.queryKey)?.background ?? bg;
    if (!upToDate || !backgroundTaskLinksUnchanged(queries, latestBg)) {
      await withFetchCause("task", () => refresher.refresh(LIVE_RUNS));
    }
    return;
  }
  if (runsFetching && liveQuery !== undefined) {
    const inFlight = liveQuery.promise;
    void settled(queries.getQueryCache(), liveQuery, inFlight).then(() => {
      const settledBg = queries.getQueryData<RunsResponse>(LIVE_RUNS.queryKey)?.background;
      if (settledBg === undefined || settledBg.length === 0) return;
      if (options.isBoardVisible !== undefined && !options.isBoardVisible()) {
        options.onBackgroundLinksDirty?.();
        return;
      }
      if (!upToDate || !backgroundTaskLinksUnchanged(queries, settledBg)) {
        void withFetchCause("task", () => refresher.refresh(LIVE_RUNS));
      }
    });
  }
}
