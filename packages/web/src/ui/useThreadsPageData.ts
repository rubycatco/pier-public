import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { MessageDto, TaskDto, TasksResponse } from "@pier/shared/protocol";

import { originRequests, type ThreadsPageItem } from "../messages/threadsPage.ts";
import { openThreadRoot, threadRootKey } from "../messages/timelineStore.ts";
import { LIVE_QUERY_STALE_TIME } from "../sync/queryRefresh.ts";
import { fetchOrder, freshestTasks } from "../tasks/freshest.ts";
import { useSession, useTasks, useTasksWaitingOnMe } from "./session.ts";

/**
 * The messages the Threads page's threads are under (T-1213), by thread target: their words in full for a row's title
 * (the inbox's topic stops at 48 characters) and the Tasks made from them. Each is asked once its row comes near the
 * list's view (`near`), by its channel's id (`channelIds`, as the thread itself asks), so the thread open beside the
 * list and its row ask once between them. Nothing is asked before the channels are known; while `held`, only the open
 * thread's (`open`), which goes to the server before the rows do.
 *
 * A root counts as had once it arrived or its first try failed (then as `null`, and the row shows the inbox's topic),
 * so the rows waiting on the open thread's go on either way.
 */
export function useThreadRoots(
  items: readonly ThreadsPageItem[],
  near: ReadonlySet<string>,
  held: boolean,
  open: string | undefined,
  channelIds: ReadonlyMap<string, string> | undefined,
): { readonly roots: ReadonlyMap<string, MessageDto | null>; readonly asking: boolean } {
  const { api } = useSession();
  const queries = useQueryClient();
  const results = useQueries({
    queries: items.map((item) => {
      const channel = channelIds?.get(item.parent) ?? item.parent;
      return {
        queryKey: threadRootKey(channel, item.seq),
        queryFn: () => openThreadRoot(api, queries, channel, item.seq),
        enabled: channelIds !== undefined && (item.target === open || (!held && near.has(item.target))),
        staleTime: LIVE_QUERY_STALE_TIME,
      };
    }),
  });
  const stamp = results.map((result) => `${result.status}:${result.dataUpdatedAt}:${result.failureCount}`).join(",");
  const asking = results.some((result) => result.isFetching);
  const roots = useMemo(() => {
    const found = new Map<string, MessageDto | null>();
    results.forEach((result, index) => {
      const target = items[index]?.target;
      if (target !== undefined && (result.data !== undefined || result.isError || result.failureCount > 0)) found.set(target, result.data ?? null);
    });
    return found;
    // `results` is a new array on every render; what it holds changes with `stamp`.
  }, [items, stamp]);
  return { roots, asking };
}

/** The Tasks the page knows of: made from the messages its threads are under, and by `T-n` (open, closed, waiting on me). */
export interface ThreadsPageTasks {
  readonly byOrigin: ReadonlyMap<string, readonly TaskDto[]>;
  readonly byRef: ReadonlyMap<string, TaskDto>;
  /** False while the open list is loading, and once any list these came from failed to refresh. */
  readonly fresh: boolean;
}

/**
 * The Tasks made from `roots`, asked for all of them together (`originRequests`) rather than row by row, so that a
 * change to any Task, which asks again for every Task list on screen, asks once more per request and not per thread.
 * While more roots are being asked for (`asking`), it waits for them rather than asking again as each arrives.
 */
export function useThreadsPageTasks(roots: ReadonlyMap<string, MessageDto | null>, asking: boolean): ThreadsPageTasks {
  const { api } = useSession();
  const [settled, setSettled] = useState(roots);
  if (!asking && settled !== roots) setSettled(roots);
  const requests = useMemo(
    () => originRequests([...settled.values()].flatMap((root) => (root === null || root.kind !== "chat" ? [] : [root.id]))),
    [settled],
  );
  const results = useQueries({
    queries: requests.map((ids) => ({
      queryKey: ["tasks", "origin", "threads", ids.join(",")] as const,
      queryFn: () => api.tasksByOrigin(ids),
      staleTime: LIVE_QUERY_STALE_TIME,
      // While a longer list is asked for, the shorter one's answer stands in.
      placeholderData: (previous: TasksResponse | undefined) => previous,
    })),
  });
  const open = useTasks("open");
  const closed = useTasks("closed");
  const waitingOnMe = useTasksWaitingOnMe();
  const stamp = results.map((result) => result.dataUpdatedAt).join(",");
  const order = fetchOrder([...results, waitingOnMe, open, closed]);
  const fresh = open.data !== undefined && ![...results, waitingOnMe, open].some(({ isError }) => isError);
  return useMemo(() => {
    const byRef = freshestTasks([...results, waitingOnMe, open, closed]);
    const byOrigin = new Map<string, TaskDto[]>();
    for (const result of results) {
      for (const { ref, origin_message_id: origin } of result.data?.tasks ?? []) {
        const task = byRef.get(ref.toUpperCase());
        if (origin === null || task === undefined) continue;
        const list = byOrigin.get(origin) ?? [];
        if (!list.includes(task)) list.push(task);
        byOrigin.set(origin, list);
      }
    }
    return { byOrigin, byRef, fresh };
    // `results` is a new array on every render; what it holds changes with `stamp`.
  }, [stamp, open.data, closed.data, waitingOnMe.data, order, fresh]);
}
