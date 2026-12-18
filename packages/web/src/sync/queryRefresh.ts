/**
 * Refreshes the queries that the server's events make stale, each one once (T-501, D-72 A2).
 *
 * One change on the server reaches the page as several events, and each event stales several kinds of
 * queries: a Task's change alone used to fetch the inbox three times. Here, what the calls made in one turn
 * ask for is put together first, and each query they match (by its whole key, so two filters or pages of a
 * list stay two queries) is fetched once.
 *
 * A query whose fetch is already on its way may bring what was there before the change, and its answer
 * clears the stale mark. So it is not fetched beside that fetch: once that fetch has settled (answered,
 * failed or been called off), it is marked stale again, and fetched again if it is still on screen and
 * `canFetch()` says the page may. That is one follow-up, however many refreshes ask while it waits. A
 * query no longer on screen keeps only the mark, and fetches when it is shown again.
 *
 * This holds only for the refreshes made through it: a button that calls `invalidateQueries` itself may
 * still fetch beside them.
 */

import type { Query, QueryCache, QueryClient, QueryFilters } from "@tanstack/react-query";

export interface QueryRefresher {
  /**
   * Marks the queries matching `filters` stale and fetches those on screen. Resolves once the ones that were
   * not already fetching have been fetched; the follow-up of one that was, waits for that fetch and runs on its own.
   */
  refresh(...filters: QueryFilters[]): Promise<void>;
}

export interface QueryRefresherOptions {
  /**
   * False while the page is offline, signed out, or confirming who is signed in: a follow-up then only marks
   * its query stale, and fetches nothing. The refresh that follows reconnecting fetches what is on screen.
   */
  canFetch?(): boolean;
}

/** Resolves once `query` is no longer fetching `inFlight`: settled, replaced by a newer fetch, or dropped from the cache. */
function settled(cache: QueryCache, query: Query, inFlight: Promise<unknown> | undefined): Promise<void> {
  const done = (): boolean =>
    query.state.fetchStatus === "idle" || query.promise !== inFlight || cache.get(query.queryHash) !== query;
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = cache.subscribe((event) => {
      if (event.query !== query || !done()) return;
      stop();
      resolve();
    });
  });
}

const only = (picked: ReadonlySet<Query>) => (query: Query) => picked.has(query);

export function createQueryRefresher(queries: QueryClient, options: QueryRefresherOptions = {}): QueryRefresher {
  const cache = queries.getQueryCache();
  const canFetch = (): boolean => options.canFetch?.() !== false;
  /** Queries waiting for their fetch on its way to settle, to be fetched again then. */
  const followUps = new Map<Query, Promise<void>>();
  /** What the calls of the current turn asked for, fetched together once the turn is over. */
  let round: { readonly filters: QueryFilters[]; readonly done: Promise<void> } | undefined;

  const followUp = (query: Query): Promise<void> => {
    const waiting = followUps.get(query);
    if (waiting !== undefined) return waiting;
    const inFlight = query.promise;
    const done = settled(cache, query, inFlight).then(async () => {
      followUps.delete(query);
      if (cache.get(query.queryHash) !== query) return;
      // A fetch that began after this was asked for brings the change; the refresh that asks next follows it up.
      if (query.state.fetchStatus !== "idle") return;
      const picked = only(new Set([query]));
      if (!canFetch()) {
        await queries.invalidateQueries({ predicate: picked, refetchType: "none" });
        return;
      }
      await queries.invalidateQueries({ predicate: picked }, { cancelRefetch: false });
    });
    followUps.set(query, done);
    return done;
  };

  const run = async (filters: readonly QueryFilters[]): Promise<void> => {
    const matched = new Set<Query>();
    for (const each of filters) for (const query of cache.findAll(each)) matched.add(query);
    const now = new Set<Query>();
    for (const query of matched) {
      if (followUps.has(query) || query.state.fetchStatus !== "idle") void followUp(query);
      else now.add(query);
    }
    if (now.size > 0) await queries.invalidateQueries({ predicate: only(now) });
  };

  return {
    refresh(...filters) {
      if (round === undefined) {
        // Whatever else is asked for in this turn joins in before anything is fetched.
        const asked: QueryFilters[] = [];
        const done = Promise.resolve().then(() => {
          round = undefined;
          return run(asked);
        });
        round = { filters: asked, done };
      }
      round.filters.push(...filters);
      return round.done;
    },
  };
}

const plainRefreshers = new WeakMap<QueryClient, QueryRefresher>();

/** The refresher of a page with no event socket to follow, as in tests: it may always fetch. */
export function queryRefresherOf(queries: QueryClient): QueryRefresher {
  let refresher = plainRefreshers.get(queries);
  if (refresher === undefined) {
    refresher = createQueryRefresher(queries);
    plainRefreshers.set(queries, refresher);
  }
  return refresher;
}

/** Exact so a change of a background process's links does not fetch every agent's Run history. */
export const LIVE_RUNS = { queryKey: ["runs"], exact: true } as const;

/** A query and all the more specific queries with the same prefix. */
export const queryPrefix = (...queryKey: string[]): QueryFilters => ({ queryKey });

/** A profile change affects rosters, archived agents, detail cards and the usage table. */
export function refreshActorQueries(refresher: QueryRefresher): Promise<void> {
  return refresher.refresh(
    queryPrefix("actors"),
    queryPrefix("me"),
    queryPrefix("manage", "members"),
    queryPrefix("manage", "agents"),
    LIVE_RUNS,
    queryPrefix("runs", "agent"),
    queryPrefix("runs", "workspace-usage"),
  );
}
