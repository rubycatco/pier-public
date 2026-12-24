import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MutableRefObject } from "react";

import { WEB_SOCKET_PATH, type FetchCause } from "@pier/shared/protocol";

import { ApiError, isUnauthenticatedError, type Api } from "../api/client.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import { applyChange, refreshEverything, reopenFailedTimelines } from "../messages/timelineStore.ts";
import { installForegroundResume } from "../pwa/connectivity.ts";
import { createRunActivityUpdates } from "./runActivityUpdates.ts";
import { connectEvents, RESUME_COALESCE_MS, type ChangeEvent, type Liveness } from "./eventSocket.ts";
import { ALL_BUT_TIMELINES, createQueryRefresher } from "./queryRefresh.ts";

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
};

/** Why everything is asked for again: the socket said `ready`, the page came back, or who is signed in was confirmed. */
export type RefreshCause = Extract<FetchCause, "ready" | "resume" | "verified">;

/** Events with the same key in one batch are one: so each Doc a batch names keeps its own (T-700). */
function changeKey(event: ChangeEvent): string {
  if (event.type === "thread:deleted") return `thread:deleted:${event.thread_id}`;
  if ("conversation_id" in event) return `${event.type}:${event.conversation_id}`;
  if (event.type === "doc:updated" && event.doc_ref !== undefined) return `${event.type}:${event.doc_ref}`;
  return event.type;
}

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
  onUnauthenticated(): void;
  onSyncFailed?(what: string, error: unknown): void;
}

export interface LiveSyncController {
  /**
   * Fetches again everything the page shows. With `skipIfInFlight`, while a refresh is running or waiting to retry, only the
   * lists and the conversations whose first read failed are asked for again, joining it (T-1460). False when the
   * page may not fetch now.
   */
  refresh(options?: { readonly skipIfInFlight?: boolean | undefined; readonly cause?: RefreshCause | undefined }): boolean;
  apply(event: ChangeEvent): void;
  setLiveness(liveness: Liveness): void;
  cancelRetries(): void;
  dispose(): void;
}

interface SyncJob {
  readonly key: string;
  event: ChangeEvent | undefined;
  run: () => Promise<void>;
  epoch: number;
  inFlight: boolean;
  rerunAfterFlight: boolean;
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Runs idempotent live-sync fetches with bounded exponential backoff while the
 * page is online, yielding to post-reconnect full refreshes when offline.
 */
export function createLiveSyncController(options: LiveSyncControllerOptions): LiveSyncController {
  const maxRetries = Math.max(0, options.maxRetries ?? LIVE_SYNC_MAX_RETRIES);
  const retryBaseMs = Math.max(10, options.retryBaseMs ?? LIVE_SYNC_RETRY_BASE_MS);
  let socketOffline = false;
  let disposed = false;
  const jobs = new Map<string, SyncJob>();
  /** Events waiting for the end of their batch, one per change key, in the order they first came. */
  let batch: { readonly events: Map<string, ChangeEvent>; readonly timer: ReturnType<typeof setTimeout> } | undefined;

  const canSync = (): boolean => !disposed && !socketOffline && options.shouldSync?.() !== false;
  // A list fetching when an event comes is fetched again once that fetch is done, unless the page went offline,
  // signed out or is confirming who is signed in by then.
  const refresher = createQueryRefresher(options.queries, { canFetch: canSync });
  const activity = createRunActivityUpdates(options.queries);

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
    job.rerunAfterFlight = false;
    jobs.delete(key);
  };

  const dropBatch = (): void => {
    if (batch === undefined) return;
    clearTimeout(batch.timer);
    batch = undefined;
  };

