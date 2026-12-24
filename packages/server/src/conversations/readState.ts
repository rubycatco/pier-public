import { and, eq, inArray, sql } from "drizzle-orm";

import type { ConversationKind } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { conversations, readStates } from "../db/schema.ts";

const ofConversation = (actorId: string, conversationId: string) =>
  and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId));

/**
 * Of these conversations, those still there, each held against being deleted until this transaction ends (KEY SHARE on
 * its row). `read_states.target_id` has no foreign key, so whatever writes a read cursor or a follow of a thread holds
 * the thread first: the owner's deleting it (threadDelete.ts) takes the row FOR UPDATE before it deletes the thread's
 * read states, so such a write either commits before and is deleted with them, or comes after and writes nothing.
 * Holding it conflicts with nothing else: writing a message takes only FOR NO KEY UPDATE.
 */
export async function heldConversations(tx: DbTx, conversationIds: readonly string[]): Promise<Set<string>> {
  if (conversationIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(inArray(conversations.id, [...new Set(conversationIds)]))
    .orderBy(conversations.id)
    .for("key share");
  return new Set(rows.map((row) => row.id));
}

/** How far the actor has read this conversation without a gap; 0 when never. */
export async function lastReadSeq(db: DbPool, actorId: string, conversationId: string): Promise<number> {
  const [state] = await db
    .select({ lastReadSeq: readStates.lastReadSeq })
    .from(readStates)
    .where(ofConversation(actorId, conversationId));
  return state?.lastReadSeq ?? 0;
}

/**
 * Moves the actor's read cursor forward to `seq`; it never moves back. Returns
 * where the cursor is afterwards. Reading a thread or a Task's workroom does not
 * follow it: only posting in it, being mentioned there, or having the Task does.
 */
export async function advanceReadCursor(
  tx: DbTx,
  actorId: string,
  conversation: { readonly id: string; readonly kind: ConversationKind },
  seq: number,
): Promise<number> {
  // Only a thread is ever deleted: held as `heldConversations` says, and gone, nothing is written.
  if (conversation.kind === "thread" && !(await heldConversations(tx, [conversation.id])).has(conversation.id)) return seq;
  const [state] = await tx
    .insert(readStates)
    .values({
      actorId,
      targetKind: "conv",
      targetId: conversation.id,
      lastReadSeq: seq,
      following: !isFollowedByChoice(conversation.kind),
    })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { lastReadSeq: sql`GREATEST(${readStates.lastReadSeq}, excluded.last_read_seq)` },
    })
    .returning({ lastReadSeq: readStates.lastReadSeq });
  if (state === undefined) throw new Error("Upserting a read cursor returned no row");
  return state.lastReadSeq;
}

/**
 * Threads, Task workrooms and Docs' conversations have no members: their news
 * reaches the inbox of whoever follows them.
 */
export const isFollowedByChoice = (kind: ConversationKind): boolean =>
  kind === "thread" || kind === "task" || kind === "doc";

/**
 * Makes the actors follow a thread, a Task's workroom or a Doc's conversation, so its new messages reach their inbox,
 * and a thread's replies wake an agent. One that follows again after it stopped is not woken for what was said
 * meanwhile: that stays unread, and only what is said from now on wakes it for following.
 */
export async function follow(tx: DbTx, actorIds: readonly string[], conversationId: string): Promise<void> {
  if (actorIds.length === 0) return;
  if (!(await heldConversations(tx, [conversationId])).has(conversationId)) return;
  await tx
    .insert(readStates)
    .values(actorIds.map((actorId) => ({ actorId, targetKind: "conv" as const, targetId: conversationId, following: true })))
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: {
        following: true,
        repliesWakeAfterSeq: sql`CASE WHEN ${readStates.following} THEN ${readStates.repliesWakeAfterSeq}
          ELSE GREATEST(coalesce(${readStates.repliesWakeAfterSeq}, 0), (SELECT ${conversations.lastSeq} FROM ${conversations} WHERE ${conversations.id} = ${conversationId})) END`,
      },
    });
}

/** Takes the actor's read state there and changes nothing, for who settles what it owes there next (obligations/settle.ts). */
export async function holdReadState(tx: DbTx, actorId: string, conversationId: string): Promise<void> {
  await tx.select({ actorId: readStates.actorId }).from(readStates).where(ofConversation(actorId, conversationId)).for("no key update");
}

/**
 * Gives the actors a read cursor in the thread, Task workroom or Doc conversation that does not follow it, unless
 * they have one: what then reaches them there, such as a mention by `@all`, does not make them follow it, as a
 * cursor first made when it is delivered would (mentionAll.ts).
 */
export async function notFollowing(tx: DbTx, actorIds: readonly string[], conversationId: string): Promise<void> {
  if (actorIds.length === 0) return;
  if (!(await heldConversations(tx, [conversationId])).has(conversationId)) return;
  await tx
    .insert(readStates)
    .values(actorIds.map((actorId) => ({ actorId, targetKind: "conv" as const, targetId: conversationId, following: false })))
    .onConflictDoNothing({ target: [readStates.actorId, readStates.targetKind, readStates.targetId] });
}

/** Stops the actor following a thread: its replies no longer reach the actor's inbox, nor wake it unless they name it. */
export async function unfollow(tx: DbTx, actorId: string, conversationId: string): Promise<void> {
  if (!(await heldConversations(tx, [conversationId])).has(conversationId)) return;
  await tx
    .insert(readStates)
    .values({ actorId, targetKind: "conv", targetId: conversationId, following: false })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { following: false },
    });
}
