import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MutableRefObject } from "react";

import { WEB_SOCKET_PATH } from "@pier/shared/protocol";

import { ApiError, isUnauthenticatedError, type Api } from "../api/client.ts";
import { applyChange, refreshEverything } from "../messages/timelineStore.ts";
import { installForegroundResume } from "../pwa/connectivity.ts";
import { connectEvents, RESUME_COALESCE_MS, type ChangeEvent, type Liveness } from "./eventSocket.ts";

export const LIVE_SYNC_MAX_RETRIES = 2;
export const LIVE_SYNC_RETRY_BASE_MS = 1_000;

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

function changeKey(event: ChangeEvent): string {
  return "conversation_id" in event ? `${event.type}:${event.conversation_id}` : event.type;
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
  refresh(options?: { readonly skipIfInFlight?: boolean | undefined }): boolean;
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

  const canSync = (): boolean => !disposed && !socketOffline && options.shouldSync?.() !== false;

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

  const cancelRetries = (): void => {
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

  return {
    refresh(refreshOptions) {
      if (!canSync()) return false;
      if (refreshOptions?.skipIfInFlight === true && jobs.get("refresh")?.inFlight === true) return false;
      for (const key of jobs.keys()) {
        if (key !== "refresh") dropJob(key);
      }
      schedule("refresh", undefined, () => refreshEverything(options.api, options.queries));
      return true;
    },
    apply(event) {
      schedule(changeKey(event), event, () => applyChange(options.api, options.queries, event));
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
export function useLiveSync(api: Api, onUnauthenticated: () => void, options: LiveSyncOptions = {}): Liveness {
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
    const triggerRefresh = (refreshOptions?: { readonly skipIfInFlight?: boolean | undefined }): void => {
      if (controller.refresh(refreshOptions)) {
        lastRefreshAt = Date.now();
      }
    };
    if (optionsRef.current.refreshRef !== undefined) {
      optionsRef.current.refreshRef.current = triggerRefresh;
    }

    const events = connectEvents({
      url: `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${WEB_SOCKET_PATH}`,
      onReady: () => {
        triggerRefresh();
      },
      onResumed: () => {
        if (Date.now() - lastRefreshAt < RESUME_COALESCE_MS) return;
        triggerRefresh({ skipIfInFlight: true });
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
      if (optionsRef.current.refreshRef?.current === triggerRefresh) {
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
