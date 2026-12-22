/**
 * The places that refer to a Task, a Doc or a thread's message, given with a page of its conversation when
 * `pier read` asks for them (`?refs=all|new`, T-218): the newest of all, or only those new since it last asked.
 *
 * "Since" is a time kept on the reader's `read_states` row of that conversation (`updated_at`), which only this
 * writes: `-infinity` on a new row, so a first read lists everything. Rows from before T-218 start from the time of
 * their last change then, which may have been a delivery or a follow. Messages and Doc versions carry the time their transaction began, so one that began before a read and
 * commits after it has an earlier time than the read: the time kept is therefore no later than the start of any
 * transaction still open when the read looked (`pg_stat_activity`), so such a place is new to the next read and
 * never lost. The price, chosen by the owner (T-218 [14]): a place committed while another transaction was open
 * may be listed by two reads in a row.
 *
 * All of it runs in the read's transaction, under the row's lock: a failed read changes nothing, and two reads by
 * one reader take turns.
 */

import { and, eq, sql } from "drizzle-orm";

import { DEFAULT_REFS_PAGE, type RefsResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { VisibleConversation } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, messages, readStates } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { heldConversations } from "../conversations/readState.ts";
import { byPlace, conversationDto, resolve, sourcesOf, writtenForms } from "./refs.ts";

export type RefsWithRead = "all" | "new";

export async function refsWithRead(tx: DbTx, reader: Actor, conversation: VisibleConversation, which: RefsWithRead): Promise<RefsResponse> {
  if (conversation.kind !== "task" && conversation.kind !== "doc" && conversation.kind !== "thread") {
    throw new InvalidRequestError(
      `refs= comes with a Task, a Doc or a thread, and ${conversation.target} is none of them. pier read <message> --refs lists what refers to a message.`,
    );
  }
  // A thread deleted meanwhile keeps no read state, nor the message it was under (conversations/readState.ts,
  // `heldConversations`): held before either is read.
  if (conversation.kind === "thread" && !(await heldConversations(tx, [conversation.id])).has(conversation.id)) {
    throw new ConversationNotFoundError(conversation.target);
  }
  // What is referred to is the message a thread is under, named by its conversation's id: a thread's own target
  // names that message only while its channel is not archived (`targetFor`), and is the thread's bare id after.
  const named = await resolve(tx, reader, conversation.kind === "thread" ? await messageUnder(tx, conversation.id) : conversation.target);
  const ofRow = and(eq(readStates.actorId, reader.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversation.id));

  // Takes the row's lock, making it if need be, as a read moving the cursor makes it (following nothing).
  const [held] = await tx
    .insert(readStates)
    .values({ actorId: reader.id, targetKind: "conv", targetId: conversation.id, following: false })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { updatedAt: sql`${readStates.updatedAt}` },
    })
    .returning({ since: sql<string>`${readStates.updatedAt}::text` });
  if (held === undefined) throw new Error("Upserting a read state returned no row");

  // Looked at before the places are, so that what is not committed by then begins no earlier than this time.
  const [looked] = await tx
    .select({ at: sql<string>`least(clock_timestamp(), min(xact_start))::text` })
    .from(sql`pg_stat_activity`)
    .where(sql`datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`);
  const shownUpTo = looked?.at;
  if (shownUpTo === undefined) throw new Error("Reading the open transactions returned no row");

  const forms = await writtenForms(tx, reader, named);
  // One row per place, as the full read lists them (T-219); with "new", counting only the new references there.
  const sources = byPlace(await sourcesOf(tx, reader, forms, named.message?.id, which === "new" ? held.since : undefined));

  // Never back: an earlier read by the same reader may have kept a later time while this one waited for the lock.
  await tx
    .update(readStates)
    .set({ updatedAt: sql`GREATEST(${readStates.updatedAt}, ${shownUpTo}::timestamptz)` })
    .where(ofRow);

  return {
    ref: named.ref,
    conversation: conversationDto(named.conversation),
    ...(named.message === undefined ? {} : { message: named.message }),
    sources: sources.slice(0, DEFAULT_REFS_PAGE),
    total: sources.length,
    offset: 0,
  };
}

/** `<conversation id>:<n>`, the message the thread is under, as `resolve` reads it in any conversation the reader may see. */
async function messageUnder(tx: DbTx, threadId: string): Promise<string> {
  const [under] = await tx
    .select({ conversationId: conversations.parentConversationId, seq: messages.convSeq })
    .from(conversations)
    .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
    .where(eq(conversations.id, threadId));
  if (under === undefined || under.conversationId === null) throw new Error(`Thread ${threadId} is under no message`);
  return `${under.conversationId}:${under.seq}`;
}
