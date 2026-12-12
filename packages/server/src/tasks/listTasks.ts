import { and, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";

import type { ListTasksQuery } from "@pier/shared/core";
import { OPEN_TASK_STATUSES, TASK_STATUSES, taskNumberOf, type TasksResponse, type TaskStatus } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findListedHome, messageVisibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, tasks } from "../db/schema.ts";
import { releasePrLookupOf } from "../release.ts";
import { heldUpByNothing } from "./dependencies.ts";
import { actorByHandle } from "./taskActors.ts";
import { findTasks, type TaskLiveState } from "./taskView.ts";

/** The Tasks the actor may see, newest first: open ones unless the query says otherwise. */
export async function listTasks(
  db: DbPool,
  actor: Actor,
  query: ListTasksQuery,
  live: TaskLiveState = {},
): Promise<TasksResponse> {
  const releaseLookup = releasePrLookupOf(live.release);
  const releaseTracked = releaseLookup !== undefined;
  const conditions: (SQL | undefined)[] = [];

  if (query.ready === "true") {
    // What the caller could start now: nobody else's, and held up by nothing.
    conditions.push(eq(tasks.status, "todo"), or(isNull(tasks.assigneeId), eq(tasks.assigneeId, actor.id)), heldUpByNothing);
  } else {
    const wanted: readonly string[] = query.status ?? OPEN_TASK_STATUSES;
    const statuses = wanted.includes("all") ? TASK_STATUSES : (wanted as readonly TaskStatus[]);
    conditions.push(inArray(tasks.status, [...statuses]));
  }
  if (query.assignee !== undefined) {
    const assigneeId = query.assignee === "me" ? actor.id : (await actorByHandle(db, query.assignee)).id;
    conditions.push(eq(tasks.assigneeId, assigneeId));
  }
  if (query.waiting_for !== undefined) {
    const personId = query.waiting_for === "me" ? actor.id : (await actorByHandle(db, query.waiting_for)).id;
    conditions.push(eq(tasks.waitingForId, personId));
  }
  if (query.undeployed === "true") {
    if (releaseLookup === undefined) {
      return { tasks: [], truncated: false, release_tracked: false };
    }
    conditions.push(sql`EXISTS (
      SELECT 1
      FROM jsonb_array_elements(${tasks.mergedPrs}) AS pr
      WHERE lower(pr->>'repo') = ${releaseLookup.repoLower}
        AND (${releaseLookup.keysJson}::jsonb -> ((pr->>'number') || ':' || (pr->>'merge_commit'))) IS NULL
    )`);
  }
  if (query.label !== undefined) {
    const at = query.label.indexOf("=");
    const label = { [query.label.slice(0, at)]: query.label.slice(at + 1) };
    conditions.push(sql`${tasks.labels} @> ${JSON.stringify(label)}::jsonb`);
  }
  if (query.origin_message_id !== undefined) {
    // Only by a message the reader sees: who cannot see it is not told which Tasks came from it.
    conditions.push(inArray(tasks.originMessageId, [...query.origin_message_id]), messageVisibleTo(actor.id, tasks.originMessageId));
  }
  if (query.ref !== undefined) {
    const numbers = query.ref.flatMap((text) => {
      const number = taskNumberOf(text);
      return number === undefined ? [] : [number];
    });
    conditions.push(inArray(tasks.taskNumber, numbers));
  }
  if (query.home !== undefined) {
    // `findTasks` joins each Task's workroom as `conversations`; its parent is the Task's Home.
    conditions.push(eq(conversations.parentConversationId, await findListedHome(db, actor.id, query.home, "Tasks")));
  }
  if (query.before !== undefined) {
    const number = taskNumberOf(query.before);
    if (number !== undefined) conditions.push(lt(tasks.taskNumber, number));
  }

  const found = await findTasks(db, actor.id, and(...conditions), query.limit + 1, live);
  return { tasks: found.slice(0, query.limit), truncated: found.length > query.limit, release_tracked: releaseTracked };
}
