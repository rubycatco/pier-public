/**
 * What a person has read is done with (T-1254): a person owes a message a look, so once it lies behind the cursor it is
 * read by, its open `turn` row is settled as read. The inbox and Web Push look at the cursor themselves
 * (inbox/needsMe.ts), so nothing waits for this: it keeps the record from growing with all a person ever read. What asks
 * them a question stays open, read or not, and an agent's rows are settled by its turns alone (settle.ts).
 */

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { DbPool } from "../db/client.ts";
import { actors, conversations, docs, messages, obligations, readStates } from "../db/schema.ts";
import { docRead, pastCursorSql } from "../inbox/needsMe.ts";

export async function settleReadByPeople(db: DbPool): Promise<void> {
  const read = db
    .select({ id: obligations.id })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "human")))
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .leftJoin(readStates, and(eq(readStates.actorId, actors.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)))
    .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
    .leftJoin(docRead, and(eq(docRead.actorId, actors.id), eq(docRead.targetKind, "doc"), eq(docRead.targetId, docs.id)))
    .where(and(eq(obligations.kind, "turn"), isNull(obligations.settledAt), sql`NOT ${pastCursorSql({ kind: "human" })}`));
  await db
    .update(obligations)
    .set({ settledAt: sql`now()`, settledHow: "read" })
    .where(and(inArray(obligations.id, read), isNull(obligations.settledAt)));
}
