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
 *
 * Each fetch says why on the wire (T-1351): the cause each `refresh` was asked under, `batch` when refreshes under
 * different causes match the same query. The fetch made once the one on its way has settled says `followup.<cause>`
 * when all that asked for it meanwhile had that one cause, and `followup` when they had several or one not known.
 */

import { defaultScheduler, hashKey, notifyManager, QueryCache, QueryClient, type DefaultedQueryObserverOptions, type Query, type QueryFilters } from "@tanstack/react-query";
import type { FetchCause, FirstFetchCause } from "@pier/shared/protocol";
import { ApiError } from "../api/client.ts";
import { currentFetchCause, withFetchCause } from "../api/fetchCause.ts";
import type { Kept } from "../kept/kept.ts";
import { whenStill } from "../scrollHold.ts";
import type { TaskRows } from "./taskRows.ts";

type RefreshFilter = QueryFilters & {
  /** A caller comparing the data before and after this refresh needs the follow-up too. */
  readonly waitForFollowUp?: boolean;
};

export interface QueryRefresher {
  /**
   * Marks the queries matching `filters` stale and fetches those on screen. Resolves once the ones that were
   * not already fetching have been fetched; the follow-up of one that was runs on its own unless asked to wait for it.
   */
  refresh(...filters: RefreshFilter[]): Promise<void>;
}

export interface QueryRefresherOptions {
  /**
   * False while the page is offline, signed out, confirming who is signed in, or hidden for a non-background query:
   * matching idle queries and settling follow-ups are only marked stale (`refetchType: "none"`), and fetch nothing
   * until the page comes back into view or reconnects.
   */
  canFetch?(query: Query): boolean;
}

/** Resolves once `query` is no longer fetching `inFlight`: settled, replaced by a newer fetch, or dropped from the cache. */
export function settled(cache: QueryCache, query: Query, inFlight: Promise<unknown> | undefined): Promise<void> {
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

const startsReads = (cause: FetchCause | undefined): cause is FirstFetchCause =>
  cause !== undefined && cause !== "batch" && !cause.startsWith("followup");

/** A follow-up names the one cause all its askers had; several, or one not known, stay a plain `followup`. */
function followUpCause(causes: ReadonlySet<FetchCause | undefined>): FetchCause {
  const [cause] = causes;
  return causes.size === 1 && startsReads(cause) ? `followup.${cause}` : "followup";
}

/** Queries a `refresh` asked for, and the cause it was asked under. */
interface Asked {
  readonly filters: RefreshFilter;
  readonly cause: FetchCause | undefined;
}

/**
 * The query cache of the page: the query library's own refetches, when the browser comes back online and when the
 * page comes into view, say so on the wire (T-1351). Since T-1460 these are only a query that asks for them itself
 * and a fetch that waited for the network.
 */
export class CausedQueryCache extends QueryCache {
  override onFocus(): void {
    withFetchCause("focus", () => super.onFocus());
  }

  override onOnline(): void {
    withFetchCause("reconnect", () => super.onOnline());
  }
}

/** What the server refused will be refused again; anything else is worth two more tries. */
const retryUnlessRefused = (failures: number, error: unknown): boolean =>
  failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500);

/**
 * How the page's queries behave unless one says otherwise. Not fetched again by the query library when the page
 * comes into view or the browser back online (T-1460): the page's own refresh does that, once the socket has
 * answered (`resume`) or once `/api/me` has confirmed who is signed in (`verified`). With both, each list was
 * fetched twice, and the first time before that check. A query that must be read whenever the page comes into
 * view asks for it (`refetchOnWindowFocus: "always"`).
 */
