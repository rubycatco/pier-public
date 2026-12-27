/**
 * Which Tasks a change is about, for the browsers told of it (web/webHub.ts, T-2118): those that changed and those whose
 * rows show it, by reference, to each actor only the ones it may see (conversations/access.ts). Nothing of what they say.
 */

import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { taskRef } from "@pier/shared/protocol";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, taskDependencies, tasks } from "../db/schema.ts";

/** What of a Task the rows of the Tasks that depend on it show (`TaskDto.depends_on`, `blocked`). */
export type ShownByDependents = "status" | "title";

export interface ChangedTasks {
  /** The Tasks' workrooms, which is how whoever announces a change knows them. One that is no Task's names none. */
  readonly workroomIds: readonly string[];
  /**
   * What changed that the Tasks depending on them show, closed ones too: `status` also when both did. Left out when
   * neither did, so that what happens in a private Task shows nothing in one outside.
   */
  readonly shown?: ShownByDependents | undefined;
}

const changed = alias(tasks, "changed");

/** The references of the Tasks the change is about, ascending, for each of the actors that sees any of them. */
export async function changedTaskRefs(
  db: DbPool,
  { workroomIds, shown }: ChangedTasks,
  actorIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (workroomIds.length === 0 || actorIds.length === 0) return new Map();
  const [named, dependents] = await Promise.all([
    db
      .select({ actorId: actors.id, number: tasks.taskNumber })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .innerJoin(root, isRootOfConversation)
      .innerJoin(actors, inArray(actors.id, [...actorIds]))
      .where(and(inArray(tasks.workroomConversationId, [...workroomIds]), visibleTo(actors.id))),
    shown === undefined
      ? []
      : db
          .select({ actorId: actors.id, number: tasks.taskNumber, dependsOn: changed.taskNumber })
          .from(changed)
          .innerJoin(taskDependencies, eq(taskDependencies.dependsOnTaskId, changed.id))
          .innerJoin(tasks, eq(tasks.id, taskDependencies.taskId))
          .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
          .innerJoin(root, isRootOfConversation)
          .innerJoin(actors, inArray(actors.id, [...actorIds]))
          .where(and(inArray(changed.workroomConversationId, [...workroomIds]), visibleTo(actors.id))),
  ]);
  const numbers = new Map<string, Set<number>>();
  const add = (actorId: string, number: number): void => {
    numbers.set(actorId, (numbers.get(actorId) ?? new Set()).add(number));
  };
  const sees = new Set(named.map(({ actorId, number }) => `${actorId}:${number}`));
  for (const { actorId, number } of named) add(actorId, number);
  for (const { actorId, number, dependsOn } of dependents) {
    // A dependency's status is shown to all who see the dependent, its title only to those who see it too
    // (`dependenciesOf`, tasks/taskView.ts): nobody else is told that it changed.
    if (shown === "status" || sees.has(`${actorId}:${dependsOn}`)) add(actorId, number);
  }
  return new Map([...numbers].map(([actorId, of]) => [actorId, [...of].toSorted((a, b) => a - b).map(taskRef)]));
}
