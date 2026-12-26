/**
 * The active Runs a pass ends before it looks at who needs one (orchestrator.ts), and why: each once, for the first
 * of the reasons below that holds. One statement, since a pass asks every few seconds and seldom finds any (T-1748).
 */

import { and, eq, inArray, isNotNull, lt, or, sql, type SQL } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES } from "@pier/shared/protocol";

import { isRootOfConversation, root } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, runs, tasks } from "../db/schema.ts";

/**
 * - `lease_expired`: nothing was heard of it for the length of its lease (runLease.ts). Its daemon may be there all the same.
 * - `task_reassigned`: a Run for a Task serves the agent that has the Task. Changing a Task ends its Run in the same
 *   transaction, and this catches a Run that was being started at that moment.
 * - `task_closed`: it waits between turns, and its Task is closed.
 * - `channel_archived`: defense in depth, for its conversation or the channel its thread is in.
 */
const REASONS = ["lease_expired", "task_reassigned", "task_closed", "channel_archived"] as const;
export type EndReason = (typeof REASONS)[number];

/** Every active Run to end as of `now`, in the order of the reasons. */
export async function runsToEnd(db: DbPool, now: Date): Promise<{ readonly id: string; readonly reason: EndReason }[]> {
  const holds: Record<EndReason, SQL | undefined> = {
    lease_expired: lt(runs.leaseExpiresAt, now),
    task_reassigned: and(isNotNull(tasks.id), sql`${tasks.assigneeId} IS DISTINCT FROM ${runs.agentId}`),
    task_closed: and(eq(runs.status, "idle"), inArray(tasks.status, ["done", "canceled"])),
    channel_archived: or(isNotNull(conversations.archivedAt), and(eq(conversations.kind, "thread"), isNotNull(root.archivedAt))),
  };
  const reason = sql<EndReason | null>`CASE ${sql.join(REASONS.map((each) => sql`WHEN ${holds[each]} THEN ${sql.raw(`'${each}'`)}`), sql` `)} END`;
  const found = await db
    .select({ id: runs.id, reason })
    .from(runs)
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    // An active Run always has one (`runs_active_target_check`).
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(runs.status, ACTIVE_RUN_STATUSES), isNotNull(reason)));
  return REASONS.flatMap((each) => found.filter((run) => run.reason === each).map(({ id }) => ({ id, reason: each })));
}
