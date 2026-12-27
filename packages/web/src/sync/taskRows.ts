/**
 * Reads the Tasks an event named, together and once, and puts each row into every list the page holds, on screen or
 * not (T-2122): before, one changed Task had each of those lists read again whole.
 *
 * One request is on its way at a time, so an older row never lands on a newer one; the Tasks named meanwhile go with
 * the next. A list is read again whole, alone, where a row does not settle it: its own key is one the page cannot
 * judge, it was already being read when the change was heard of (that read may bring what was there before), what it
 * holds failed or is known to be stale, or it was cut short and which Task moves up is not known.
 *
 * While the page may not fetch, as in a hidden tab, the Tasks named wait here until `flush()`.
 */

import { notifyManager, replaceEqualDeep, type Query, type QueryClient } from "@tanstack/react-query";

import { MAX_TASK_REFS_QUERIED, type FetchCause, type MeResponse, type TaskDto, type TasksResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { currentFetchCause, withFetchCause } from "../api/fetchCause.ts";
import { listRule, placeRows, type ChangedRows } from "../tasks/changedRows.ts";
import { withChangedRows, type AskedTasks } from "../tasks/refMarks.ts";
import { queryPrefix, settled, type QueryRefresher } from "./queryRefresh.ts";

export interface TaskRows {
  /** Resolves true once these Tasks are up to date in the lists held; false while they wait for `flush`, or once dropped. */
  read(refs: readonly string[]): Promise<boolean>;
  /** Asks for what was named while the page could not fetch. Before the refresh of what is stale, so nothing is read twice. */
  flush(): void;
  /** Every list is about to be read again whole: what is waiting is dropped, and what is on its way no longer counts. */
  forget(): void;
}

/** Every list of Tasks the page holds: all under `tasks` but the single ones, which are read whole by their own request. */
const taskLists = (queries: QueryClient): Query[] =>
  queries.getQueryCache().findAll({ queryKey: ["tasks"] }).filter(({ queryKey }) => queryKey[1] !== "one");

const isSound = ({ state }: Query): boolean => state.data !== undefined && state.status === "success" && !state.isInvalidated;
const only = (query: Query) => ({ queryKey: query.queryKey, exact: true });

/** An event is heard this long after its change at most, save on a bad connection. */
const HEARD_WITHIN_MS = 1_000;

interface Waiting {
  readonly refs: Set<string>;
  /** When the first of them was named. */
  readonly since: number;
  /** Lists on their way when one of `refs` was named: what they bring may be from before it changed. */
  readonly early: Map<Query, Promise<unknown> | undefined>;
  /** Why the last of them was named, for the server's log (T-1351). */
  cause: FetchCause | undefined;
  readonly done: Promise<boolean>;
  readonly settle: (placed: boolean) => void;
}

export function createTaskRows(api: Pick<Api, "tasksByRefs">, queries: QueryClient, refresher: QueryRefresher, canFetch: () => boolean = () => true): TaskRows {
  let waiting: Waiting | undefined;
  let sending = false;
  /** Goes up when everything is read again whole: an answer asked for before that is dropped. */
  let round = 0;
  /** Of a list rows were put in: the time it says it was read since then, and when it really was read whole. */
  const patched = new WeakMap<Query, { readonly says: number; readonly readAt: number }>();
  const readAt = (query: Query): number => {
    const put = patched.get(query);
    return put?.says === query.state.dataUpdatedAt ? put.readAt : query.state.dataUpdatedAt;
  };

  const named = (refs: readonly string[]): Waiting => {
    if (waiting === undefined) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      waiting = { refs: new Set(), since: Date.now(), early: new Map(), cause: undefined, done: promise, settle: resolve };
    }
    waiting.cause = currentFetchCause();
    for (const ref of refs) waiting.refs.add(ref.toUpperCase());
    for (const query of taskLists(queries)) if (query.state.fetchStatus !== "idle") waiting.early.set(query, query.promise);
    return waiting;
  };

  /**
   * Puts `rows` into the lists they settle, and gives the reads it started. `reads` is how often each list had been read
   * when the rows were asked for: one read since has the change, and may be newer than the rows. `skip` holds the lists
   * already asked for again whole.
   */
  const place = (rows: ChangedRows, since: number, reads: ReadonlyMap<Query, number>, skip: ReadonlySet<Query>): Promise<void>[] => {
    const me = queries.getQueryData<MeResponse>(["me"])?.actor?.handle;
    const lists = taskLists(queries);
    // How a Task was tells what a list cut short held past its end, where both lists are from the same time: neither
    // was read so shortly before the Task was named that it may have that change already.
    const settledBefore = (query: Query): boolean => readAt(query) < since - HEARD_WITHIN_MS;
    const before = new Map<string, TaskDto>();
    for (const query of lists) {
      if (!isSound(query) || !settledBefore(query)) continue;
      for (const task of (query.state.data as Partial<TasksResponse>).tasks ?? []) {
        const ref = task.ref.toUpperCase();
        if (rows.has(ref)) before.set(ref, task);
      }
    }
    const again: Promise<void>[] = [];
    const readWhole = (query: Query): void => void again.push(refresher.refresh(only(query)));
    const put = (query: Query, next: unknown): void => {
      const data = replaceEqualDeep(query.state.data, next);
      if (data === query.state.data) return;
      // As if read just now, and later than before in any case: by this time whoever shows several lists tells which is
      // the newest, and that one changed.
      const says = Math.max(Date.now(), query.state.dataUpdatedAt + 1);
      patched.set(query, { says, readAt: readAt(query) });
      queries.setQueryData(query.queryKey, data, { updatedAt: says });
    };
    const started = round;
    for (const query of lists) {
      if (skip.has(query)) continue;
      const { data, dataUpdateCount, fetchStatus, status } = query.state;
      if (fetchStatus !== "idle") {
        // It set out after the change was heard of, so it brings it, unless it is called off.
        void settled(queries.getQueryCache(), query, query.promise).then(() => {
          if (round === started && isSound(query) && query.state.dataUpdateCount === dataUpdateCount) void refresher.refresh(only(query));
        });
      } else if (!isSound(query)) {
        if (data !== undefined || status === "error") readWhole(query);
      } else if (dataUpdateCount === reads.get(query)) {
        if (query.queryKey[1] === "marks") {
          put(query, withChangedRows(data as AskedTasks, rows));
          continue;
        }
        const rule = listRule(query.queryKey, me);
        const placed = rule && placeRows(data as TasksResponse, rows, rule, (ref) => (settledBefore(query) ? before.get(ref) : undefined));
        if (placed === undefined) readWhole(query);
        else put(query, placed);
      }
    }
    return again;
  };

  const send = async (): Promise<void> => {
    if (sending || waiting === undefined || !canFetch()) return;
    const batch = waiting;
    const refs = [...batch.refs];
    const cause = currentFetchCause() ?? batch.cause;
    const readAll = (): Promise<void> => withFetchCause(cause, () => refresher.refresh(queryPrefix("tasks")));
    waiting = undefined;
    sending = true;
    const asked = round;
    let placed = true;
    const again: Promise<void>[] = [];
    try {
      if (refs.length > MAX_TASK_REFS_QUERIED) {
        again.push(readAll());
        return;
      }
      const lists = taskLists(queries);
      const reads = new Map(lists.map((query) => [query, query.state.dataUpdateCount]));
      const late = new Set(lists.filter((query) => query.state.fetchStatus !== "idle" && batch.early.has(query) && batch.early.get(query) === query.promise));
      const answer = withFetchCause(cause, () => {
        for (const query of late) again.push(refresher.refresh(only(query)));
        return api.tasksByRefs(refs);
      });
      const { tasks } = await answer;
      if (round !== asked) {
        placed = false;
        return;
      }
      const given = new Map(tasks.map((task) => [task.ref.toUpperCase(), task]));
      again.push(...withFetchCause(cause, () => notifyManager.batch(() => place(new Map(refs.map((ref) => [ref, given.get(ref) ?? null])), batch.since, reads, late))));
    } catch {
      placed = round === asked;
      if (placed) again.push(readAll());
    } finally {
      sending = false;
      void Promise.all(again).then(() => batch.settle(placed));
      void send();
    }
  };

  return {
    read(refs) {
      if (refs.length === 0) return Promise.resolve(true);
      const { done } = named(refs);
      if (!canFetch()) return Promise.resolve(false);
      // Whatever else is named in this turn goes with it.
      queueMicrotask(() => void send());
      return done;
    },
    flush: () => void send(),
    forget() {
      round += 1;
      waiting?.settle(false);
      waiting = undefined;
    },
  };
}
