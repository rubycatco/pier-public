import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import type { MessageDto, ThreadsResponse } from "@pier/shared/protocol";
import { loadedThreads, pageThreads, previewBatches, previewStamp, type CachedPreview, type ListedThread } from "../messages/threadPreviews.ts";
import type { Timeline } from "../messages/timeline.ts";
import { useSession } from "./session.ts";

export const threadsKey = (channel: string) => ["threads", channel] as const;
const EMPTY: readonly MessageDto[] = [];

/** Keep an active query for socket invalidations, without fetching the channel-wide list on entry. */
export function useChannelThreads({ target, address, enabled, timeline, fromKept, details, open }: {
  readonly target: string;
  readonly address: string;
  readonly enabled: boolean;
  readonly timeline: Timeline | undefined;
  /** `timeline` is what the browser kept: nothing is asked for its messages, since the page on its way brings its own. */
  readonly fromKept: boolean;
  readonly details: boolean;
  readonly open: number | undefined;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const messages = timeline?.messages ?? EMPTY;
  const summaries = timeline?.thread_summaries;
  const needsList = !fromKept && (summaries === undefined || details ||
    (open !== undefined && !messages.some((message) => message.conv_seq === open)));
  // Before the first page resolves, a reply may have invalidated the query under the route name or UUID.
  const changed = queries.getQueryState(threadsKey(target))?.isInvalidated;
  const threadList = useQuery<ThreadsResponse | null>({
    queryKey: threadsKey(address),
    queryFn: () => api.threads(address),
    enabled,
    // Null means the page is sufficient. Undefined asks Query to fetch the list immediately.
    initialData: () => changed || needsList ? undefined : null,
    staleTime: Infinity,
    gcTime: 0,
  });
  const { listed, previews } = useMemo(() => pageThreads(summaries, threadList.data), [summaries, threadList.data]);
  const { data, refetch } = threadList;
  useEffect(() => {
    if (enabled && needsList && data === null) void refetch({ cancelRefetch: false });
  }, [enabled, needsList, data, refetch]);
  const loaded = useMemo(() => loadedThreads(listed, messages), [listed, messages]);
  const threadPreviews = useThreadPreviews(enabled && !fromKept ? address : undefined, loaded, previews);
  // A report can have come from a reply, so a lookup by the channel message alone would miss it.
  const reportRefs = useMemo(() => [...threadPreviews.values()].flatMap(({ report }) => report ? [report.task_ref] : []), [threadPreviews]);
  return { threadList, listedThreads: listed, threadPreviews, reportRefs };
}

const NONE: ReadonlyMap<number, CachedPreview> = new Map();

/**
 * Reply previews for `threads`, the threads under the loaded messages of `target` (`loadedThreads`, T-655), by message
 * number. Fetches a thread's preview once, and again only when its replies changed (`previewStamp`); threads under
 * messages not loaded yet are fetched when they are. A failed fetch is tried again on the next change.
 */
function useThreadPreviews(
  target: string | undefined,
  threads: ReadonlyMap<number, ListedThread>,
  previews: ReadonlyMap<number, CachedPreview>,
): ReadonlyMap<number, CachedPreview> {
  const { api } = useSession();
  const [state, setState] = useState<{ readonly target: string | undefined; readonly cache: ReadonlyMap<number, CachedPreview> }>({
    target: undefined,
    cache: NONE,
  });
  const pending = useRef(new Set<string>());
  const cache = useMemo(() => {
    if (state.target !== target || state.cache.size === 0) return previews;
    const merged = new Map(previews);
    for (const [seq, item] of state.cache) {
      const listed = threads.get(seq);
      if (listed && merged.get(seq)?.stamp !== previewStamp(listed)) merged.set(seq, item);
    }
    return merged;
  }, [previews, state, target, threads]);

  useEffect(() => {
    if (target === undefined) return;
    for (const seqs of previewBatches(threads, cache, pending.current)) {
      const stamps = new Map(seqs.map((seq) => [seq, previewStamp(threads.get(seq)!)]));
      const keys = seqs.map((seq) => `${seq}|${stamps.get(seq)}`);
      for (const key of keys) pending.current.add(key);
      api.threadPreviews(target, seqs).then(
        (response) => {
          const found = new Map(response.threads.map((thread) => [thread.seq, { replies: thread.latest_replies ?? [], report: thread.latest_report }]));
          setState((current) => {
            const next = new Map(current.target === target ? current.cache : NONE);
            // A thread asked for and not returned (or an older server's answer) gets no preview, and is not asked again.
            for (const seq of seqs) next.set(seq, { stamp: stamps.get(seq)!, ...(found.get(seq) ?? { replies: [] }) });
            return { target, cache: next };
          });
        },
        () => undefined,
      ).finally(() => {
        for (const key of keys) pending.current.delete(key);
      });
    }
  }, [api, target, threads, cache]);

  return cache;
}
