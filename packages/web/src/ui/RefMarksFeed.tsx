/**
 * Finds the mark of each Task named near the screen (`tasks/refMarks.ts`). It reads the lists the page already holds
 * and asks the server only for what they leave out, together, never for each number. Loaded after the page: until
 * then each number has the mark of a plain Task, in the same width.
 */

import { notifyManager, useQuery, useQueryClient, type QueryCache } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { MAX_TASK_REFS_QUERIED, type TaskDto } from "@pier/shared/protocol";

import { createRefMarks, heldFor, nextRead, refMark, type AskedTasks, type HeldList, type RefMark, type RefMarks } from "../tasks/refMarks.ts";
import { shortLine } from "../tasks/shortLine.ts";
import { useDisplayTimeZone, useNow, useSession } from "./session.ts";
import { useLiveSources } from "./useLiveWork.ts";

/** Under `tasks`, so the page reads it again when it hears of a change to some Task. */
const OWN = ["tasks", "marks"] as const;
/** The other lists under `tasks` that hold whole Tasks. */
const LISTS: ReadonlySet<unknown> = new Set(["open", "closed", "waiting on me", "origin", "refs", "outcome"]);

const NOTHING: AskedTasks = { tasks: [], missing: [], settledAt: 0 };

const taskLists = (cache: QueryCache) => cache.findAll({ queryKey: ["tasks"] }).filter(({ queryKey }) => LISTS.has(queryKey[1]));

/** The lists the page holds. One that no part of the page shows any more is right until the next change to a Task. */
const heldLists = (cache: QueryCache, untilChanged: boolean): HeldList[] =>
  taskLists(cache).map((query) => ({
    data: query.state.data as HeldList["data"],
    dataUpdatedAt: query.state.dataUpdatedAt,
    renewed: query.isActive() || (untilChanged && !query.state.isInvalidated),
  }));

/** Shows nothing. `onReady` gets the marks for `RefMarksContext`, which the page's references then watch. */
export function RefMarksFeed({ onReady }: { onReady(marks: RefMarks): void }) {
  const [marks] = useState(createRefMarks);
  useEffect(() => onReady(marks), [marks, onReady]);
  const { api, me } = useSession();
  const cache = useQueryClient().getQueryCache();
  const near = useSyncExternalStore(marks.subscribeNear, marks.near);
  const stamp = useSyncExternalStore(
    useCallback((listener) => {
      const later = notifyManager.batchCalls(listener);
      return cache.subscribe(({ query }) => { if (query.queryKey[0] === "tasks") later(); });
    }, [cache]),
    () => taskLists(cache).map((query) => `${query.queryHash}:${query.state.dataUpdatedAt}:${query.isActive()}:${query.state.isInvalidated}`).join(),
  );

  /** What the last request asked about. When it failed, only a number it left out is a reason for another. */
  const asking = useRef<readonly string[]>([]);
  const { data = NOTHING, dataUpdatedAt, isError, isFetching, refetch } = useQuery({
    queryKey: OWN,
    enabled: near.length > 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async (): Promise<AskedTasks> => {
      const own = cache.find({ queryKey: OWN })?.state;
      const changed = own?.isInvalidated === true;
      const { kept, ask: asked } = nextRead(marks.near(), own?.data as AskedTasks | undefined, heldLists(cache, !changed), changed, Date.now());
      asking.current = asked;
      const tasks: TaskDto[] = [];
      for (let at = 0; at < asked.length; at += MAX_TASK_REFS_QUERIED) {
        tasks.push(...(await api.tasksByRefs(asked.slice(at, at + MAX_TASK_REFS_QUERIED))).tasks);
      }
      const given = new Set(tasks.map(({ ref }) => ref));
      return {
        tasks: [...kept.tasks.filter(({ ref }) => !given.has(ref)), ...tasks],
        missing: [...kept.missing, ...asked.filter((ref) => !given.has(ref))],
        settledAt: kept.settledAt,
      };
    },
  });

  const { held, ask } = useMemo(
    // What this asked for itself comes last: another list may have heard of a Task opened again.
    () => heldFor(near, [...heldLists(cache, true), { data, dataUpdatedAt: 0, renewed: dataUpdatedAt > 0 }], new Set(data.missing)),
    [near, cache, stamp, data, dataUpdatedAt],
  );
  const wanted = !isFetching && (isError ? ask.some((ref) => !asking.current.includes(ref)) : ask.length > 0);
  useEffect(() => {
    if (wanted) void refetch();
  }, [wanted, refetch]);

  const { live } = useLiveSources([...held.values()].some(({ status }) => status === "in_progress"));
  const { effective: zone } = useDisplayTimeZone();
  const now = useNow(near.length > 0, 60_000);
  useEffect(() => {
    const next = new Map<string, RefMark>();
    for (const [ref, task] of held) next.set(ref, refMark(task, shortLine(task, { ...live, now, zone, tasksFresh: true }), me.handle));
    marks.publish(next);
  }, [marks, held, live, now, zone, me.handle]);
  return null;
}
