/**
 * Which `FetchCause` the GETs the page starts right now say (T-1351). Code that refetches because of something sets it
 * around the call that starts the fetches; the API client reads it when it sends a GET. Only what starts before the
 * first `await` inside `work` carries it: a second page of a list, a retry or anything later goes without, which the
 * server's log counts as not known rather than as a guess.
 */
import { FETCH_CAUSE_HEADER, type FetchCause } from "@pier/shared/protocol";

let current: FetchCause | undefined;

/** Runs `work`, the GETs it sends at once saying `cause` (none when `cause` is undefined). */
export function withFetchCause<T>(cause: FetchCause | undefined, work: () => T): T {
  const before = current;
  current = cause;
  try {
    return work();
  } finally {
    current = before;
  }
}

/** The cause a GET sent now says, if any. */
export const currentFetchCause = (): FetchCause | undefined => current;

/** The header saying why a request sent now is made: only a GET, and only while a cause is set. */
export const causeHeader = (method: string): Record<string, string> =>
  method === "GET" && current !== undefined ? { [FETCH_CAUSE_HEADER]: current } : {};
