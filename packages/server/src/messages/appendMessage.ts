import { eq, sql } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";

export type Message = typeof messages.$inferSelect;

/**
 * A message before it has a place in its conversation. `countsUnread` and
 * `breaksFreshness` are required because they are decisions about meaning
 * (docs/DESIGN.md §4.1), not defaults to fall back on.
 */
export type NewMessage = Omit<typeof messages.$inferInsert, "id" | "convSeq" | "createdAt"> &
  Required<Pick<typeof messages.$inferInsert, "countsUnread" | "breaksFreshness">>;

/**
 * Appends a message and gives it the conversation's next `conv_seq`.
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
  return stored;
}
