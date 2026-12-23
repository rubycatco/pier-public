/**
 * "This Task needs that one done first": the edges of a graph that must never
 * contain a cycle, or the Tasks on it would wait for each other for good
 * (docs/DESIGN.md §8, items 3 and 4).
 *
 * The `task_dependencies` table itself only rejects self-loops. Adding a
 * dependency walks the graph under one advisory lock (`task-dependencies`); a
 * cycle returns `409 DEPENDENCY_CYCLE` and nothing is written.
 *
 * "Held up by a dependency" is never stored: it is `blocked`, computed on read,
 * and `pier task list --ready` computes it on the spot. A dependency that is
 * `canceled` still holds the Task up, since it was not done: the dependent
 * side decides whether to drop the dependency or reopen it.
 */

import { and, eq, inArray, notExists, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { OPEN_TASK_STATUSES, taskRef, type TaskStatus } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { taskDependencies, tasks } from "../db/schema.ts";
import { DependencyCycleError, InvalidRequestError } from "../errors.ts";

const unfinishedDependency = alias(tasks, "unfinished_dependency");

/**
 * True for a Task no dependency holds up: every Task it depends on is done.
 * For a query, or a subquery, with `tasks` in scope.
 */
export const heldUpByNothing: SQL = notExists(
  sql`(SELECT 1 FROM ${taskDependencies} JOIN ${tasks} AS ${unfinishedDependency} ON ${unfinishedDependency.id} = ${taskDependencies.dependsOnTaskId}
        WHERE ${taskDependencies.taskId} = ${tasks.id} AND ${unfinishedDependency.status} <> 'done')`,
);

/** Held until commit by everyone who adds a dependency, and by whoever asks what a finished Task no longer holds up. */
const DEPENDENCY_LOCK = sql`SELECT pg_advisory_xact_lock(hashtextextended('task-dependencies', 0))`;

/**
 * Takes the dependency lock now, ahead of `addDependencies`, for a caller that locks conversations as well:
 * everywhere the dependency lock comes before conversation locks (updateTask.ts).
 */
export async function lockDependencyGraph(tx: DbTx): Promise<void> {
  await tx.execute(DEPENDENCY_LOCK);
}

export interface TaskIdentity {
  readonly id: string;
  readonly number: number;
}

/**
 * Makes the Task depend on each of the others. Refuses a dependency that would
 * close a cycle, and leaves nothing behind when it refuses.
 *
 * Everyone who adds a dependency holds one lock until commit: two requests
 * that each add half of a cycle would otherwise both find none.
 */
export async function addDependencies(tx: DbTx, task: TaskIdentity, dependsOn: readonly TaskIdentity[]): Promise<void> {
  if (dependsOn.length === 0) return;
  await tx.execute(DEPENDENCY_LOCK);

  const waitingForTask = await tasksThatDependOn(tx, task.id);
  for (const other of dependsOn) {
    if (other.id === task.id) throw new InvalidRequestError(`${taskRef(task.number)} cannot depend on itself.`);
    if (waitingForTask.has(other.id)) throw new DependencyCycleError(taskRef(task.number), taskRef(other.number));
  }
  await tx
    .insert(taskDependencies)
    .values(dependsOn.map((other) => ({ taskId: task.id, dependsOnTaskId: other.id })))
    .onConflictDoNothing();
}

export async function removeDependencies(tx: DbTx, taskId: string, dependsOnIds: readonly string[]): Promise<void> {
  if (dependsOnIds.length === 0) return;
  await tx
    .delete(taskDependencies)
    .where(and(eq(taskDependencies.taskId, taskId), inArray(taskDependencies.dependsOnTaskId, [...dependsOnIds])));
}

/** Every Task that depends on this one, directly or through other Tasks. */
async function tasksThatDependOn(db: DbPool, taskId: string): Promise<Set<string>> {
  const found = new Set<string>();
  let frontier = [taskId];
  // One query per level of the graph. It ends: a Task enters the frontier once.
  while (frontier.length > 0) {
    const edges = await db
      .select({ id: taskDependencies.taskId })
      .from(taskDependencies)
      .where(inArray(taskDependencies.dependsOnTaskId, frontier));
    frontier = [...new Set(edges.map((edge) => edge.id))].filter((id) => !found.has(id));
    for (const id of frontier) found.add(id);
  }
  return found;
}

/** Ids of the Tasks this one depends on. */
export async function dependencyIdsOf(db: DbPool, taskId: string): Promise<string[]> {
  const edges = await db
    .select({ id: tasks.id })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(eq(taskDependencies.taskId, taskId));
  return edges.map((edge) => edge.id);
}

/**
 * The open Tasks that depended on this one and that nothing holds up any more.
 * Call it once this Task is done, holding the dependency lock: two Tasks closed
 * at the same moment would otherwise each see the other still open.
 */
export async function tasksNoLongerHeldUp(
  tx: DbTx,
  doneTaskId: string,
): Promise<{ readonly id: string; readonly number: number; readonly status: TaskStatus; readonly workroomConversationId: string }[]> {
  await tx.execute(DEPENDENCY_LOCK);
  return tx
    .select({ id: tasks.id, number: tasks.taskNumber, status: tasks.status, workroomConversationId: tasks.workroomConversationId })
    .from(tasks)
    .where(
      and(
        inArray(tasks.id, tx.select({ id: taskDependencies.taskId }).from(taskDependencies).where(eq(taskDependencies.dependsOnTaskId, doneTaskId))),
        inArray(tasks.status, [...OPEN_TASK_STATUSES]),
        heldUpByNothing,
      ),
    )
    .orderBy(tasks.taskNumber);
}
