/** Who a Task request names, and which Tasks: handles and references resolved against what the caller may see. */

import { asc, eq, inArray } from "drizzle-orm";

import { taskNumberOf, taskRef } from "@pier/shared/protocol";

import { humanOwnerRows } from "../auth/permissions.ts";
import type { DbPool } from "../db/client.ts";
import { actors, tasks } from "../db/schema.ts";
import { InvalidRequestError, TaskNotFoundError } from "../errors.ts";
import { actorsWhoSee } from "../conversations/access.ts";
import { isUuid } from "../ids.ts";
import type { TaskIdentity } from "./dependencies.ts";
import { visibleTaskIds } from "./taskView.ts";
import { actorNamed } from "../actors/handles.ts";

/** The actor a handle names, written with or without its `@`. */
export async function actorByHandle(
  db: DbPool,
  text: string,
): Promise<{
  readonly id: string;
  readonly handle: string;
  readonly kind: (typeof actors.$inferSelect)["kind"];
  readonly role: (typeof actors.$inferSelect)["role"];
}> {
  const handle = text.replace(/^@/, "").toLowerCase();
  const [actor] = await db
    .select({ id: actors.id, handle: actors.handle, kind: actors.kind, role: actors.role })
    .from(actors)
    .where(actorNamed(handle));
  if (actor === undefined) throw new InvalidRequestError(`Nobody here is called @${handle}.`);
  return actor;
}

/**
 * The Tasks the references name, each once. One that does not exist and one
 * the actor may not see are refused alike.
 */
export async function tasksNamed(db: DbPool, actorId: string, references: readonly string[]): Promise<TaskIdentity[]> {
  if (references.length === 0) return [];
  const numbers = references.flatMap((reference) => taskNumberOf(reference) ?? []);
  const ids = references.filter(isUuid).map((id) => id.toLowerCase());
  // One after another: inside a transaction they share one connection, which runs one query at a time.
  const byNumber =
    numbers.length === 0
      ? []
      : await db.select({ id: tasks.id, number: tasks.taskNumber }).from(tasks).where(inArray(tasks.taskNumber, numbers));
  const byId =
    ids.length === 0 ? [] : await db.select({ id: tasks.id, number: tasks.taskNumber }).from(tasks).where(inArray(tasks.id, ids));
  const found = [...byNumber, ...byId];
  const visible = await visibleTaskIds(
    db,
    actorId,
    found.map((task) => task.id),
  );

  const named = new Map<string, TaskIdentity>();
  for (const reference of references) {
    const number = taskNumberOf(reference);
    const task = found.find((each) => (number === undefined ? each.id === reference.toLowerCase() : each.number === number));
    if (task === undefined || !visible.has(task.id)) {
      throw new TaskNotFoundError(number === undefined ? reference : taskRef(number));
    }
    named.set(task.id, task);
  }
  return [...named.values()];
}

/**
 * The owner, the one person Pier serves, when they see the Task's workroom: whom an approval always waits for, and an
 * answer unless someone else is named. Undefined when a private Home leaves them out. (A test's database holds one
 * owner per workspace: there, the one who made the Task, else the earliest who sees it.)
 */
export async function ownerWhoSees(db: DbPool, task: { readonly createdBy: string; readonly workroomConversationId: string }): Promise<string | undefined> {
  const owners = await db.select({ id: actors.id }).from(actors).where(humanOwnerRows).orderBy(asc(actors.createdAt), asc(actors.id));
  const ids = owners.map((owner) => owner.id).toSorted((a, b) => Number(b === task.createdBy) - Number(a === task.createdBy));
  const seeing = await actorsWhoSee(db, task.workroomConversationId, ids);
  return ids.find((id) => seeing.has(id));
}

export async function handleOf(db: DbPool, actorId: string): Promise<string | undefined> {
  const [actor] = await db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, actorId));
  return actor?.handle;
}

export async function kindOf(db: DbPool, actorId: string): Promise<(typeof actors.$inferSelect)["kind"] | undefined> {
  const [actor] = await db.select({ kind: actors.kind }).from(actors).where(eq(actors.id, actorId));
  return actor?.kind;
}
