/**
 * Later (T-687, docs/DESIGN.md §4.7 item 8): a person puts off what waits on them in one conversation, a Task's
 * question or approval, a request in a message, a message or a Doc comment for them, for a chosen time.
 * Decisions can also stay under Someday without a reminder. Stored as a member's own
 * attribute, `read_states.later_until` with `later_seq`, on the row the inbox already reads; nothing else changes:
 * the Task still waits on them, unread stays unread, no agent is told or woken.
 *
 * - It holds only what they saw: the request names the question (`waiting_event_id`) and the newest message that
 *   needed them (`seq`) on their screen, and is refused when something newer needs them there.
 * - Something new that needs them there brings it back at once and rings for itself (`bringBackForNews`, from
 *   push/queue.ts): a new question, a new mention, a new direct message, a new Doc comment for them. Chat that does
 *   not need them leaves it put off.
 * - When it comes due (`returnDueLater`, from the push loop), one transaction clears it, looks again at what it put
 *   off, and queues at most one push for it as when it first needed them: the question, then a request, then a
 *   message. Answered, decided, asked again, read or gone by then, nothing rings.
 * - "Bring back" clears it and rings nothing. Putting off drops the pushes still waiting to tell of it.
 *
 * Only a person's own web session sets or clears it; agents and API tokens are refused.
 */

import { and, asc, desc, eq, inArray, isNotNull, lte, notExists, sql } from "drizzle-orm";

import { parseWith } from "@pier/shared/core";
import { laterSeconds, SOMEDAY, type LaterResponse } from "@pier/shared/protocol";
import { z } from "zod";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, pushDeliveries, pushSubscriptions, readStates, tasks, webSessions } from "../db/schema.ts";
import { ConversationNotFoundError, ForbiddenError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { enqueueReturnPush } from "../push/queue.ts";
import { openAsksOf } from "../tasks/asks.ts";
import { newestNeedingMessage, requestAsksSql, taskAsksSql } from "./needsMe.ts";

const setLaterBodySchema = z.strictObject({
  for: z.string().transform((value, ctx) => {
    if (value === "someday") return value;
    const seconds = laterSeconds(value);
    if (seconds !== undefined) return seconds;
    ctx.addIssue({ code: "custom", message: "Use whole hours, days or weeks up to 365 days (2h, 3d, 4w), or someday." });
    return z.NEVER;
  }),
  waiting_event_id: z.string().nullable().optional(),
  seq: z.number().int().nonnegative().nullable().optional(),
});

/** How many come due at once in one pass; the rest wait for the next pass, 3 seconds on. */
const RETURN_BATCH = 50;

interface WhatNeeds {
  /** The Task's question or approval waiting on them in its workroom: the newest, when it asks them several (tasks/asks.ts). */
  readonly question?: { readonly id: string; readonly seq: number; readonly senderId: string } | undefined;
  /** The newest request in a message there that still waits for their decision, read or not (requests.ts). */
  readonly request?: { readonly id: string; readonly seq: number; readonly senderId: string } | undefined;
  /** The newest unread message there that needs them (needsMe.ts). */
  readonly message?: { readonly id: string; readonly seq: number; readonly senderId: string } | undefined;
}

const waitingRequestIn = (actorId: string, conversationId: string) => and(
  eq(messages.conversationId, conversationId), requestAsksSql(actorId),
);

/** What waits on the person in the conversation now, as the inbox and Web Push see it. */
async function whatNeeds(db: DbPool | DbTx, actor: Pick<Actor, "id" | "kind">, conversationId: string): Promise<WhatNeeds> {
  const [asking] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(
      eq(tasks.workroomConversationId, conversationId), taskAsksSql(actor.id),
      sql`${conversations.archivedAt} IS NULL`, visibleTo(actor.id),
    ));
  const asks = asking === undefined ? [] : ((await openAsksOf(db, [asking.id])).get(asking.id) ?? []);
  const question = asks
    .flatMap(({ eventId: id, seq, byId: senderId, askedId }) => (id === null || seq === null || senderId === null || askedId !== actor.id ? [] : [{ id, seq, senderId }]))
    .at(-1);
  const [request] = await db
    .select({ id: messages.id, seq: messages.convSeq, senderId: messages.senderId })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(waitingRequestIn(actor.id, conversationId), isNotArchived, visibleTo(actor.id)))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  const newest = await newestNeedingMessage(db, actor, conversationId);
  const [message] = newest === undefined ? [] : await db
    .select({ id: messages.id, seq: messages.convSeq, senderId: messages.senderId })
    .from(messages).where(eq(messages.id, newest.id));
  return { question, request, message };
}

function refuseUnlessOwnWebSession(actor: Actor): void {
  if (actor.kind !== "human" || actor.webSession !== true) {
    throw new ForbiddenError("Only a person, in the web app, can put off what waits on them.");
  }
}

async function conversationOf(tx: DbTx, actor: Actor, conversationId: string) {
  const notFound = new ConversationNotFoundError(conversationId);
  if (!isUuid(conversationId)) throw notFound;
  const conversation = await findConversation(tx, actor.id, { type: "id", id: conversationId.toLowerCase() });
  if (conversation === undefined) throw notFound;
  return conversation;
}