export const PAGE_QUERY_DEFAULTS = {
  retry: retryUnlessRefused,
  staleTime: 5_000,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/** Queries kept fresh by `/ws/web` events stay fresh until invalidated by an event, a mutation, or a reconnect (T-1743). */
export const LIVE_QUERY_STALE_TIME = Infinity;

/** What waits on the reader and no more (`GET /api/inbox?needs_me=true`): null when it cannot be had. */
export const NEEDS_ME_KEY = ["inbox", "needs me"] as const;
/** The full lists that say it, and what else there is. */
export const WHOLE_NEEDS = [{ queryKey: ["inbox"], exact: true }, { queryKey: ["tasks", "waiting on me"], exact: true }] as const;

/** Whether the server, on this connection, does not know the small read (T-2122): one from before it, put back. */
export const needsMeRefused = (queries: QueryClient): boolean => queries.getQueryData(NEEDS_ME_KEY) === null;

/**
 * What a hidden tab keeps reading (T-1743, T-2122): what the title's count, the badge, the favicon and the harbour chime
 * (which rings only while hidden) need, in one small read; the full lists instead where the server refused it. Every
 * other query is marked stale while hidden and fetched when the tab comes back into view.
 */
export function isBackgroundLiveQuery({ queryKey }: Pick<Query, "queryKey">, refused: boolean): boolean {
  return (refused ? WHOLE_NEEDS : [{ queryKey: NEEDS_ME_KEY }]).some((live) => hashKey(live.queryKey) === hashKey(queryKey));
}

/** Active queries whose data can change without a `/ws/web` event (or on rolling time windows), refreshed on healthy resume (T-1743). */
export const RESUME_FALLBACK_QUERIES: QueryFilters = {
  predicate: ({ queryKey }) => {
    const [root, second, third] = queryKey;
    if (root === "me") return queryKey.length === 1 || (queryKey.length === 2 && second === "email");
    // Channel creation and guide changes emit only `conv:updated` on the server, not `channels:updated`.
    if (root === "channels") return true;
    if (root === "saved" || root === "search") return true;
    if (root === "conversation-context" || root === "agent-mcp") return true;
    if (root === "runs" && (second === "workspace-usage" || second === "agent")) return true;
    if (root === "push-outcomes" && queryKey.length === 1) return true;
    if (root === "memory" && third === "tree") return true;
    // Creating a channel with members emits only `conv:updated`, not `channels:updated` or `actors:updated`.
    if (root === "manage" && (second === "pairing" || second === "agents")) return true;
    return false;
  },
};

/** Non-timeline queries marked stale while hidden or offline, plus active ones whose initial read failed with no data. */
export const DIRTY_OR_FAILED_NON_TIMELINES: QueryFilters = {
  predicate: (query) =>
    query.queryKey[0] !== "timeline" &&
    (query.state.isInvalidated === true ||
      (query.state.data === undefined && query.state.status === "error" && query.state.fetchStatus === "idle")),
};

/**
 * Draws what this browser kept in place of each list still to come. As a placeholder it never enters the cache, so it is
 * fetched as if nothing were there and nobody takes it for the server's answer: `isPlaceholderData` tells it apart.
 * `isPending` and `status` do not, and it goes away when the fetch fails for good.
 */
class PageQueryClient extends QueryClient {
  readonly #kept: Kept | undefined;

  constructor(kept: Kept | undefined) {
    super({ queryCache: new CausedQueryCache(), defaultOptions: { queries: PAGE_QUERY_DEFAULTS } });
    this.#kept = kept;
  }

  override defaultQueryOptions(options: never): never {
    const defaulted = super.defaultQueryOptions(options) as DefaultedQueryObserverOptions;
    const list = defaulted.placeholderData === undefined ? this.#kept?.draw(defaulted.queryHash) : undefined;
    return (list === undefined ? defaulted : { ...defaulted, placeholderData: list }) as never;
  }
}

/** The query client of a signed-in page. What it reads is drawn once the reader has stopped scrolling a list that holds still (T-1916). */
export function createPageQueryClient(kept?: Kept): QueryClient {
  notifyManager.setScheduler((notify) => defaultScheduler(() => whenStill(notify)));
  return new PageQueryClient(kept);
}

/**
 * Updates cached query data in place without resetting its timestamp or clearing an existing `isInvalidated` mark
 * (for example, a dirty mark left by a WS event while hidden before an earlier request settled).
 */
export function patchQueryData<T>(
  queries: QueryClient,
  queryKey: readonly unknown[],
  update: (current: T | undefined) => T | undefined,
): void {
  const query = queries.getQueryCache().find<T>({ queryKey, exact: true });
  if (query === undefined) return;
  const next = update(query.state.data);
  if (next === undefined || next === query.state.data) return;
  const { dataUpdatedAt, isInvalidated } = query.state;
  queries.setQueryData<T>(queryKey, next, { updatedAt: dataUpdatedAt });
  if (isInvalidated) query.invalidate();
}

/** Cause for an immediate refresh round: ignore unknown causes when a single named event asked for the same query. */
function roundCause(causes: ReadonlySet<FetchCause | undefined>): FetchCause | undefined {
  if (causes.size === 1) return [...causes][0];
  let named: FetchCause | undefined;
  let namedCount = 0;
  for (const cause of causes) {
    if (cause === undefined) continue;
    named = cause;
    namedCount += 1;
  }
  return namedCount === 1 ? named : "batch";
}

export function createQueryRefresher(queries: QueryClient, options: QueryRefresherOptions = {}): QueryRefresher {
  const cache = queries.getQueryCache();
  const canFetch = (query: Query): boolean => options.canFetch?.(query) !== false;
  /** Queries waiting for their fetch on its way to settle, to be fetched again then, and the causes that asked meanwhile. */
  const followUps = new Map<Query, { readonly done: Promise<void>; readonly causes: Set<FetchCause | undefined> }>();
  /** What the calls of the current turn asked for, and under which cause, fetched together once the turn is over. */
  let round: { readonly asked: Asked[]; readonly done: Promise<void> } | undefined;

  const followUp = (query: Query, causes: ReadonlySet<FetchCause | undefined>): Promise<void> => {
    const waiting = followUps.get(query);
    if (waiting !== undefined) {
      for (const cause of causes) waiting.causes.add(cause);
      return waiting.done;
    }
    const asked = new Set(causes);
    const inFlight = query.promise;
    const done = settled(cache, query, inFlight).then(async () => {
      followUps.delete(query);
      if (cache.get(query.queryHash) !== query) return;
      // A fetch that began after this was asked for brings the change; the refresh that asks next follows it up.
      if (query.state.fetchStatus !== "idle") return;
      const picked = only(new Set([query]));
      if (!canFetch(query)) {
        await queries.invalidateQueries({ predicate: picked, refetchType: "none" });
        return;
      }
      await withFetchCause(followUpCause(asked), () => queries.invalidateQueries({ predicate: picked }, { cancelRefetch: false }));
    });
    followUps.set(query, { done, causes: asked });
    return done;
  };

  const run = async (asked: readonly Asked[]): Promise<void> => {
    const matched = new Map<Query, Set<FetchCause | undefined>>();
    const waitFor = new Set<Query>();
    for (const { filters, cause } of asked) {
      for (const query of cache.findAll(filters)) {
        if (filters.waitForFollowUp) waitFor.add(query);
        const causes = matched.get(query) ?? new Set();
        causes.add(cause);
        matched.set(query, causes);
      }
    }
    const now = new Map<FetchCause | undefined, Set<Query>>();
    const deferred = new Set<Query>();
    const pending: Promise<void>[] = [];
    for (const [query, causes] of matched) {
      if (followUps.has(query) || query.state.fetchStatus !== "idle") {
        const next = followUp(query, causes);
        if (waitFor.has(query) && canFetch(query)) pending.push(next);
        continue;
      }
      if (!canFetch(query)) {
        deferred.add(query);
        continue;
      }
      const cause = roundCause(causes);
      const picked = now.get(cause) ?? new Set();
      picked.add(query);
      now.set(cause, picked);
    }
    if (deferred.size > 0) pending.push(queries.invalidateQueries({ predicate: only(deferred), refetchType: "none" }));
    for (const [cause, picked] of now) pending.push(withFetchCause(cause, () => queries.invalidateQueries({ predicate: only(picked) })));
    await Promise.all(pending);
  };

  return {
    refresh(...filters) {
      if (round === undefined) {
        // Whatever else is asked for in this turn joins in before anything is fetched.
        const asked: Asked[] = [];
        const done = Promise.resolve().then(() => {
          round = undefined;
          return run(asked);
        });
        round = { asked, done };
      }
      const cause = currentFetchCause();
      round.asked.push(...filters.map((each) => ({ filters: each, cause })));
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

/** Every query but the open conversations' timelines, which catch up by their own reads (`catchUpOpenTimelines`). */
export const ALL_BUT_TIMELINES: QueryFilters = { predicate: (query) => query.queryKey[0] !== "timeline" };

/** A query and all the more specific queries with the same prefix. */
export const queryPrefix = (...queryKey: string[]): QueryFilters => ({ queryKey });

/** Stands in for `taskRows.ts` where that is not loaded: any Task named has every list of Tasks read again. */
export const wholeTasks = (refresher: QueryRefresher): TaskRows => ({
  async read(refs) {
    if (refs.length > 0) await refresher.refresh(queryPrefix("tasks"));
    return true;
  },
  flush: () => undefined,
  forget: () => undefined,
});

/** A DM's id arrives with its first preview. During that fetch we do not know yet which one changed. */
export const mobilePreviewQuery = (id: string): QueryFilters => ({
  queryKey: ["mobile-preview"],
  predicate: ({ queryKey: [, target], state }) => {
    if (target === id) return true;
    if (typeof target !== "string" || !target.startsWith("@")) return false;
    const preview = state.data as { id: string } | undefined;
    return preview === undefined || preview.id === id;
  },
});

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
