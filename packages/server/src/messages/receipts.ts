/**
 * Receipts on what people write: who a message was meant for, and how far each
 * of them has got with it (`pending`, `received`, `read`).
 *
 * Who it was meant for is fixed when it is sent, so a Task given to someone else
 * later does not change who an earlier message was for. How far they got is
 * written as it happens: `received` when a runtime took input holding the
 * message in full, `read` when the actor read it or a turn given it in full
 * ended well. A read cursor past a message also counts as read, which covers a
 * person reading on the web page.
 */

import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";

import type { ReceiptsQuery } from "@pier/shared/core";
import type { ConversationKind, ReceiptDto, ReceiptState, ReceiptsResponse } from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { findConversation, parseTarget } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messageReceipts, messages, readStates, tasks } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { agentsWokenBy } from "../runs/notWoken.ts";
import { PASSED_REPLY_KEY } from "../runs/wake.ts";
import { repliesCarriedBy } from "./passToTask.ts";

/** The conversations whose receipts a transaction changed, to tell the pages that show them once it commits. */
export type ReceiptChanges = Set<string>;

/** Records who a message a person just sent, already stored in `tx`, is meant for (`recipientsOf`). */
export async function recordRecipients(
  tx: DbTx,
  message: { readonly id: string; readonly senderId: string; readonly mentions: readonly string[] },
  conversation: { readonly id: string; readonly kind: ConversationKind; readonly rootId: string },
): Promise<void> {
  // The same test as waking: a person's message is no hops from a person's, so whoever it would wake, it wakes.
  const woken = (await agentsWokenBy(tx, message.id)).map((agent) => agent.id);
  const recipients = await recipientsOf(tx, message, conversation, woken);
  if (recipients.length === 0) return;
  await tx
    .insert(messageReceipts)
    .values(recipients.map((actorId) => ({ messageId: message.id, actorId })))
    .onConflictDoNothing();
}

/**
 * Who a message a person sends is meant for: the actors it mentions, the other person in a direct conversation or in
 * a thread under one of its messages, whoever has the Task whose conversation it is, and every agent it wakes
 * (`woken`), such as one that watches the channel or follows the thread (T-929). Never the sender.
 */
export async function recipientsOf(
  tx: DbTx,
  message: { readonly senderId: string; readonly mentions: readonly string[] },
  conversation: { readonly id: string; readonly kind: ConversationKind; readonly rootId: string },
  woken: readonly string[],
): Promise<string[]> {
  const recipients = new Set([...message.mentions, ...woken]);
  if (conversation.kind === "dm" || conversation.kind === "thread") {
    // A thread under a direct message is for the other one as much as the direct conversation is.
    const members = await tx
      .select({ actorId: conversationMembers.actorId })
      .from(conversationMembers)
      .innerJoin(conversations, and(eq(conversations.id, conversationMembers.conversationId), eq(conversations.kind, "dm")))
      .where(eq(conversationMembers.conversationId, conversation.kind === "dm" ? conversation.id : conversation.rootId));
    for (const member of members) recipients.add(member.actorId);
  }
  if (conversation.kind === "task") {
    const [task] = await tx
      .select({ assigneeId: tasks.assigneeId })
      .from(tasks)
      .where(eq(tasks.workroomConversationId, conversation.id));
    if (task?.assigneeId != null) recipients.add(task.assigneeId);
  }
  recipients.delete(message.senderId);
  return [...recipients].toSorted();
}

/**
 * The actor's runtime took input that held these messages in full. An event that carried a person's reply into the
 * workroom of the Task reporting in its thread stands for the reply (passToTask.ts).
 */
export async function markReceived(tx: DbTx, actorId: string, given: readonly string[], changes: ReceiptChanges): Promise<void> {
  if (given.length === 0) return;
  const messageIds = [...given, ...(await repliesCarriedBy(tx, given))];
  const changed = await tx
    .update(messageReceipts)
    .set({ receivedAt: sql`now()` })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageReceipts.messageId),
        eq(messageReceipts.actorId, actorId),
        inArray(messageReceipts.messageId, [...messageIds]),
        isNull(messageReceipts.receivedAt),
        isNull(messageReceipts.readAt),
      ),
    )
    .returning({ conversationId: messages.conversationId });
  for (const row of changed) changes.add(row.conversationId);
}

/** The actor read these messages: it was shown them in full and acted on them, or asked for them. As `markReceived` for a carried reply. */
export async function markReadMessages(
  tx: DbTx,
  actorId: string,
  given: readonly string[],
  changes: ReceiptChanges,
): Promise<void> {
  if (given.length === 0) return;
  const messageIds = [...given, ...(await repliesCarriedBy(tx, given))];
  const changed = await tx
    .update(messageReceipts)
    .set({ receivedAt: sql`coalesce(${messageReceipts.receivedAt}, now())`, readAt: sql`now()` })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageReceipts.messageId),
        eq(messageReceipts.actorId, actorId),
        inArray(messageReceipts.messageId, [...messageIds]),
        isNull(messageReceipts.readAt),
      ),
    )
    .returning({ conversationId: messages.conversationId });
  for (const row of changed) changes.add(row.conversationId);
}

/**
 * The actor's read cursor in the conversation reached `seq`: every message meant for it up to there is read, and so is
 * every reply carried into it by then from the thread where its Task reports (passToTask.ts).
 */