  const cancelRetries = (): void => {
    dropBatch();
    activity.forget();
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
      await job.run();
      if (disposed || jobs.get(job.key) !== job || job.epoch !== epoch) return;
      job.inFlight = false;
      job.failures = 0;
      if (job.rerunAfterFlight && canSync()) {
        job.rerunAfterFlight = false;
        void execute(job);
        return;
      }
      jobs.delete(job.key);
    } catch (error) {
      if (disposed || jobs.get(job.key) !== job || job.epoch !== epoch) return;
      job.inFlight = false;
      job.rerunAfterFlight = false;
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
      const failedEvent = job.event;
      dropJob(job.key);
      report(error);
      options.onSyncFailed?.(syncFailureTitle(failedEvent), error);
    }
  };

  const schedule = (key: string, event: ChangeEvent | undefined, run: () => Promise<void>): void => {
    if (!canSync()) return;
    const existing = jobs.get(key);
    if (existing !== undefined) {
      existing.event = event;
      existing.run = run;
      if (existing.inFlight) {
        existing.rerunAfterFlight = true;
      }
      return;
    }
    const job: SyncJob = {
      key,
      event,
      run,
      epoch: 1,
      inFlight: false,
      rerunAfterFlight: false,
      failures: 0,
      retryTimer: undefined,
    };
    jobs.set(key, job);
    void execute(job);
  };

  /** Applies the events of the batch: what they ask to be fetched again is put together, one fetch a list. */
  const flushBatch = (): void => {
    const events = batch?.events;
    dropBatch();
    if (events === undefined || !canSync()) return;
    for (const [key, event] of events) {
      schedule(key, event, () => withFetchCause(CAUSE_OF_EVENT[event.type], () => applyChange(options.api, options.queries, event, refresher)));
    }
  };

  return {
    refresh(refreshOptions) {
      if (!canSync()) return false;
      activity.forget();
      const cause = refreshOptions?.cause;
      // A reconnect waiting to retry must still check history. A foreground resume only appends new messages.
      if (refreshOptions?.skipIfInFlight === true && jobs.has("refresh")) {
        // The refresh on its way may have read some lists before what changed meanwhile, and the query library no
        // longer reads them again as the page comes back into view (T-1460): ask for them now. One still fetching
        // is fetched once more when it settles. A conversation whose first read failed is opened again, as that
        // refresh does; the others are left to it and to the events, as before.
        void withFetchCause(cause, () =>
          Promise.all([refresher.refresh(ALL_BUT_TIMELINES), reopenFailedTimelines(options.queries)]),
        ).catch(report);
        return true;
      }
      // The waiting events start now, as each would have on its own, and what they fetch joins the full refresh.
      flushBatch();
      for (const [key, job] of jobs) {
        // Resume only appends messages, so keep the single-root read and its retry even on a healthy socket.
        if (cause === "resume" && job.event?.type === "thread:deleted") continue;
        if (key !== "refresh") dropJob(key);
      }
      schedule("refresh", undefined, () => withFetchCause(cause, () => refreshEverything(options.api, options.queries, refresher, cause !== "resume")));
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
      if (batch === undefined) batch = { events: new Map(), timer: setTimeout(flushBatch, LIVE_SYNC_BATCH_MS) };
      batch.events.set(changeKey(event), event);
    },
    setLiveness(liveness) {
      if (disposed) return;
      if (liveness === "offline") {
        socketOffline = true;
        cancelRetries();
      } else if (liveness === "live") {
        socketOffline = false;
      }
    },
    cancelRetries,
    dispose() {
      disposed = true;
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
  onSyncFailed?(what: string, error: unknown): void;
}

/** Keeps what the page shows up to date for as long as the component is mounted. */
/** Follows the server's events, signed in by the page's cookie. */
export function useLiveSync(api: Api, onUnauthenticated: (key?: string) => void, options: LiveSyncOptions = {}): Liveness {
  const queries = useQueryClient();
  const [liveness, setLiveness] = useState<Liveness>("connecting");
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controllerRef = useRef<LiveSyncController | undefined>(undefined);

  useEffect(() => {
    const controller = createLiveSyncController({
      api,
      queries,
      shouldSync: () => optionsRef.current.shouldSync?.() !== false,
      onUnauthenticated,
      onSyncFailed: (what, error) => optionsRef.current.onSyncFailed?.(what, error),
    });
    controllerRef.current = controller;
    let lastRefreshAt = -Infinity;
    const triggerRefresh = (refreshOptions: { readonly skipIfInFlight?: boolean | undefined; readonly cause: RefreshCause }): void => {
      if (controller.refresh(refreshOptions)) {
        lastRefreshAt = Date.now();
      }
    };
    const verifiedRefresh = (): void => triggerRefresh({ cause: "verified" });
    if (optionsRef.current.refreshRef !== undefined) {
      optionsRef.current.refreshRef.current = verifiedRefresh;
    }

    const events = connectEvents({
      sessionKey: api.sessionKey,
      url: `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${WEB_SOCKET_PATH}`,
      onReady: () => {
        triggerRefresh({ cause: "ready" });
      },
      onResumed: () => {
        if (Date.now() - lastRefreshAt < RESUME_COALESCE_MS) return;
        triggerRefresh({ skipIfInFlight: true, cause: "resume" });
      },
      onEvent: (event) => {
        controller.apply(event);
      },
      onLiveness: (next) => {
        controller.setLiveness(next);
        setLiveness(next);
        optionsRef.current.onLivenessChange?.(next);
      },
      onUnauthenticated,
    });
    const stopResume = installForegroundResume(() => events.resume());
    return () => {
      stopResume();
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

  return liveness;
}
