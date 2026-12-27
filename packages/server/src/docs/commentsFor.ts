/** Whom a published review of a Doc is for, as its message in the Doc's conversation keeps it, and what of that a reader has not seen. */

import { and, eq, or, sql, type SQL } from "drizzle-orm";

import type { DocCommentsResponse, DocDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { messages, readStates } from "../db/schema.ts";

/**
 * Metadata written on a published Doc review message alongside `doc_review`: the visible actors
 * explicitly `@mentioned` in the published comments or whose specific comment was directly replied to.
 */
export const DOC_REVIEW_DIRECT_FOR_KEY = "direct_for";
/** On a published review, for each of `direct_for`: the number of the first comment for them (push/delivery.ts). */
export const DOC_REVIEW_DIRECT_COMMENT_KEY = "direct_comment";
/** That number for the actor, on a review in scope as `messages`; null where it has none, as on one from before it was kept. */
export const commentForSql = (actorId: string): SQL<number | null> =>
  sql<number | null>`(${messages.metadata} -> ${DOC_REVIEW_DIRECT_COMMENT_KEY}::text ->> ${actorId}::text)::int`;

/** How many reviews that name the reader they have not seen, and the comments among them that are for them, by number. */
export async function unseenCommentsOf(
  tx: DbTx,
  reader: Pick<Actor, "id" | "kind">,
  doc: DocDto,
): Promise<Pick<DocCommentsResponse, "unseen_comments" | "for_me">> {
  const actorId = reader.id;
  const states = await tx
    .select({
      targetKind: readStates.targetKind,
      lastReadSeq: readStates.lastReadSeq,
      following: readStates.following,
    })
    .from(readStates)
    .where(
      and(
        eq(readStates.actorId, actorId),
        or(
          and(eq(readStates.targetKind, "doc"), eq(readStates.targetId, doc.id)),
          and(eq(readStates.targetKind, "conv"), eq(readStates.targetId, doc.conversation_id)),
        ),
      ),
    );
  const docSeenSeq = states.find((row) => row.targetKind === "doc")?.lastReadSeq ?? 0;
  const convState = states.find((row) => row.targetKind === "conv");
  const convSeenSeq = convState?.lastReadSeq ?? 0;
  const following = convState?.following === true;
  if (!following) return { unseen_comments: 0, ...(reader.kind === "human" ? { for_me: [] } : {}) };
  const effectiveSeenSeq = Math.max(docSeenSeq, convSeenSeq);
  const number = commentForSql(actorId);
  const [unseen] = await tx
    .select({
      count: sql<number>`count(*)::int`,
      forMe: sql<readonly number[]>`coalesce(json_agg(${number} ORDER BY ${messages.convSeq}) FILTER (WHERE ${number} IS NOT NULL), '[]'::json)`,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, doc.conversation_id),
        sql`${messages.convSeq} > ${effectiveSeenSeq}`,
        eq(messages.countsUnread, true),
        sql`${messages.senderId} <> ${actorId}`,
        sql`${messages.metadata} ? 'doc_review'`,
        sql`${actorId} = ANY(${messages.mentions})`,
      ),
    );
  return { unseen_comments: unseen?.count ?? 0, ...(reader.kind === "human" ? { for_me: unseen?.forMe ?? [] } : {}) };
}