export async function markReadThrough(
  tx: DbTx,
  actorId: string,
  conversationId: string,
  seq: number,
  changes: ReceiptChanges,
): Promise<void> {
  const changed = await tx
    .update(messageReceipts)
    .set({ receivedAt: sql`coalesce(${messageReceipts.receivedAt}, now())`, readAt: sql`now()` })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageReceipts.messageId),
        eq(messageReceipts.actorId, actorId),
        isNull(messageReceipts.readAt),
        or(
          and(eq(messages.conversationId, conversationId), lte(messages.convSeq, seq)),
          sql`${messages.id} IN (SELECT ("carrier"."metadata" ->> ${PASSED_REPLY_KEY})::uuid FROM ${messages} AS "carrier"
            WHERE "carrier"."conversation_id" = ${conversationId} AND "carrier"."conv_seq" <= ${seq}
              AND "carrier"."kind" = 'event' AND "carrier"."metadata" ? ${sql.raw(`'${PASSED_REPLY_KEY}'`)})`,
        ),
      ),
    )
    .returning({ conversationId: messages.conversationId });
  for (const row of changed) changes.add(row.conversationId);
}

/** Marks receipts read across a batch of `(conversationId, upToSeq)` cursor snapshots in one query. */
export async function markReadThroughMany(
  tx: DbTx,
  actorId: string,
  snapshots: readonly { readonly id: string; readonly upToSeq: number }[],
  changes: ReceiptChanges,
): Promise<void> {
  if (snapshots.length === 0) return;
  const pairs = sql.join(
    snapshots.map((entry) => sql`(${entry.id}::uuid, ${entry.upToSeq}::bigint)`),
    sql`, `,
  );
  const changed = await tx
    .update(messageReceipts)
    .set({ receivedAt: sql`coalesce(${messageReceipts.receivedAt}, now())`, readAt: sql`now()` })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageReceipts.messageId),
        eq(messageReceipts.actorId, actorId),
        isNull(messageReceipts.readAt),
        sql`EXISTS (
          SELECT 1 FROM (VALUES ${pairs}) AS "snap"("conversation_id", "up_to_seq")
           WHERE "snap"."conversation_id" = ${messages.conversationId} AND ${messages.convSeq} <= "snap"."up_to_seq"
        )`,
      ),
    )
    .returning({ conversationId: messages.conversationId });
  for (const row of changed) changes.add(row.conversationId);
}

const stateOf = (row: { readonly receivedAt: Date | null; readonly readAt: Date | null; readonly cursorPast: boolean }): {
  readonly state: ReceiptState;
  readonly at: Date | null;
} =>
  row.readAt !== null
    ? { state: "read", at: row.readAt }
    : row.cursorPast
      ? { state: "read", at: null }
      : row.receivedAt !== null
        ? { state: "received", at: row.receivedAt }
        : { state: "pending", at: null };

/** The receipts of the messages, by message id. A message without any is left out. */
export async function receiptsOf(db: DbPool, messageIds: readonly string[]): Promise<Map<string, ReceiptDto[]>> {
  const found = new Map<string, ReceiptDto[]>();
  if (messageIds.length === 0) return found;
  const rows = await db
    .select({
      messageId: messageReceipts.messageId,
      actorId: messageReceipts.actorId,
      handle: actors.handle,
      kind: actors.kind,
      receivedAt: messageReceipts.receivedAt,
      readAt: messageReceipts.readAt,
      cursorPast: sql<boolean>`coalesce(${readStates.lastReadSeq} >= ${messages.convSeq}, false)`,
    })
    .from(messageReceipts)
    .innerJoin(messages, eq(messages.id, messageReceipts.messageId))
    .innerJoin(actors, eq(actors.id, messageReceipts.actorId))
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, messageReceipts.actorId),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, messages.conversationId),
      ),
    )
    .where(inArray(messageReceipts.messageId, [...messageIds]))
    .orderBy(asc(messageReceipts.messageId), asc(actors.handle));
  for (const row of rows) {
    const { state, at } = stateOf(row);
    const receipt: ReceiptDto = {
      actor_id: row.actorId,
      handle: row.handle,
      kind: row.kind,
      state,
      ...(at === null ? {} : { at: at.toISOString() }),
    };
    const list = found.get(row.messageId);
    if (list === undefined) found.set(row.messageId, [receipt]);
    else list.push(receipt);
  }
  return found;
}

/** Adds their receipts to the messages that have any. */
export async function withReceipts<T extends { readonly id: string }>(db: DbPool, rows: readonly T[]): Promise<(T & { receipts?: ReceiptDto[] })[]> {
  const receipts = await receiptsOf(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const own = receipts.get(row.id);
    return own === undefined ? row : { ...row, receipts: own };
  });
}

/** `GET /api/conversations/:target/receipts`: the receipts of the messages in a stretch of the conversation. */
export async function readReceipts(db: DbPool, reader: Actor, targetText: string, query: ReceiptsQuery): Promise<ReceiptsResponse> {
  const conversation = await findConversation(db, reader.id, parseTarget(targetText), { observe: isOwnerWebSession(reader) });
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  const inStretch = await db
    .selectDistinct({ id: messages.id })
    .from(messages)
    .innerJoin(messageReceipts, eq(messageReceipts.messageId, messages.id))
    .where(
      and(
        eq(messages.conversationId, conversation.id),
        gte(messages.convSeq, query.from_seq),
        lte(messages.convSeq, query.to_seq),
      ),
    );
  const receipts = await receiptsOf(
    db,
    inStretch.map((row) => row.id),
  );
  return { receipts: Object.fromEntries(receipts) };
}
