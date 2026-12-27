/**
 * Which comments on a Doc an agent has answered by comments, so that it is not woken for them again (T-2183).
 *
 * A reply names the comment it answers, so its writer has read that one, whatever its Run is known to have seen of the
 * Doc's conversation. Publishing files it under its thread's first comment, so the review's message keeps which it was.
 */

import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { docComments, messages } from "../db/schema.ts";
import { isServedBy } from "../messages/readElsewhere.ts";
import type { LockedDoc } from "./docLock.ts";

/** Metadata on the message of an agent's review: the ids of the comments it answers, where that counts (`answersCounted`). */
export const DOC_REVIEW_ANSWERS_KEY = "answers";

/**
 * The comments these drafts of the writer's answer. None for a person, and none from a Run that Pier does not wake in
 * the Doc's conversation, as a Task's: like a message it sends there, that answers nothing for the agent (T-572).
 */
export async function answersCounted(tx: DbTx, writer: Actor, doc: LockedDoc, drafts: readonly { readonly replyToId: string | null }[]): Promise<string[]> {
  const answers = drafts.flatMap(({ replyToId }) => replyToId ?? []);
  if (writer.kind !== "agent" || answers.length === 0) return [];
  return doc.run === undefined || (await isServedBy(tx, writer.id, doc.run, doc.conversationId)) ? answers : [];
}

/**
 * Of the messages that published the comments in `answers`, those the writer has now answered whole, at once or one
 * comment at a time. Of a review answered in part it may not have seen the rest. Call it once `answers` are stored.
 */
export async function answeredWhole(tx: DbTx, writerId: string, doc: LockedDoc, answers: readonly string[]): Promise<string[]> {
  if (answers.length === 0) return [];
  const reply = alias(messages, "reply");
  const isAnswered = exists(
    tx
      .select({ id: reply.id })
      .from(reply)
      .where(
        and(
          eq(reply.conversationId, doc.conversationId),
          eq(reply.senderId, writerId),
          sql`${reply.convSeq} > ${docComments.eventSeq}`,
          sql`${reply.metadata} -> ${DOC_REVIEW_ANSWERS_KEY}::text ? ${docComments.id}::text`,
        ),
      ),
  );
  const theirReviews = tx.select({ seq: docComments.eventSeq }).from(docComments).where(inArray(docComments.id, [...answers]));
  const rows = await tx
    .select({ id: messages.id })
    .from(docComments)
    .innerJoin(messages, and(eq(messages.conversationId, doc.conversationId), eq(messages.convSeq, docComments.eventSeq)))
    .where(and(eq(docComments.docId, doc.id), inArray(docComments.eventSeq, theirReviews)))
    .groupBy(messages.id)
    .having(sql`bool_and(${isAnswered})`);
  return rows.map(({ id }) => id);
}
