import { useQueryClient, type Query, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";

import { WEB_SOCKET_PATH, type FetchCause, type RunsResponse } from "@pier/shared/protocol";

import { ApiError, isUnauthenticatedError, type Api } from "../api/client.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import {
  applyChange,
  applyDeferredTimelineEvent,
  isTimelineChangeEvent,
  refreshEverything,
  reopenFailedTimelines,
  type ApplyChangeOptions,
} from "../messages/timelineStore.ts";
import { installForegroundResume } from "../pwa/connectivity.ts";
import { liveTasks } from "../ui/LazyPanels.tsx";
import { addChange, bothChanges, changeKey } from "./changeEvents.ts";
import { createRunActivityUpdates } from "./runActivityUpdates.ts";
import { connectEvents, RESUME_COALESCE_MS, type ChangeEvent, type Liveness } from "./eventSocket.ts";
import { createInitialSyncGate } from "./initialSyncGate.ts";
import {
  createQueryRefresher,
  DIRTY_OR_FAILED_NON_TIMELINES,
  isBackgroundLiveQuery,
  LIVE_RUNS,
  NEEDS_ME_KEY,
  needsMeRefused,
  RESUME_FALLBACK_QUERIES,
  wholeTasks,
} from "./queryRefresh.ts";
import type { createTaskRows } from "./taskRows.ts";

export const LIVE_SYNC_MAX_RETRIES = 2;
export const LIVE_SYNC_RETRY_BASE_MS = 1_000;
/**
 * Events that arrive within this long of the first one are applied together (T-501, D-72 A2): one change to a Task
 * comes as `task:updated` and, a database query later, `conv:updated` for its workroom, and each used to fetch the same
 * lists again. Counted from the first event, so a stream of events postpones none by more than this.
 */
export const LIVE_SYNC_BATCH_MS = 50;

const report = (error: unknown): void => console.error("Fetching what changed failed:", error);

/** Server 4xx refusals (other than 408 and 429) will be refused again; transient network and 5xx failures are retried. */
export const isRetryableSyncError = (error: unknown): boolean =>
  !(
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );

function syncFailureTitle(event: ChangeEvent | undefined): string {
  if (event?.type === "conv:receipts") return "Could not update read receipts";
  return "Could not load new messages";
}

/** What the reads an event starts say on the wire (T-1351). */
const CAUSE_OF_EVENT: Record<ChangeEvent["type"], FetchCause> = {
  "task:updated": "task",
  "conv:updated": "conv",
  "conv:receipts": "receipts",
  "channel:renamed": "renamed",
  "thread:deleted": "conv",
  "run:status": "run",
  "doc:updated": "doc",
  "actors:updated": "actors",
  "channels:updated": "channels",
  "inbox:updated": "inbox",
  "trace:new": "trace",
  "github:updated": "github",
};

/** Why everything is asked for again: the socket said `ready`, the page came back, or who is signed in was confirmed. */
export type RefreshCause = Extract<FetchCause, "ready" | "resume" | "verified">;

export interface LiveSyncControllerOptions {
  readonly api: Api;
  readonly queries: QueryClient;
  readonly maxRetries?: number | undefined;
  readonly retryBaseMs?: number | undefined;
  /**
   * Return false when the page is offline or re-verifying `/api/me` after an
   * outage so queries are neither fetched nor retried until reconnect refreshes everything.
   */
  shouldSync?(): boolean;
  /** False while the tab is hidden: only background-live queries fetch; others and timelines defer until visible (T-1743). */
  isVisible?(): boolean;
  /** True while the Board (which shows `background[].origin.tasks`) is mounted. */
  isBoardVisible?(): boolean;
  onUnauthenticated(): void;
  onSyncFailed?(what: string, error: unknown): void;
}

