/**
 * Whom a Task waits for answers it: a person, or an agent asked by another (docs/DESIGN.md §8, items 1 and 2).
 * Reached by `POST /api/tasks/:ref/answer {answer, waiting_event_id?}`, `pier task answer T-n "answer"` and the Answer
 * button on the Web Task page. Only the one waited on now can answer, person or agent; an owner or admin cannot answer
 * on their behalf. In one transaction the workroom gets `answered: <answer>`, which wakes the assignee, and the Task
 * returns to `in_progress`. An ordinary message in the workroom counts as a follow-up question and does not end the
 * wait.
 *
 * A Task may ask several things at once (asks.ts): the answer is to one of them, the rest stay asked, and the Task goes
 * on waiting until the last is answered. Without a `waiting_event_id` it is to the only one the caller is asked; asked
 * several, they have to say which.
 *
 * The owner may also answer a request for approval, instead of approving or declining it, to talk it over first (the
 * Web's "Discuss first", T-695). Only with the request named (`waiting_event_id`), so an answer written for an earlier
 * question never withdraws an approval asked since. The answer is followed by a line saying nothing was approved and
 * naming the request (`discussLine`); it is no decision, records none, and does nothing an approval would have done.
 *
 * An answer is to a question asked now. One carrying a `waiting_event_id` that is no longer open gets `409`, checked
 * under the Task's lock, so a tap on a stale card is refused; the Web always sends the event it displays. An agent that
 * answers without one is checked against how far its Run has read the workroom (the Freshness cursor attached by the
 * proxy, else its read cursor): if it has not seen the current question it gets `409 UNSEEN_MESSAGES` with the question,
 * as at the Freshness Gate.
 */

import { eq } from "drizzle-orm";

import { discussLine, taskRef, type TaskAnswerBody } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";

import type { Actor } from "../auth/tokens.ts";
import { lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { ForbiddenError, TaskConflictError, TaskNotFoundError, UnseenMessagesError } from "../errors.ts";
import { selectMessages, toMessageDto } from "../messages/queries.ts";
import type { SeenCursor } from "../messages/sendMessage.ts";
import { foremostAsk, openAsksOf, type OpenAsk } from "./asks.ts";
import { askNamed, refuseUnnamed } from "./severalAsks.ts";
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
  const byReference = namedBy(reference);
  // Locked as `updateTask` locks it, so that the question answered is the one the Task still waits for.
  const [task] = byReference === undefined ? [] : await tx.select().from(tasks).where(byReference).for("no key update");
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) throw new TaskNotFoundError(reference);
  const ref = taskRef(task.taskNumber);
  const open = (await openAsksOf(tx, [task.id])).get(task.id) ?? [];
  const named = body.waiting_event_id?.toLowerCase();
  const mine = open.filter((each) => each.askedId === actor.id);
  if (named === undefined && mine.length > 1) refuseUnnamed(ref, mine, "answer");
  // An answer naming what is asked no more is checked by what is asked now, and refused for it below.
  const ask = open.find((each) => named !== undefined && each.eventId === named) ?? foremostAsk(mine) ?? foremostAsk(open);
  if (ask === undefined) {
    const now = task.status !== "waiting" ? task.status.replace("_", " ") : "it waits for something outside Pier";
    throw new TaskConflictError(`${ref} waits for no answer (${now}).`);
  }
  const approval = ask.on === "approval";
  if (approval) {
    if (actor.kind !== "human") throw new ForbiddenError(`${ref} waits for an approval, which only a person gives. Ask the one it waits for.`);
    requireOwner(actor, `Only the owner can answer ${ref}'s request for approval.`);
    // Named, so that an answer written for an earlier question never withdraws a request for approval asked since.
    if (body.waiting_event_id === undefined) {
      throw new TaskConflictError(`${ref} waits for an approval: approve or decline it, or, to talk it over first, answer it on its page, which names the request (waiting_event_id).`);
    }
  }
  if (ask.askedId !== actor.id) {
    throw new ForbiddenError(`${ref} waits for ${ask.askedHandle === null ? "someone else's" : `@${ask.askedHandle}'s`} answer, not yours.`);
  }

  if (named !== undefined) {
    if (named !== ask.eventId) {
      throw new TaskConflictError(`${ref} has been asked again since the question you answer. Read ${ref}, then answer what it asks now.`);
    }
  } else if (actor.kind === "agent" && ask.eventId !== null) {
    // An agent answers what its Run has seen. One that has not seen this question is shown it, like a send
    // the Freshness Gate refuses, and answers again once it has.
    const [question] = await selectMessages(tx).where(eq(messages.id, ask.eventId));
    const cursor = seen ?? { upToSeq: await lastReadSeq(tx, actor.id, task.workroomConversationId), messageIds: [] };
    if (question !== undefined && question.convSeq > cursor.upToSeq && !cursor.messageIds.includes(question.id)) {
      throw new UnseenMessagesError([toMessageDto(question)], false, cursor.upToSeq);
    }
  }

  const discussed = approval ? discussedRequest(ref, ask) : "";
  return updateTask(tx, actor, ref, { status: "in_progress" }, { lead: `answered${askNamed(open, ask)}: ${body.answer}${discussed}`, answering: true, settles: { ask, as: "answered", words: body.answer } });
}

const EXCERPT_LENGTH = 120;

/** The line after an answer to a request for approval: nothing was approved, and which request it was. */
function discussedRequest(ref: string, { seq, note }: OpenAsk): string {
  const first = (note ?? "").split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
  const excerpt = first.length > EXCERPT_LENGTH ? `${first.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…` : first;
  return discussLine(seq === null ? ref : `${ref}:${seq}`, excerpt);
}
