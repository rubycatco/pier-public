/**
 * Activity, or Threads (T-1213), as it stood when a row opened another page on a phone (T-579), so going back shows
 * the same filter, scroll position and row. Like `docs/visits.ts`: only an opaque key goes into the Activity entry's
 * history state; the visit itself stays in this tab and signed-in session.
 */

import type { ActivityFilter } from "./activityFeed.ts";
import { randomKey } from "./messages/sendAttempt.ts";

export interface ActivityVisit {
  readonly hash: string;
  /** Activity's filter; Threads has none. */
  readonly filter?: ActivityFilter | undefined;
  /** The row that was opened. */
  readonly target: string;
  /** Where that row stood among the shown rows. */
  readonly index: number;
  readonly scrollTop: number;
}

const visits = new WeakMap<object, Map<string, ActivityVisit>>();

/** Notes Activity's state in its own history entry, just before a row opens another page. */
export function rememberActivityVisit(session: object, visit: ActivityVisit): void {
  const recent = visits.get(session) ?? new Map<string, ActivityVisit>();
  visits.set(session, recent);
  const key = randomKey();
  recent.set(key, visit);
  if (recent.size > 50) recent.delete(recent.keys().next().value!);
  history.replaceState({ ...history.state, activityList: key }, "", visit.hash);
}

/** The visit to restore when this history entry is Activity coming back from a page one of its rows opened. */
export function returningActivity(session: object): ActivityVisit | undefined {
  const key: unknown = history.state?.activityList;
  const visit = typeof key === "string" ? visits.get(session)?.get(key) : undefined;
  return visit?.hash === location.hash ? visit : undefined;
}

/** The row to bring back into view: the opened one, or the one now in its place when reading it removed it. */
export function returnTarget(visit: Pick<ActivityVisit, "target" | "index">, targets: readonly string[]): string | undefined {
  if (targets.length === 0) return undefined;
  return targets.includes(visit.target) ? visit.target : targets[Math.min(Math.max(visit.index, 0), targets.length - 1)];
}