export interface LiveSyncController {
  /**
   * Fetches again what the page shows. On a healthy foreground `resume`, refreshes only dirty/failed queries,
   * non-WS fallback queries (unless `dirtyOnly`), failed timelines, and timeline events deferred while hidden (T-1743).
   * On `ready`/`verified`, refreshes everything with history recheck. False when the page may not fetch now.
   */
  refresh(options?: {
    readonly skipIfInFlight?: boolean | undefined;
    readonly cause?: RefreshCause | undefined;
    readonly dirtyOnly?: boolean | undefined;
  }): boolean;
  apply(event: ChangeEvent): void;
  /** Coalesces post-mutation invalidations with the live-sync batch; marks dirty without fetching when offline/unverified. */
  invalidateAfterMutation(...filters: QueryFilters[]): Promise<void>;
  /** Refreshes `LIVE_RUNS` once on Board mount if a `task:updated` occurred off-Board while background processes existed. */
  flushBackgroundLinksIfDirty(): void;
  setLiveness(liveness: Liveness): void;
  /** From now on, reads of a Task that an event names only its row (`taskRows.ts`); before, every list of Tasks. */
  readRowsWith(create: typeof createTaskRows): void;
  cancelRetries(): void;
  dispose(): void;
}

/** Reads what an event asks for; the whole refresh has none. */
type RunJob = (event: ChangeEvent) => Promise<void>;
interface JobWork {
  readonly event: ChangeEvent | undefined;
  readonly run: RunJob;
}

