/**
 * The one way a row enters `messages` (docs/DESIGN.md §4.1 item 2): no message is lost to out-of-order commits.
 *
 * Writing takes the transaction-level 64-bit lock on the conversation,
 * `pg_advisory_xact_lock(hashtextextended('conv:' || conv_id::text, 0))` (`lockConversationsInOrder`), then
 * increments `conversations.last_seq` for the message's `conv_seq`, so `conv_seq` is strictly ordered by commit
 * visibility. Only a message with `counts_unread = true` also advances `conversations.last_chat_seq` (and
 * `last_chat_at`), which the inbox compares with each reader's `last_read_seq`.
 */

import { eq, sql } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { recordObligations } from "../obligations/record.ts";
import { quietly } from "../obligations/settle.ts";

export type Message = typeof messages.$inferSelect;

/**
 * A message before it has a place in its conversation. `countsUnread` and
 * `breaksFreshness` are required because they are decisions about meaning
 * (docs/DESIGN.md §4.1), not defaults to fall back on.
 */
export type NewMessage = Omit<typeof messages.$inferInsert, "id" | "convSeq" | "createdAt"> &
  Required<Pick<typeof messages.$inferInsert, "countsUnread" | "breaksFreshness">>;

/**
 * Appends a message and gives it the conversation's next `conv_seq`, and records whom it calls on
 * (obligations/record.ts), in the same transaction.
 *
 * The conversation lock is held until the caller's transaction commits, so no
 * reader ever sees sequence n + 1 before n: a client that fetches "everything
 * after n" cannot miss a message that commits late.
 */
export async function appendMessage(tx: DbTx, message: NewMessage): Promise<Message> {
  await lockConversationsInOrder(tx, [message.conversationId]);

  const nextSeq = sql<number>`${conversations.lastSeq} + 1`;
  const [conversation] = await tx
    .update(conversations)
    .set({
      lastSeq: nextSeq,
      ...(message.countsUnread ? { lastChatSeq: nextSeq, lastChatAt: sql`now()` } : {}),
    })
    .where(eq(conversations.id, message.conversationId))
    .returning({ lastSeq: conversations.lastSeq });
  if (conversation === undefined) {
    throw new ConversationNotFoundError(message.conversationId);
  }

  const [stored] = await tx
    .insert(messages)
    .values({ ...message, convSeq: conversation.lastSeq })
    .returning();
  if (stored === undefined) {
    throw new Error("INSERT ... RETURNING produced no row");
  }
  await quietly(tx, "message", (savepoint) => recordObligations(savepoint, stored));
  return stored;
}
