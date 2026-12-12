/**
 * Pure retryable dynamic-import loader and user-facing failure copy for lazy-loaded views.
 *
 * `React.lazy` caches a rejected promise permanently for the lifetime of that lazy wrapper.
 * `createRetryableLoader` caches only resolved modules so a failed load clears its in-flight
 * promise and allows the next retry attempt to invoke the dynamic import cleanly.
 */

export interface RetryableLoader<T> {
  /** Synchronously returns the resolved module once loaded, avoiding any re-suspension on re-render. */
  getLoaded(): T | undefined;
  /** Starts or joins the current load attempt, caching the value only after resolution. */
  load(): Promise<T>;
}

let activeRetryableLoads = 0;

/**
 * Reports whether a retryable lazy import guarded by `LazySlot` is currently in flight.
 * Used by `installPreloadErrorRecovery` to let inline error boundaries handle weak-network
 * failures instead of force-reloading the active page.
 */
export function hasActiveRetryableLoad(): boolean {
  return activeRetryableLoads > 0;
}

export function createRetryableLoader<T>(importFn: () => Promise<T>): RetryableLoader<T> {
  let resolved: T | undefined;
  let pending: Promise<T> | undefined;

  return {
    getLoaded: () => resolved,
    load: () => {
      if (resolved !== undefined) return Promise.resolve(resolved);
      if (pending !== undefined) return pending;
      activeRetryableLoads += 1;
      let raw: Promise<T>;
      try {
        raw = importFn();
      } catch (error: unknown) {
        activeRetryableLoads = Math.max(0, activeRetryableLoads - 1);
        return Promise.reject(error);
      }
      const attempt = raw.then(
        (value) => {
          resolved = value;
          pending = undefined;
          activeRetryableLoads = Math.max(0, activeRetryableLoads - 1);
          return value;
        },
        (error: unknown) => {
          pending = undefined;
          activeRetryableLoads = Math.max(0, activeRetryableLoads - 1);
          throw error;
        },
      );
      pending = attempt;
      return attempt;
    },
  };
}

export interface LazyLoadFailureCopy {
  readonly title: string;
  readonly detail: string;
}

/** Produces clear, non-technical recovery copy when a lazy view or panel chunk fails to load. */
export function describeLazyLoadFailure(label: string, online: boolean): LazyLoadFailureCopy {
  const subject = label.trim() === "" ? "this view" : label.trim();
  if (!online) {
    return {
      title: `Could not load ${subject} while offline.`,
      detail: "Reconnect and try again, or reload the page.",
    };
  }
  return {
    title: `Could not load ${subject}.`,
    detail: "Check your connection and try again, or reload the page if Pier was just updated.",
  };
}