/** `PUT /api/inbox/later/:conversationId`. */
export async function setLater(tx: DbTx, actor: Actor, conversationId: string, body: unknown): Promise<LaterResponse> {
  refuseUnlessOwnWebSession(actor);
  const parsed = parseWith(setLaterBodySchema, body);
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  const conversation = await conversationOf(tx, actor, conversationId);
  // A message or a question appended meanwhile holds this lock until it commits: either it is seen below, or it
  // comes after and brings this back (push/queue.ts).
  await lockConversationsInOrder(tx, [conversation.id]);
  const { question, request, message } = await whatNeeds(tx, actor, conversation.id);
  if (question === undefined && request === undefined && message === undefined) {
    throw new InvalidRequestError(`Nothing in ${conversation.target} waits on you now.`);
  }
  const seen = parsed.value;
  if (seen.for === "someday" && question === undefined && request === undefined) {
    throw new InvalidRequestError("Only a pending decision can be put off until Someday.");
  }
  const sameQuestion = question === undefined || question.id === seen.waiting_event_id?.toLowerCase();
  // What came before the question they saw was there when they saw it.
  const seenUpTo = Math.max(seen.seq ?? 0, question === undefined ? 0 : question.seq);
  if (!sameQuestion || (message !== undefined && message.seq > seenUpTo) || (request !== undefined && request.seq > seenUpTo)) {
    throw new InvalidRequestError(`Something newer in ${conversation.target} waits on you: look at it before putting it off.`);
  }
  const laterSeq = Math.max(question?.seq ?? 0, request?.seq ?? 0, message?.seq ?? 0);
  const laterUntil = seen.for === "someday" ? sql`${SOMEDAY}::timestamptz` : sql`now() + make_interval(secs => ${seen.for})`;
  const [state] = await tx
    .insert(readStates)
    .values({
      actorId: actor.id, targetKind: "conv", targetId: conversation.id,
      // A row it had none of starts as it would have read without one. A Task's workroom, a followed Doc or a
      // thread with a mention for them always has one by now.
      following: conversation.kind === "channel" || conversation.kind === "private" || conversation.kind === "dm",
      laterUntil, laterSeq,
    })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { laterUntil, laterSeq },
    })
    .returning({ laterUntil: readStates.laterUntil });
  // Include retries. After a silent return they could otherwise ring for the question or a newer mention.
  await tx.delete(pushDeliveries).where(and(
    inArray(pushDeliveries.eventId, tx.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversation.id))),
    inArray(pushDeliveries.subscriptionId, tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
      .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId)).where(eq(webSessions.actorId, actor.id))),
  ));
  return { conversation_id: conversation.id, later_until: state?.laterUntil?.toISOString() ?? null };
}

/** `DELETE /api/inbox/later/:conversationId`: back to "Waiting on you" now, ringing nothing. */
export async function bringBack(tx: DbTx, actor: Actor, conversationId: string): Promise<LaterResponse> {
  refuseUnlessOwnWebSession(actor);
  const conversation = await conversationOf(tx, actor, conversationId);
  await tx.update(readStates).set({ laterUntil: null, laterSeq: null }).where(and(
    eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversation.id),
  ));
  return { conversation_id: conversation.id, later_until: null };
}

/**
 * Under the conversation lock, after recording a decision. Other approvals stay under Someday until the
 * last one is decided. Release any ordinary unread messages held with them then.
 */
export async function clearSomedayAfterDecision(tx: DbTx, actorId: string, conversationId: string): Promise<void> {
  await tx.update(readStates).set({ laterUntil: null, laterSeq: null }).where(and(
    eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId),
    sql`${readStates.laterUntil} = ${SOMEDAY}::timestamptz`,
    notExists(tx.select({ id: messages.id }).from(messages).where(waitingRequestIn(actorId, conversationId))),
  ));
}

/**
 * Brings back what came due, at most `RETURN_BATCH` at a time, and queues one push for each that still waits on its
 * person as it did when put off. Returns who and where, so their pages can look again.
 */
export async function returnDueLater(db: DbPool): Promise<{ readonly actorId: string; readonly conversationId: string }[]> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ actorId: readStates.actorId, conversationId: readStates.targetId, laterSeq: readStates.laterSeq, kind: actors.kind })
      .from(readStates)
      .innerJoin(actors, eq(actors.id, readStates.actorId))
      .where(and(
        isNotNull(readStates.laterUntil), lte(readStates.laterUntil, sql`now()`), eq(readStates.targetKind, "conv"),
        sql`${readStates.laterUntil} <> ${SOMEDAY}::timestamptz`,
      ))
      .orderBy(asc(readStates.laterUntil))
      .limit(RETURN_BATCH)
      .for("update", { of: readStates, skipLocked: true });
    for (const row of due) {
      await tx.update(readStates).set({ laterUntil: null, laterSeq: null }).where(and(
        eq(readStates.actorId, row.actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, row.conversationId),
      ));
      if (row.kind !== "human") continue;
      const { question, request, message } = await whatNeeds(tx, { id: row.actorId, kind: row.kind }, row.conversationId);
      const laterSeq = row.laterSeq ?? 0;
      // Only what was put off: anything newer brought it back already and rang for itself. A request rings as itself,
      // read or not, while it still waits (push/delivery.ts); one decided or asked again meanwhile rings nothing.
      if (question !== undefined && question.seq <= laterSeq) {
        await enqueueReturnPush(tx, row.actorId, { id: question.id, senderId: question.senderId });
      } else if (request !== undefined && request.seq <= laterSeq) {
        await enqueueReturnPush(tx, row.actorId, { id: request.id, senderId: request.senderId });
      } else if (message !== undefined && message.seq <= laterSeq) {
        await enqueueReturnPush(tx, row.actorId, { id: message.id, senderId: message.senderId, conversationId: row.conversationId });
      }
    }
    return due.map(({ actorId, conversationId }) => ({ actorId, conversationId }));
  });
}
