import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import { currentFetchCause, withFetchCause } from "../api/fetchCause.ts";
import { answered } from "../kept/kept.ts";
import type { WaitingTaskLike } from "../pwa/harbourChime.ts";
import { needsNow, type NeedsNow } from "../pwa/needsNow.ts";
import { LIVE_QUERY_STALE_TIME, NEEDS_ME_KEY, needsMeRefused, WHOLE_NEEDS } from "../sync/queryRefresh.ts";
import { liveTasks } from "./LazyPanels.tsx";
import { type useInbox, usePageVisible, useSession, type useTasksWaitingOnMe } from "./session.ts";

/** What waits on the reader now (`pwa/needsNow.ts`), from the full lists or, in a hidden tab, from the small read. Never from what this browser kept, which may be over. */
export function useNeedsNow(inbox: ReturnType<typeof useInbox>, waiting: ReturnType<typeof useTasksWaitingOnMe>, waitingOnMeTasks: readonly WaitingTaskLike[] | undefined): NeedsNow {
  const { api, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const hidden = !usePageVisible();
  const hiddenSince = useMemo(() => (hidden ? Date.now() : undefined), [hidden]);
  // A server from before this read refuses it: the hidden tab then reads the full lists until it connects again.
  const refused = needsMeRefused(queries);
  // The full lists stay right until something changes, which marks them stale. A page that is left or reloaded is hidden
  // for its last moment too, and asks for nothing then.
  const outdated = inbox.isStale || waiting.isStale;
  const { data, dataUpdatedAt } = useQuery({
    queryKey: NEEDS_ME_KEY,
    queryFn: () => {
      const cause = currentFetchCause();
      // Not in the first load (T-1603). Where it cannot be loaded, it is as if the server refused.
      return liveTasks.load().then(({ readNeeds }) => withFetchCause(cause, () => readNeeds(api)), () => null);
    },
    enabled: hidden && !refused && outdated,
    // A retry waits until someone looks at the tab, and what changes meanwhile would wait with it. The next change asks again.
    retry: false,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  useEffect(() => {
    if (hidden && data === null) void refreshAfterMutation(...WHOLE_NEEDS);
  }, [hidden, data, refreshAfterMutation]);

  const inboxNow = answered(inbox);
  const waitingNow = waiting.isPlaceholderData ? undefined : waitingOnMeTasks;
  const needsStale = queries.getQueryState(NEEDS_ME_KEY)?.isInvalidated === true;
  return useMemo(
    () =>
      needsNow({
        hiddenSince,
        needs: { data, readAt: dataUpdatedAt, stale: needsStale },
        inbox: { data: inboxNow, readAt: inbox.dataUpdatedAt, stale: inbox.isStale },
        waiting: { data: waitingNow, readAt: waiting.dataUpdatedAt, stale: waiting.isStale },
      }),
    [hiddenSince, data, dataUpdatedAt, needsStale, inboxNow, inbox.dataUpdatedAt, inbox.isStale, waitingNow, waiting.dataUpdatedAt, waiting.isStale],
  );
}
