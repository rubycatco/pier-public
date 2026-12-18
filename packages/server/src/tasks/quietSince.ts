/** When an agent went quiet on a Task (T-1021): what Pier's check-in (checkIn.ts) and the Board (`TaskDto.quiet_since`) read. */

import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { AT_WORK_RUN_STATUSES } from "@pier/shared/protocol";

/** The columns of `runs`, or of an alias of it, that it reads. */
type RunColumns = Record<"status" | "lastTurnEndedAt" | "endedAt" | "failureReason", AnyPgColumn>;

/**
 * When the quiet began, given an agent's last Run on a Task: the end of its last turn, or of the Run for one ended
 * before it said. Null while the Run is at work, and for one stopped in the middle of a turn (`endRun` dates the turn's
 * end then) or failed with a turn in flight: no quiet begins then. The Board reads the same (`TaskDto.quiet_since`).
 */
export function quietSinceOf(run: RunColumns): SQL<Date | null> {
  return sql<Date | null>`CASE
    WHEN ${run.status} IN (${sql.join(AT_WORK_RUN_STATUSES.map((status) => sql`${status}`), sql`, `)}) THEN NULL
    WHEN ${run.status} = 'stopped' AND coalesce(${run.lastTurnEndedAt} >= ${run.endedAt}, false) THEN NULL
    WHEN ${run.status} = 'failed' AND ${run.failureReason} IS NOT NULL THEN NULL
    ELSE coalesce(${run.lastTurnEndedAt}, ${run.endedAt}) END`;
}
