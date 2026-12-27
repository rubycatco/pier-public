/**
 * Connectivity and post-outage identity verification for signed-in sessions.
 *
 * When a browser loses connectivity (`navigator.onLine === false`, WebSocket
 * `liveness === "offline"`, or an HTTP request fails with status 0), sending is
 * disabled immediately while local drafts remain editable. Before re-enabling
 * server writes after connectivity returns (including on `/ws/web` `ready`,
 * which carries no `actor.id`), `/api/me` must confirm that the active cookie
 * still belongs to the same `actor.id` — preventing a revoked session or an
 * account switch in another tab from sending one person's draft as another.
 */

import type { MeResponse } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import type { Liveness } from "../sync/eventSocket.ts";

type Actor = MeResponse["actor"];

export const isTransientServerError = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504);

export interface ForegroundResumeWindowLike {
  addEventListener(type: "online" | "pageshow", listener: () => void): void;
  removeEventListener(type: "online" | "pageshow", listener: () => void): void;
}

export interface ForegroundResumeDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/**
 * Runs `onResume` when a visible page returns to the foreground (`visibilitychange`,
 * `pageshow`) or regains network (`online`), coalescing back-to-back events from the
 * same resume burst into a single leading-edge call.
 */
export function installForegroundResume(
  onResume: () => void,
  win: ForegroundResumeWindowLike = window,
  doc: ForegroundResumeDocumentLike = document,
): () => void {
  let burstActive = false;
  let disposed = false;
  const trigger = (): void => {
    if (disposed || doc.visibilityState !== "visible" || burstActive) return;
    burstActive = true;
    queueMicrotask(() => {
      burstActive = false;
    });
    onResume();
  };
  doc.addEventListener("visibilitychange", trigger);
  win.addEventListener("pageshow", trigger);
  win.addEventListener("online", trigger);
  return () => {
    disposed = true;
    doc.removeEventListener("visibilitychange", trigger);
    win.removeEventListener("pageshow", trigger);
    win.removeEventListener("online", trigger);
  };
}

export interface ConnectivitySnapshot {
  readonly offline: boolean;
  readonly canSend: boolean;
}

const ONLINE_SNAPSHOT: ConnectivitySnapshot = { offline: false, canSend: true };
const OFFLINE_SNAPSHOT: ConnectivitySnapshot = { offline: true, canSend: false };
/** Drawn from what this browser kept, with the first `/api/me` still to answer: nothing says the server is gone. */
const CONFIRMING_SNAPSHOT: ConnectivitySnapshot = { offline: false, canSend: false };

export interface ConnectivityControllerOptions {
  readonly expectedActorId: string;
  readonly initialBrowserOnline?: boolean | undefined;
  /** The page stands before the server said who is signed in (`kept/opening.ts`): `verifyNow` asks for the first time. */
  readonly unconfirmed?: boolean | undefined;
  readonly retryBaseMs?: number | undefined;
  readonly retryMaxMs?: number | undefined;
  fetchMe(): Promise<Actor>;
  onVerified?(actor: Actor): void;
  onActorChanged(actor: Actor): void;
  onUnauthenticated(): void;
}

export interface ConnectivityController {
  getSnapshot(): ConnectivitySnapshot;
  subscribe(listener: () => void): () => void;
  setBrowserOnline(online: boolean): void;
  setLiveness(liveness: Liveness): void;
  markServerUnreachable(): void;
  verifyNow(): Promise<void>;
  dispose(): void;
}

export function createConnectivityController(options: ConnectivityControllerOptions): ConnectivityController {
  const retryBaseMs = Math.max(10, options.retryBaseMs ?? 1_000);
  const retryMaxMs = Math.max(retryBaseMs, options.retryMaxMs ?? 15_000);
  let browserOnline = options.initialBrowserOnline ?? true;
  let socketOffline = false;
  /** Until the first `/api/me` answered or failed. */
  let confirming = options.unconfirmed === true;
  let needsIdentityVerify = !browserOnline || confirming;
  let outageEpoch = 0;
  let verifyingEpoch: number | undefined;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const listeners = new Set<() => void>();

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const computeSnapshot = (): ConnectivitySnapshot =>
    disposed || !browserOnline || socketOffline ? OFFLINE_SNAPSHOT
    : !needsIdentityVerify ? ONLINE_SNAPSHOT
    : confirming ? CONFIRMING_SNAPSHOT : OFFLINE_SNAPSHOT;

  let snapshot = computeSnapshot();

  const emitIfChanged = (): void => {
    const next = computeSnapshot();
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const enterOutage = (markSocketOffline: boolean): void => {
    if (disposed) return;
    clearRetryTimer();
    retryAttempt = 0;
    if (markSocketOffline) socketOffline = true;
    needsIdentityVerify = true;
    confirming = false;
    outageEpoch += 1;
    verifyingEpoch = undefined;
    emitIfChanged();
  };

  const scheduleRetry = (epoch: number): void => {
    clearRetryTimer();
    if (disposed || !needsIdentityVerify || !browserOnline || socketOffline || epoch !== outageEpoch) return;
    const delayMs = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(retryAttempt, 6));
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!disposed && epoch === outageEpoch) void verifyNow();
    }, delayMs);
  };

  const verifyNow = async (): Promise<void> => {
    if (disposed || !needsIdentityVerify || !browserOnline || socketOffline) return;
    if (verifyingEpoch === outageEpoch) return;
    clearRetryTimer();
    const epoch = outageEpoch;
    verifyingEpoch = epoch;
    try {
      const actor = await options.fetchMe();
      if (disposed || epoch !== outageEpoch) return;
      if (actor.id !== options.expectedActorId) {
        clearRetryTimer();
        disposed = true;
        emitIfChanged();
        options.onActorChanged(actor);
        return;
      }
      retryAttempt = 0;
      confirming = false;
      needsIdentityVerify = false;
      verifyingEpoch = undefined;
      emitIfChanged();
      options.onVerified?.(actor);
    } catch (error) {
      if (disposed || epoch !== outageEpoch) return;
      verifyingEpoch = undefined;
      if (error instanceof ApiError && error.code === "UNAUTHENTICATED") {
        clearRetryTimer();
        disposed = true;
        emitIfChanged();
        options.onUnauthenticated();
        return;
      }
      // Transient failure while online/live: keep writes blocked and retry with bounded exponential backoff.
      confirming = false;
      emitIfChanged();
      scheduleRetry(epoch);
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setBrowserOnline(online) {
      if (disposed || online === browserOnline) return;
      browserOnline = online;
      if (!online) {
        enterOutage(false);
      } else {
        emitIfChanged();
        void verifyNow();
      }
    },
    setLiveness(liveness) {
      if (disposed) return;
      if (liveness === "offline") {
        enterOutage(true);
        return;
      }
      if (liveness === "live") {
        socketOffline = false;
        emitIfChanged();
        if (needsIdentityVerify) void verifyNow();
      }
      // `connecting` intentionally keeps `socketOffline` / `needsIdentityVerify` latched so Send never flickers.
    },
    markServerUnreachable() {
      if (disposed) return;
      // Preserve an active verification or backoff timer so back-to-back request failures neither spawn parallel `/api/me` checks nor reset backoff.
      if (!needsIdentityVerify) {
        enterOutage(false);
      }
      if (retryTimer === undefined) {
        void verifyNow();
      }
    },
    verifyNow,
    dispose() {
      clearRetryTimer();
      disposed = true;
      listeners.clear();
    },
  };
}
