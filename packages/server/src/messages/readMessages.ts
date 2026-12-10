import { and, asc, desc, eq, gt, lt } from "drizzle-orm";

import type { ReadMessagesQuery } from "@pier/shared/core";
import type { ReadMessagesResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findConversation, parseTarget, type Target } from "../conversations/access.ts";
import { advanceReadCursor, lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { selectMessages, toMessageDto, type MessageRow } from "./queries.ts";
import { markReadMessages, withReceipts, type ReceiptChanges } from "./receipts.ts";

/**
 * Returns one page of a conversation and, unless the reader only peeks, moves
 * the reader's cursor over it.
 *
 * The cursor means "read without a gap up to here", so it moves only when the
 * page continues from it. Jumping to the newest messages of a long backlog shows
 * them without marking the skipped ones read, and the Freshness Gate, which
 * falls back to this cursor, keeps treating them as unseen.
 */
export async function readMessages(
  tx: DbTx,
  reader: Actor,
  targetText: string,
  query: ReadMessagesQuery,
  changes: ReceiptChanges = new Set(),
): Promise<ReadMessagesResponse> {
  const target = parseTarget(targetText);
  const conversation = await findConversation(tx, reader.id, target);
  if (conversation === undefined) throw await notFound(tx, reader, target, targetText);

  const cursor = await lastReadSeq(tx, reader.id, conversation.id);
  const inConversation = eq(messages.conversationId, conversation.id);
  const after = query.unread === "true" ? cursor : query.after;

  let page: MessageRow[];
  if (after !== undefined) {
    page = await selectMessages(tx)
      .where(and(inConversation, gt(messages.convSeq, after)))
      .orderBy(asc(messages.convSeq))
      .limit(query.limit);
  } else {
    const newestFirst = await selectMessages(tx)
      .where(and(inConversation, query.before === undefined ? undefined : lt(messages.convSeq, query.before)))
      .orderBy(desc(messages.convSeq))
      .limit(query.limit);
    page = newestFirst.toReversed();
  }

  const first = page.at(0);
  const last = page.at(-1);
  const continuesFromCursor = first !== undefined && last !== undefined && first.convSeq <= cursor + 1;
  const reads = query.peek !== "true";

  const readThrough =
    reads && continuesFromCursor && last.convSeq > cursor ? await advanceReadCursor(tx, reader.id, conversation, last.convSeq) : cursor;
  // What was meant for the reader and is on the page has been read, even where the cursor cannot move over it.
  if (reads) {
    await markReadMessages(
      tx,
      reader.id,
      page.map((row) => row.id),
      changes,
    );
  }

  return {
    conversation: {
      id: conversation.id,
      kind: conversation.kind,
      name: conversation.name,
      target: conversation.target,
      ...(conversation.archivedAt === null ? {} : { archived_at: conversation.archivedAt.toISOString() }),
    },
    messages: await withReceipts(tx, page.map(toMessageDto)),
    // A message may have committed after the conversation row was read.
    last_seq: Math.max(conversation.lastSeq, last?.convSeq ?? 0),
    last_read_seq: readThrough,
  };
}

/**
 * Why `target` names nothing the reader can read. A thread is made by its first
 * reply, so the thread under a message the reader can see may not exist yet:
 * then say how to start it, keeping the same error. Anywhere else, including a
 * message the reader cannot see or that does not exist, the text stays the
 * usual one, so it tells nothing about what the reader cannot see.
 */
async function notFound(tx: DbTx, reader: Actor, target: Target, targetText: string): Promise<ConversationNotFoundError> {
  if (target.type !== "thread") return new ConversationNotFoundError(targetText);
  const channel = await findConversation(
    tx,
    reader.id,
    target.channelId !== undefined ? { type: "id", id: target.channelId } : { type: "channel", name: target.channel ?? "" },
  );
  if (channel === undefined || (channel.kind !== "channel" && channel.kind !== "private")) return new ConversationNotFoundError(targetText);
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, channel.id), eq(messages.convSeq, target.seq)));
  if (message === undefined) return new ConversationNotFoundError(targetText);
  const channelLabel = target.channel !== undefined ? `#${target.channel}` : channel.target;
  return new ConversationNotFoundError(
    targetText,
    `Message ${target.seq} of ${channelLabel} has no replies yet, so ${targetText} has nothing to read. Send to ${targetText} to start its thread.`,
  );
}
