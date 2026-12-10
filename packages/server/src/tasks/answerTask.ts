/** Whom a Task waits for answers it: a person, or an agent asked by another (docs/DESIGN.md §8, item 1). */

import { eq } from "drizzle-orm";

import { taskRef, type TaskAnswerBody } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError, UnseenMessagesError } from "../errors.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";
import type { SeenCursor } from "../messages/sendMessage.ts";
import { handleOf } from "./taskActors.ts";
import { namedBy, visibleTaskIds } from "./taskView.ts";
import { updateTask, type TaskChange } from "./updateTask.ts";

/**
 * Records the answer in the workroom and puts the Task back in progress, which wakes whoever has it. Only for
 * the one it waits for: an owner does not answer for someone else. The answer is to the question asked now:
 * one that names an earlier question, or an agent's that has not seen this one, is refused.
 *
 * `seen` is what the answering Run has seen of the workroom; without one, its agent's read cursor stands in.
 */
export async function answerTask(
  tx: DbTx,
  actor: Actor,
  reference: string,
  body: TaskAnswerBody,
  seen: SeenCursor | undefined,
): Promise<TaskChange> {
  const named = namedBy(reference);
  // Locked as `updateTask` locks it, so that the question answered is the one the Task still waits for.
  const [task] = named === undefined ? [] : await tx.select().from(tasks).where(named).for("no key update");
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) throw new TaskNotFoundError(reference);
  const ref = taskRef(task.taskNumber);
  if (task.status !== "waiting" || task.waitingOn !== "answer") {
    const now = task.status !== "waiting" ? task.status.replace("_", " ") : task.waitingOn === "approval" ? "it waits for an approval" : "it waits for something outside Pier";
    throw new TaskConflictError(`${ref} waits for no answer (${now}).`);
  }
  if (task.waitingForId !== actor.id) {
    const whom = task.waitingForId === null ? undefined : await handleOf(tx, task.waitingForId);
    throw new ForbiddenError(`${ref} waits for ${whom === undefined ? "someone else's" : `@${whom}'s`} answer, not yours.`);
  }

  if (body.waiting_event_id !== undefined) {
    if (body.waiting_event_id.toLowerCase() !== task.waitingEventId) {
      throw new TaskConflictError(`${ref} has been asked again since the question you answer. Read ${ref}, then answer what it asks now.`);
    }
  } else if (actor.kind === "agent" && task.waitingEventId !== null) {
    // An agent answers what its Run has seen. One that has not seen this question is shown it, like a send
    // the Freshness Gate refuses, and answers again once it has.
    const [question] = await selectMessages(tx).where(eq(messages.id, task.waitingEventId));
    const cursor = seen ?? { upToSeq: await lastReadSeq(tx, actor.id, task.workroomConversationId), messageIds: [] };
    if (question !== undefined && question.convSeq > cursor.upToSeq && !cursor.messageIds.includes(question.id)) {
      throw new UnseenMessagesError([toMessageDto(question)], false, cursor.upToSeq);
    }
  }

  return updateTask(tx, actor, ref, { status: "in_progress" }, { lead: `answered: ${body.answer}`, answering: true });
}
