import { and, desc, eq, sql } from "drizzle-orm";

import type { ThreadsResponse } from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, messages } from "../db/schema.ts";
import { ConversationNotFoundError } from "../errors.ts";
import { findConversation, isThreadParent, parseTarget } from "./access.ts";

/** `GET /api/conversations/:target/threads` lists at most this many, under the newest messages. */
const MAX_THREADS_LISTED = 500;

/** The threads under the messages of a channel or a direct conversation, with total entries and real `chat` reply counts for each. */
export async function listThreads(db: DbPool, actor: Actor, targetText: string): Promise<ThreadsResponse> {
  const conversation = await findConversation(db, actor.id, parseTarget(targetText), { observe: isOwnerWebSession(actor) });
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  if (!isThreadParent(conversation.kind)) return { threads: [] };

  const page = db.$with("thread_page").as(
    db.select({ id: conversations.id, seq: messages.convSeq, replies: conversations.lastSeq })
      .from(conversations)
      .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, conversation.id)))
      .orderBy(desc(messages.convSeq))
      .limit(MAX_THREADS_LISTED),
  );
  // Restrict the aggregate to this page even when most chat messages belong to other channels.
  const counts = db
    .select({ conversationId: messages.conversationId, count: sql<number>`count(*)::int`.as("chat_count") })
    .from(messages)
    .where(and(eq(messages.kind, "chat"), sql`${messages.conversationId} = ANY(ARRAY(SELECT ${page.id} FROM ${page}))`))
    .groupBy(messages.conversationId)
    .as("reply_counts");
  const rows = await db
    .with(page)
    .select({ id: page.id, seq: page.seq, replies: page.replies, chatReplies: sql<number>`coalesce(${counts.count}, 0)` })
    .from(page)
    .leftJoin(counts, eq(counts.conversationId, page.id))
    .orderBy(desc(page.seq));
  return {
    threads: rows.map(({ id, seq, replies, chatReplies }) => ({
      seq,
      // Archived channels release their `#name`: address their historical threads by immutable thread id. The target
      // of a direct conversation the owner looks on at is its id already, so its threads are `<id>:<seq>`.
      target: conversation.archivedAt === null ? `${conversation.target}:${seq}` : id,
      replies,
      chat_replies: chatReplies,
    })),
  };
}
