/**
 * The server's clock as this page estimates it from the `Date` header of its API answers (T-1186), so that what the
 * server stamps (a Later's time, when a message was sent) can be compared with now. A header names the second the
 * server answered in, between sending and receiving: each answer bounds how far the server's clock runs ahead of
 * this one. The bounds of every answer since the two last disagreed are kept, and the estimate is their middle.
 */
export interface ServerClock {
  /** An answer's `Date` header, with when this page sent the request and received the answer (`Date.now()`). */
  note(date: string | null | undefined, sentAt: number, receivedAt: number): void;
  /** The server's time now, or this page's own before any answer told it. */
  now(local?: number): number;
}

/** A `Date` header names whole seconds. */
const DATE_RESOLUTION_MS = 1_000;

export function createServerClock(): ServerClock {
  let low = Number.NEGATIVE_INFINITY;
  let high = Number.POSITIVE_INFINITY;
  return {
    note(date, sentAt, receivedAt) {
      const at = date == null ? Number.NaN : Date.parse(date);
      if (Number.isNaN(at) || receivedAt < sentAt) return;
      const from = at - receivedAt;
      const to = at + DATE_RESOLUTION_MS - sentAt;
      // A clock was set or jumped since: start over from this answer.
      if (from > high || to < low) {
        low = from;
        high = to;
        return;
      }
      low = Math.max(low, from);
      high = Math.min(high, to);
    },
    now(local = Date.now()) {
      return low === Number.NEGATIVE_INFINITY ? local : local + (low + high) / 2;
    },
  };
}

/** This page's estimate, fed by every API answer (`api/client.ts`). */
export const serverClock: ServerClock = createServerClock();
