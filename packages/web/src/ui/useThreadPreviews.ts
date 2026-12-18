import { useEffect, useRef, useState } from "react";

import { previewBatches, previewStamp, type CachedPreview, type ListedThread } from "../messages/threadPreviews.ts";
import { useSession } from "./session.ts";

const NONE: ReadonlyMap<number, CachedPreview> = new Map();

/**
 * Reply previews for `threads`, the threads under the loaded messages of `target` (`loadedThreads`, T-655), by message
 * number. Fetches a thread's preview once, and again only when its replies changed (`previewStamp`); threads under
 * messages not loaded yet are fetched when they are. A failed fetch is tried again on the next change.
 */
export function useThreadPreviews(
  target: string | undefined,
  threads: ReadonlyMap<number, ListedThread>,
): ReadonlyMap<number, CachedPreview> {
  const { api } = useSession();
  const [state, setState] = useState<{ readonly target: string | undefined; readonly cache: ReadonlyMap<number, CachedPreview> }>({
    target: undefined,
    cache: NONE,
  });
  const pending = useRef(new Set<string>());
  const cache = state.target === target ? state.cache : NONE;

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
