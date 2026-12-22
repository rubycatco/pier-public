import { and, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { InboxReadKind, MarkAllReadResponse, MarkReadResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { conversations, docs, messages, readStates } from "../db/schema.ts";
import { ConversationNotFoundError, ForbiddenError } from "../errors.ts";
import { isInboxMessageUnreadSql } from "../inbox/needsMe.ts";
import { notWrittenBy } from "../messages/byServer.ts";
import { markReadThrough, markReadThroughMany, type ReceiptChanges } from "../messages/receipts.ts";
import { findConversation, isRootOfConversation, parseTarget, root, visibleTo } from "./access.ts";
import { advanceReadCursor, heldConversations } from "./readState.ts";

const BATCH_CHUNK_SIZE = 500;
const docRead = alias(readStates, "doc_read");

/**
 * Moves a person's read cursor to `upToSeq`, over whatever lies between: a
 * person sees the conversation on a screen, and says so. An agent's cursor is
 * what the Freshness Gate falls back on, so it moves only over what the agent
 * was actually given.
 */
export async function markRead(
  tx: DbTx,
  reader: Actor,
  targetText: string,
  upToSeq: number,
  changes: ReceiptChanges = new Set(),
): Promise<MarkReadResponse> {
  if (reader.kind !== "human") {
    throw new ForbiddenError("Only people mark a conversation read. An agent reads it: pier read <target> --unread");
  }
  const conversation = await findConversation(tx, reader.id, parseTarget(targetText));
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  // Never past the end: what arrives later is not read yet.
  const seq = Math.min(upToSeq, conversation.lastSeq);
  const lastReadSeq = await advanceReadCursor(tx, reader.id, conversation, seq);
  await markReadThrough(tx, reader.id, conversation.id, lastReadSeq, changes);
  return { last_read_seq: lastReadSeq };
}

export interface MarkAllReadOptions {
  readonly changes?: ReceiptChanges;
  /** Runs after the sequence snapshot is taken and before cursors advance, for concurrency tests. */
  readonly afterSnapshot?: () => Promise<void>;
}

/**
 * Advances a person's conversation read cursor across all visible, followed conversations of
 * `kind` (`task` or `doc`) using a sequence snapshot taken first, so messages arriving meanwhile
 * stay unread. Syncs message receipts and leaves Task waiting state and Doc comment-fetch cursors
 * (`target_kind = 'doc'`) untouched.
 */
export async function markAllRead(
  db: DbPool,
  reader: Actor,
  kind: InboxReadKind,
  options: MarkAllReadOptions = {},
): Promise<MarkAllReadResponse> {
  if (reader.kind !== "human") {
    throw new ForbiddenError("Only people mark conversations read. An agent reads them: pier read <target> --unread");
  }
  const lastRead = sql`coalesce(${readStates.lastReadSeq}, 0)`;
  const snapshot =
    kind === "task"
      ? await db
          .select({ id: conversations.id, upToSeq: conversations.lastSeq })
          .from(conversations)
          .innerJoin(root, isRootOfConversation)
          .innerJoin(
            readStates,
            and(
              eq(readStates.actorId, reader.id),
              eq(readStates.targetKind, "conv"),
              eq(readStates.targetId, conversations.id),
              eq(readStates.following, true),
            ),
          )
          .where(
            and(
              eq(conversations.kind, "task"),
              isNull(conversations.archivedAt),
              gt(conversations.lastChatSeq, lastRead),
              visibleTo(reader.id),
              sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.conversationId} = ${conversations.id} AND ${messages.convSeq} > ${lastRead} AND ${messages.countsUnread} AND ${notWrittenBy(reader.id)})`,
            ),
          )
      : await db
          .select({ id: conversations.id, upToSeq: conversations.lastSeq })
          .from(conversations)
          .innerJoin(root, isRootOfConversation)
          .innerJoin(docs, eq(docs.conversationId, conversations.id))
          .innerJoin(
            readStates,
            and(
              eq(readStates.actorId, reader.id),
              eq(readStates.targetKind, "conv"),
              eq(readStates.targetId, conversations.id),
              or(eq(readStates.following, true), and(isNotNull(readStates.pinnedAt), ne(docs.status, "archived"))),
            ),
          )
          .leftJoin(
            docRead,
            and(
              eq(docRead.actorId, reader.id),
              eq(docRead.targetKind, "doc"),
              eq(docRead.targetId, docs.id),
            ),
          )
          .where(
            and(
              eq(conversations.kind, "doc"),
              isNull(conversations.archivedAt),
              gt(conversations.lastChatSeq, lastRead),
              visibleTo(reader.id),
              sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isInboxMessageUnreadSql(reader)})`,
            ),
          );

  if (options.afterSnapshot !== undefined) await options.afterSnapshot();
  if (snapshot.length === 0) return { marked: 0 };

  const changes = options.changes ?? new Set();
  await db.transaction(async (tx) => {
    for (let offset = 0; offset < snapshot.length; offset += BATCH_CHUNK_SIZE) {
      // A thread deleted since the snapshot keeps no read state (readState.ts, `heldConversations`).
      const there = await heldConversations(
        tx,
        snapshot.slice(offset, offset + BATCH_CHUNK_SIZE).map((entry) => entry.id),
      );
      const chunk = snapshot.slice(offset, offset + BATCH_CHUNK_SIZE).filter((entry) => there.has(entry.id));
      if (chunk.length === 0) continue;
      await tx
        .insert(readStates)
        .values(
          chunk.map((entry) => ({
            actorId: reader.id,
            targetKind: "conv" as const,
            targetId: entry.id,
            lastReadSeq: entry.upToSeq,
            following: true,
          })),
        )
        .onConflictDoUpdate({
          target: [readStates.actorId, readStates.targetKind, readStates.targetId],
          set: {
            lastReadSeq: sql`GREATEST(${readStates.lastReadSeq}, excluded.last_read_seq)`,
          },
        });
      await markReadThroughMany(tx, reader.id, chunk, changes);
    }
  });
  return { marked: snapshot.length };
}