interface SyncJob {
  readonly key: string;
  work: JobWork;
  /** What came while `work` was in flight. On its own once that is done; with it when it failed, to try both again. */
  next: JobWork | undefined;
  epoch: number;
  inFlight: boolean;
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

interface PendingBatch {
  readonly events: Map<string, ChangeEvent>;
  readonly mutations: QueryFilters[];
  readonly waiters: (() => void)[];
  readonly timer: ReturnType<typeof setTimeout>;
}

const bothWorks = (before: JobWork | undefined, { event, run }: JobWork): JobWork => ({
  event: event === undefined ? undefined : bothChanges(before?.event, event),
  run,
});

const resolveAll = (waiters: readonly (() => void)[]): void => {
  for (const resolve of waiters) resolve();
};

/**
 * Runs idempotent live-sync fetches with bounded exponential backoff while the
 * page is online, yielding to post-reconnect full refreshes when offline and
 * deferring non-attention refreshes while the tab is hidden.
 */
export function createLiveSyncController(options: LiveSyncControllerOptions): LiveSyncController {
  const maxRetries = Math.max(0, options.maxRetries ?? LIVE_SYNC_MAX_RETRIES);
  const retryBaseMs = Math.max(10, options.retryBaseMs ?? LIVE_SYNC_RETRY_BASE_MS);
  let socketOffline = false;
  let disposed = false;
  let needsFullResume = false;
  let backgroundLinksDirty = false;
  const jobs = new Map<string, SyncJob>();
  /** Timeline/receipt/deletion events deferred while hidden or whose retries exhausted while online. */
  const deferredTimelines = new Map<string, ChangeEvent>();
  /** Events and mutation invalidations waiting for the end of their batch. */
  let batch: PendingBatch | undefined;

  const canSync = (): boolean => !disposed && !socketOffline && options.shouldSync?.() !== false;
  const isHidden = (): boolean => options.isVisible?.() === false;
  const canFetchQuery = (query: Query): boolean => canSync() && (!isHidden() || isBackgroundLiveQuery(query, needsMeRefused(options.queries)));
  // A list fetching when an event comes is fetched again once that fetch is done, unless the page went offline,
  // signed out, is confirming who is signed in, or is hidden for a non-background query (in which case it is marked
  // stale after settling, so returning to the foreground catches it up).
  const refresher = createQueryRefresher(options.queries, { canFetch: canFetchQuery });
  const activity = createRunActivityUpdates(options.queries);
  let taskRows = wholeTasks(refresher);

  const applyOptions = (): ApplyChangeOptions => ({
    taskRows,
    deferTimelines: isHidden(),
    onDeferTimeline: (event) => deferredTimelines.set(changeKey(event), event),
    isBoardVisible: options.isBoardVisible,
    onBackgroundLinksDirty: () => {
      backgroundLinksDirty = true;
    },
  });

  const clearJobTimer = (job: SyncJob): void => {
    if (job.retryTimer !== undefined) {
      clearTimeout(job.retryTimer);
      job.retryTimer = undefined;
    }
  };

  const dropJob = (key: string): void => {
    const job = jobs.get(key);
    if (job === undefined) return;
    clearJobTimer(job);
    job.epoch += 1;
    job.inFlight = false;
    job.next = undefined;
    jobs.delete(key);
  };

  const dropBatch = (): void => {
    const current = batch;
    if (current === undefined) return;
    clearTimeout(current.timer);
    batch = undefined;
    if (!disposed && current.mutations.length > 0) {
      // Offline or unverified: `canFetchQuery` is false so `refresher` only marks queries dirty (zero HTTP).
      void refresher.refresh(...current.mutations).catch(report).finally(() => resolveAll(current.waiters));
      return;
    }
    resolveAll(current.waiters);
  };

  const cancelRetries = (): void => {
    dropBatch();
    activity.forget();
    taskRows.forget();
    for (const key of jobs.keys()) dropJob(key);
  };

  const execute = async (job: SyncJob): Promise<void> => {
    if (!canSync() || jobs.get(job.key) !== job) {
      dropJob(job.key);
      return;
    }
    clearJobTimer(job);
    job.inFlight = true;
    const epoch = job.epoch;
    try {
      await job.work.run(job.work.event as ChangeEvent);
      if (disposed || jobs.get(job.key) !== job || job.epoch !== epoch) return;
      job.inFlight = false;
      job.failures = 0;
      if (job.next !== undefined && canSync()) {
        job.work = job.next;
        job.next = undefined;
        void execute(job);
        return;
      }
      jobs.delete(job.key);
    } catch (error) {
      if (disposed || jobs.get(job.key) !== job || job.epoch !== epoch) return;
      job.inFlight = false;
      if (job.next !== undefined) job.work = bothWorks(job.work, job.next);
      job.next = undefined;
      if (isUnauthenticatedError(error)) {
        cancelRetries();
        options.onUnauthenticated();
        return;
      }
      if (!canSync()) {
        dropJob(job.key);
        return;
      }
      if (isRetryableSyncError(error) && job.failures < maxRetries) {
        const delayMs = retryBaseMs * 2 ** job.failures;
        job.failures += 1;
        job.retryTimer = setTimeout(() => {
          job.retryTimer = undefined;
          if (disposed || jobs.get(job.key) !== job || job.epoch !== epoch) return;
          if (!canSync()) {
            dropJob(job.key);
            return;
          }
          void execute(job);
        }, delayMs);
        return;
      }
      const failedEvent = job.work.event;
      const failedKey = job.key;
      dropJob(job.key);
      // Remember exhausted jobs so the next foreground resume retries them without waiting for a disconnect.
      if (failedKey === "refresh") {
        needsFullResume = true;
      } else if (failedEvent !== undefined && isTimelineChangeEvent(failedEvent)) {
        deferredTimelines.set(changeKey(failedEvent), failedEvent);
      }
      report(error);
      options.onSyncFailed?.(syncFailureTitle(failedEvent), error);
    }
  };

  const schedule = (key: string, event: ChangeEvent | undefined, run: RunJob): void => {
    if (!canSync()) return;
    const existing = jobs.get(key);
    if (existing !== undefined) {
      if (existing.inFlight) existing.next = bothWorks(existing.next, { event, run });
      else existing.work = bothWorks(existing.work, { event, run });
      return;
    }
    const job: SyncJob = { key, work: { event, run }, next: undefined, epoch: 1, inFlight: false, failures: 0, retryTimer: undefined };
    jobs.set(key, job);
    void execute(job);
  };

  const ensureBatch = (): PendingBatch => {
    if (batch === undefined) {
      batch = { events: new Map(), mutations: [], waiters: [], timer: setTimeout(flushBatch, LIVE_SYNC_BATCH_MS) };
    }
    return batch;
  };

  /** Applies the events and post-mutation invalidations of the batch together, one fetch per query. */
  const flushBatch = (): void => {
    const current = batch;
    if (current === undefined) return;
    clearTimeout(current.timer);
    batch = undefined;
    if (disposed) {
      resolveAll(current.waiters);
      return;
    }
    if (!canSync()) {
      if (current.mutations.length > 0) {
        void refresher.refresh(...current.mutations).catch(report).finally(() => resolveAll(current.waiters));
        return;
      }
      resolveAll(current.waiters);
      return;
    }
    for (const [key, event] of current.events) {
      // Read live visibility when the job actually runs (including what follows one in flight, and retries), never from batch time.
      schedule(key, event, (each) =>
        withFetchCause(CAUSE_OF_EVENT[each.type], () => applyChange(options.api, options.queries, each, refresher, applyOptions())),
      );
    }
    if (current.mutations.length > 0) {
      void refresher
        .refresh(...current.mutations.map((filter) => ({ ...filter, waitForFollowUp: true })))
        .catch(report)
        .finally(() => resolveAll(current.waiters));
      return;
    }
    resolveAll(current.waiters);
  };

  const drainDeferredTimelines = (cause: FetchCause): void => {
    if (deferredTimelines.size === 0 || isHidden()) return;
    const pending = [...deferredTimelines.entries()];
    deferredTimelines.clear();
    for (const [key, event] of pending) {
      schedule(key, event, (each) => {
        if (isHidden()) {
          deferredTimelines.set(key, each);
          return Promise.resolve();
        }
        return withFetchCause(cause, () => applyDeferredTimelineEvent(options.api, options.queries, each, refresher));
      });
    }
  };

  return {
    refresh(refreshOptions) {
      if (!canSync()) return false;
      const cause = refreshOptions?.cause;
      if (cause === "resume") {
        flushBatch();
        if (needsFullResume) {
          activity.forget();
          taskRows.forget();
          needsFullResume = false;
          deferredTimelines.clear();
          backgroundLinksDirty = false;
          for (const key of jobs.keys()) {
            if (key !== "refresh") dropJob(key);
          }
          schedule("refresh", undefined, () => withFetchCause("resume", () => refreshEverything(options.api, options.queries, refresher, true)));
          return true;
        }
        if (options.queries.getQueryCache().find(LIVE_RUNS)?.state.isInvalidated === true) {
          activity.forget();
        }
        const filters = refreshOptions?.dirtyOnly === true
          ? [DIRTY_OR_FAILED_NON_TIMELINES]
          : [DIRTY_OR_FAILED_NON_TIMELINES, RESUME_FALLBACK_QUERIES];
        void withFetchCause("resume", () => {
          taskRows.flush();
          return Promise.all([refresher.refresh(...filters), reopenFailedTimelines(options.queries)]);
        }).catch(report);
        drainDeferredTimelines("resume");
        return true;
      }
      // Reconnect / verified full refresh covers everything.
      activity.forget();
      flushBatch();
      taskRows.forget();
      // Another server may answer now: the hidden tab's small read is tried again.
      if (needsMeRefused(options.queries)) void options.queries.resetQueries({ queryKey: NEEDS_ME_KEY, exact: true });
      needsFullResume = false;
      deferredTimelines.clear();
      backgroundLinksDirty = false;
      for (const key of jobs.keys()) {
        if (key !== "refresh") dropJob(key);
      }
      schedule("refresh", undefined, () => withFetchCause(cause, () => refreshEverything(options.api, options.queries, refresher, true)));
      return true;
    },
    apply(event) {
      if (!canSync()) return;
      if (event.type === "run:status") {
        // Shown at once and apart from the batch, so that it neither starts a read nor takes the place of an event
        // that does. The read such an event starts brings what every Run is doing by then (T-1742).
        if (event.activity !== undefined) return activity.show(event.activity);
        activity.forget();
      }
      addChange(ensureBatch().events, event);
    },
    invalidateAfterMutation(...filters) {
      if (disposed || filters.length === 0) return Promise.resolve();
      if (!canSync()) {
        // Offline or verifying `/api/me`: never bypass `canFetch`; only mark dirty for post-reconnect refresh.
        return refresher.refresh(...filters).catch(report);
      }
      const current = ensureBatch();
      current.mutations.push(...filters);
      return new Promise<void>((resolve) => {
        current.waiters.push(resolve);
      });
    },
    flushBackgroundLinksIfDirty() {
      if (!backgroundLinksDirty || !canSync() || isHidden()) return;
      backgroundLinksDirty = false;
      const live = options.queries.getQueryState<RunsResponse>(LIVE_RUNS.queryKey);
      if ((live?.data?.background?.length ?? 0) > 0 || live?.fetchStatus === "fetching") {
        void refresher.refresh(LIVE_RUNS).catch(report);
      }
    },
    setLiveness(liveness) {
      if (disposed) return;
      if (liveness === "offline") {
        socketOffline = true;
        deferredTimelines.clear();
        cancelRetries();
      } else if (liveness === "live") {
        socketOffline = false;
      }
    },
    readRowsWith(create) {
      taskRows = create(options.api, options.queries, refresher, () => canSync() && !isHidden());
    },
    cancelRetries,
    dispose() {
      disposed = true;
      deferredTimelines.clear();
      cancelRetries();
    },
  };
}

export interface LiveSyncOptions {
  /**
   * Return false when the session is re-verifying `/api/me` after an outage so
   * queries are not fetched before the actor identity is confirmed.
   */
  shouldSync?(): boolean;
  /** Cancels pending catch-up retry timers immediately when the workspace enters offline mode. */
  readonly offline?: boolean | undefined;
  /** Receives the active `refresh()` trigger while mounted so post-outage `/api/me` verification shares bounded retry. */
  readonly refreshRef?: MutableRefObject<(() => void) | undefined> | undefined;
  onLivenessChange?(liveness: Liveness): void;
  /** What `initialSyncReady` says, at the moment it does and not once the page has drawn it. May be said again. */
  onInitialSyncReady?(): void;
  onSyncFailed?(what: string, error: unknown): void;
}

export interface LiveSyncHandle {
  readonly liveness: Liveness;
  /** One-way latch: true once the first `ready` arrived, went offline, or hit `INITIAL_WS_WAIT_MS`. */
  readonly initialSyncReady: boolean;
  readonly invalidateAfterMutation: (...filters: QueryFilters[]) => Promise<void>;
  readonly setBoardVisible: (visible: boolean) => void;
}

/** Keeps what the page shows up to date for as long as the component is mounted. */
export function useLiveSync(api: Api, onUnauthenticated: (key?: string) => void, options: LiveSyncOptions = {}): LiveSyncHandle {
  const queries = useQueryClient();
  const [liveness, setLiveness] = useState<Liveness>("connecting");
  const [initialSyncReady, setInitialSyncReady] = useState(() => options.offline === true);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controllerRef = useRef<LiveSyncController | undefined>(undefined);
  const boardVisibleRef = useRef(false);
  const initialSyncReadyRef = useRef(initialSyncReady);
  initialSyncReadyRef.current = initialSyncReady;

  const invalidateAfterMutation = useCallback(
    (...filters: QueryFilters[]): Promise<void> => {
      const controller = controllerRef.current;
      if (controller !== undefined) return controller.invalidateAfterMutation(...filters);
      const refetchType = optionsRef.current.shouldSync?.() === false ? "none" : "active";
      return Promise.all(filters.map((filter) => queries.invalidateQueries({ ...filter, refetchType }))).then(() => undefined);
    },
    [queries],
  );

  const setBoardVisible = useCallback((visible: boolean): void => {
    boardVisibleRef.current = visible;
    if (visible) controllerRef.current?.flushBackgroundLinksIfDirty();
  }, []);

  useEffect(() => {
    const controller = createLiveSyncController({
      api,
      queries,
      shouldSync: () => optionsRef.current.shouldSync?.() !== false,
      isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
      isBoardVisible: () => boardVisibleRef.current,
      onUnauthenticated,
      onSyncFailed: (what, error) => optionsRef.current.onSyncFailed?.(what, error),
    });
    controllerRef.current = controller;
    // Not in the first load (T-1603). Until it is here, or where it cannot be loaded, every list of Tasks is read again.
    void liveTasks.load().then(({ createTaskRows }) => controller.readRowsWith(createTaskRows), () => undefined);
    let lastRefreshAt = -Infinity;
    const triggerRefresh = (refreshOptions: {
      readonly skipIfInFlight?: boolean | undefined;
      readonly cause: RefreshCause;
      readonly dirtyOnly?: boolean | undefined;
    }): void => {
      if (controller.refresh(refreshOptions) && refreshOptions.dirtyOnly !== true) {
        lastRefreshAt = Date.now();
      }
    };
    const verifiedRefresh = (): void => triggerRefresh({ cause: "verified" });
    if (optionsRef.current.refreshRef !== undefined) {
      optionsRef.current.refreshRef.current = verifiedRefresh;
    }

    const gate = createInitialSyncGate({
      initiallyReleased: initialSyncReadyRef.current || optionsRef.current.offline === true,
      onRelease: () => {
        initialSyncReadyRef.current = true;
        setInitialSyncReady(true);
        optionsRef.current.onInitialSyncReady?.();
      },
    });
    if (gate.released) optionsRef.current.onInitialSyncReady?.();

    const events = connectEvents({
      sessionKey: api.sessionKey,
      url: `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${WEB_SOCKET_PATH}`,
      onReady: () => {
        if (gate.onReady()) {
          triggerRefresh({ cause: "ready" });
        } else {
          lastRefreshAt = Date.now();
        }
      },
      onResumed: () => {
        if (Date.now() - lastRefreshAt < RESUME_COALESCE_MS) {
          controller.refresh({ skipIfInFlight: true, cause: "resume", dirtyOnly: true });
          return;
        }
        triggerRefresh({ skipIfInFlight: true, cause: "resume" });
      },
      onEvent: (event) => {
        controller.apply(event);
      },
      onLiveness: (next) => {
        controller.setLiveness(next);
        gate.onLiveness(next);
        setLiveness(next);
        optionsRef.current.onLivenessChange?.(next);
      },
      onUnauthenticated,
    });
    const stopResume = installForegroundResume(() => {
      const outcome = events.resume();
      // Within the 1s coalesce window the socket was just proved live: still flush anything deferred while hidden.
      if (outcome === "fresh") {
        controller.refresh({ skipIfInFlight: true, cause: "resume", dirtyOnly: true });
      }
    });
    return () => {
      stopResume();
      gate.dispose();
      if (optionsRef.current.refreshRef?.current === verifiedRefresh) {
        optionsRef.current.refreshRef.current = undefined;
      }
      if (controllerRef.current === controller) {
        controllerRef.current = undefined;
      }
      controller.dispose();
      events.close();
    };
  }, [api, queries, onUnauthenticated]);

  useEffect(() => {
    if (options.offline === true) controllerRef.current?.cancelRetries();
  }, [options.offline]);

  return { liveness, initialSyncReady, invalidateAfterMutation, setBoardVisible };
}
