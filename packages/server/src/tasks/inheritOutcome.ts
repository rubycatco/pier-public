/**
 * A Task made in the session of another Task goes under the same work: it gets that Task's `outcome` label unless
 * whoever makes it names one, or leaves it out with `--no-label outcome` (D-166 ④, T-893).
 *
 * Only the label that puts a Task under a Doc (`outcome=D-n`, links.ts), only from the Task of the Run that makes the
 * new one (not the message it comes from), and only when it tells nobody anything they could not see: the Task it
 * comes from is one its maker still sees, and either everyone sees it or it has the same Home as the new Task. A Task
 * made from a private conversation into a public channel, or into another private one, inherits nothing, and its
 * creation event names no Task.
 */
import { eq, sql } from "drizzle-orm";

import { MAX_TASK_LABELS, OUTCOME_LABEL, outcomeOf, taskRef } from "@pier/shared/protocol";

import { everyoneSees, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, tasks } from "../db/schema.ts";

export interface InheritedOutcome {
  /** `D-12`. */
  readonly value: string;
  /** `T-42`, the Task it comes from. */
  readonly from: string;
}

/**
 * The `outcome` the new Task inherits from `sourceTaskId`, the Task of the Run making it, or undefined.
 * `labels` are the ones its maker gave: naming `outcome` (with a value, or null to leave it out) wins, and a Task
 * that already has as many labels as it may have gets no more.
 */
export async function outcomeToInherit(
  tx: DbTx,
  actorId: string,
  sourceTaskId: string | null | undefined,
  homeId: string | null,
  labels: Readonly<Record<string, string | null>> | undefined,
): Promise<InheritedOutcome | undefined> {
  if (sourceTaskId === null || sourceTaskId === undefined) return undefined;
  if (labels !== undefined && Object.hasOwn(labels, OUTCOME_LABEL)) return undefined;
  if (Object.values(labels ?? {}).filter((value) => value !== null).length >= MAX_TASK_LABELS) return undefined;
  const [source] = await tx
    .select({
      number: tasks.taskNumber,
      labels: tasks.labels,
      homeId: conversations.parentConversationId,
      visible: sql<boolean>`${visibleTo(actorId)}`,
      public: sql<boolean>`${everyoneSees}`,
    })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(eq(tasks.id, sourceTaskId));
  if (source === undefined || !source.visible || !(source.public || source.homeId === homeId)) return undefined;
  const value = outcomeOf(source.labels);
  return value === undefined ? undefined : { value, from: taskRef(source.number) };
}
