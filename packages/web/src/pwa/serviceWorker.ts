/**
 * Client-side Service Worker registration and Vite lazy-chunk recovery.
 *
 * Registers `/sw.js` at scope `/` with `updateViaCache: "none"` so iOS Safari
 * and desktop browsers check the server directly on every update check, triggers
 * update checks when a backgrounded PWA returns to the foreground, and prevents
 * infinite reload loops if a lazy chunk cannot be fetched after a deploy.
 */

import { hasActiveRetryableLoad } from "./lazyChunk.ts";

const PRELOAD_RELOAD_GUARD_KEY = "pier.preloadReloadKey";

export interface PreloadRecoveryEnvironment {
  readonly online: boolean;
  /** True when a `LazySlot`-guarded retryable import is handling the failure inline. */
  readonly handledInline?: boolean | undefined;
  readonly href: string;
  getGuard(): string | null;
  setGuard(value: string): void;
  reload(): void;
}

/**
 * Recovers at most once per URL when an unguarded lazy dynamic import fails after a
 * deployment, doing nothing when offline, when an inline `LazySlot` boundary is handling
 * the failure, or when a reload for the same URL already happened.
 */
export function recoverFromPreloadError(env: PreloadRecoveryEnvironment): boolean {
  if (!env.online) return false;
  if (env.handledInline === true) return false;
  if (env.getGuard() === env.href) return false;
  env.setGuard(env.href);
  env.reload();
  return true;
}

export function installPreloadErrorRecovery(win: Window = window): () => void {
  const onPreloadError = (event: Event): void => {
    const recovered = recoverFromPreloadError({
      online: win.navigator.onLine !== false,
      handledInline: hasActiveRetryableLoad(),
      href: win.location.href,
      getGuard: () => {
        try {
          return win.sessionStorage.getItem(PRELOAD_RELOAD_GUARD_KEY);
        } catch {
          return win.location.href;
        }
      },
      setGuard: (value) => {
        try {
          win.sessionStorage.setItem(PRELOAD_RELOAD_GUARD_KEY, value);
        } catch {
          // Storage blocked: skip reloading rather than risk a loop.
        }
      },
      reload: () => win.location.reload(),
    });
    if (recovered) event.preventDefault();
  };
  win.addEventListener("vite:preloadError", onPreloadError);
  return () => win.removeEventListener("vite:preloadError", onPreloadError);
}

/**
 * Registers the root Service Worker in production builds and refreshes it when
 * the app returns to the foreground or regains connectivity.
 */
export function registerServiceWorker(win: Window = window, doc: Document = document): () => void {
  if (!("serviceWorker" in win.navigator)) return () => undefined;

  let registration: ServiceWorkerRegistration | undefined;
  let stopped = false;

  const checkForUpdate = (): void => {
    if (stopped || doc.visibilityState !== "visible") return;
    void registration?.update().catch(() => undefined);
  };

  void win.navigator.serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then((registered) => {
      if (stopped) return;
      registration = registered;
    })
    .catch(() => undefined);

  doc.addEventListener("visibilitychange", checkForUpdate);
  win.addEventListener("online", checkForUpdate);

  return () => {
    stopped = true;
    doc.removeEventListener("visibilitychange", checkForUpdate);
    win.removeEventListener("online", checkForUpdate);
  };
}
