/**
 * Waits briefly for the first `/ws/web` `ready` frame before mounting Workspace data queries (T-1743).
 *
 * When the socket subscribes before the first HTTP reads start, there is no mount-to-subscribe gap and the initial
 * `ready` does not need a duplicate full refresh. Once released (by `ready`, going offline, or the grace cap), the
 * latch never resets so later disconnects never unmount open editors, and any `ready` after an early release still
 * runs a full catch-up refresh.
 */

import type { Liveness } from "./eventSocket.ts";

/** Maximum time a cold load waits for the first `ready` before mounting the workspace anyway. */
export const INITIAL_WS_WAIT_MS = 500;
/** It is waited in steps. A page busy drawing what it kept hears no socket, and all that time counts as one of them. */
const STEP_MS = 100;

export interface InitialSyncGateOptions {
  readonly timeoutMs?: number | undefined;
  readonly initiallyReleased?: boolean | undefined;
  onRelease(): void;
}

export interface InitialSyncGate {
  readonly released: boolean;
  /** Returns true when the caller must run a full refresh for this `ready` frame. */
  onReady(): boolean;
  onLiveness(liveness: Liveness): void;
  dispose(): void;
}

export function createInitialSyncGate(options: InitialSyncGateOptions): InitialSyncGate {
  const timeoutMs = Math.max(0, options.timeoutMs ?? INITIAL_WS_WAIT_MS);
  let released = options.initiallyReleased === true;
  let needsRefreshOnReady = released;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const releaseBeforeReady = (): void => {
    if (disposed || released) return;
    clearTimer();
    needsRefreshOnReady = true;
    released = true;
    options.onRelease();
  };

  const wait = (left: number): void => {
    const step = Math.min(left, STEP_MS);
    timer = setTimeout(() => (left > step ? wait(left - step) : releaseBeforeReady()), step);
  };
  if (!released) wait(timeoutMs);

  return {
    get released() {
      return released;
    },
    onReady() {
      if (disposed) return false;
      if (!needsRefreshOnReady) {
        clearTimer();
        needsRefreshOnReady = true;
        if (!released) {
          released = true;
          options.onRelease();
        }
        return false;
      }
      return true;
    },
    onLiveness(liveness) {
      if (liveness === "offline") releaseBeforeReady();
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
