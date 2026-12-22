/**
 * Saved messages (T-410): an actor keeps a message to come back to, and the web page lists them in Saved, the
 * newest first. Saving the root message of a thread saves the thread; there is no other kind of save.
 *
 * A save is only ever the actor's own. Saving needs the actor to see the message (`messageVisibleTo`, so a
 * direct conversation the owner only looks on at is out); listing shows a message only while it still does, and
 * otherwise only the save's id and time, so it can be removed. Removing goes by the save's own id and never reads
 * the message. None of this marks anything read, follows anything, or changes a pin.
 *
 * A save outlives its message (`saved_messages.message_id` is set to null) and the saver's sight of it, which is why
 * it stays removable by its own id.
 */

import { and, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { parseWith } from "@pier/shared/core";
import {
  SAVED_PAGE_SIZE,
  type SaveMessageBody,
  type SavedIdsResponse,
  type SavedItem,
  type SavedListResponse,
  type SavedRef,
  type UnsaveResponse,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { messageVisibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { messages, savedMessages } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { messageForReader, selectMessages } from "../messages/queries.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { conversationsById } from "../search/search.ts";

export const saveMessageBodySchema: z.ZodType<SaveMessageBody> = z.strictObject({ message_id: z.string() });
export const savedListQuerySchema = z.strictObject({ before: z.string().optional() });

/** A page boundary: the save's time in microseconds since the epoch, which `Date` would round, and its id. */
const CURSOR = /^(\d{1,20})_([0-9a-f-]{36})$/i;

function parseCursor(text: string): { readonly micros: string; readonly id: string } {
  const match = CURSOR.exec(text);
  if (match === null || !isUuid(match[2] ?? "")) throw new InvalidRequestError(`Not a Saved cursor: ${text}`);
  return { micros: match[1] ?? "", id: (match[2] ?? "").toLowerCase() };
}

/** The time a cursor names, to the microsecond. */
const savedAtOf = (micros: string): SQL => sql`(timestamptz 'epoch' + ${micros}::bigint * interval '1 microsecond')`;

/** `POST /api/saved`: saves a message the actor can see; saving it again returns the first save unchanged. */
export async function saveMessage(tx: DbTx, actor: Actor, body: unknown): Promise<SavedRef> {
  const parsed = parseWith(saveMessageBodySchema, body);
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  const messageId = parsed.value.message_id.toLowerCase();
  if (actor.run !== undefined) await holdRunLive(tx, actor.run.id);
  const notFound = new ConversationNotFoundError(messageId, `Message ${messageId} was not found`);
  if (!isUuid(messageId)) throw notFound;
  // A parameter, not `messages.id`: inside `messageVisibleTo` the outer `messages` would be its own.
  // Held until commit: a thread deleted meanwhile, with this message or the one it was under, is waited for, and the
  // message then not found (conversations/threadDelete.ts).
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.id, messageId), messageVisibleTo(actor.id, sql`${messageId}::uuid`)))
    .for("key share");
  if (message === undefined) throw notFound;
  const [saved] = await tx
    .insert(savedMessages)
    .values({ actorId: actor.id, messageId })
    .onConflictDoUpdate({
      target: [savedMessages.actorId, savedMessages.messageId],
      // A no-op that still returns the row, so a second save answers with the first one's id and time.
      set: { savedAt: sql`${savedMessages.savedAt}` },
    })
    .returning({ id: savedMessages.id, savedAt: savedMessages.savedAt });
  if (saved === undefined) throw new Error(`Saving message ${messageId} returned no row`);
  return { id: saved.id, message_id: messageId, saved_at: saved.savedAt.toISOString() };
}

/** `DELETE /api/saved/:id`: removes the actor's own save; one that is not there (any more) is not an error. */
export async function unsaveMessage(tx: DbTx, actor: Actor, id: string): Promise<UnsaveResponse> {
  if (actor.run !== undefined) await holdRunLive(tx, actor.run.id);
  if (!isUuid(id)) return { id, removed: false };
  const removed = await tx
    .delete(savedMessages)
    .where(and(eq(savedMessages.id, id.toLowerCase()), eq(savedMessages.actorId, actor.id)))
    .returning({ id: savedMessages.id });
  return { id, removed: removed.length > 0 };
}

const stillVisible = (actorId: string): SQL =>
  and(isNotNull(savedMessages.messageId), messageVisibleTo(actorId, savedMessages.messageId)) ?? sql`false`;

/** `GET /api/saved/ids`: the messages the actor saved and still sees, with each save's id. */
export async function savedIds(db: DbPool, actor: Actor): Promise<SavedIdsResponse> {
  const rows = await db
    .select({ id: savedMessages.id, messageId: savedMessages.messageId })
    .from(savedMessages)
    .where(and(eq(savedMessages.actorId, actor.id), stillVisible(actor.id)));
  return { saved: Object.fromEntries(rows.flatMap((row) => (row.messageId === null ? [] : [[row.messageId, row.id]]))) };
}

/** `GET /api/saved`: the actor's saves, the newest first, a page at a time. */
export async function listSaved(db: DbPool, actor: Actor, query: unknown): Promise<SavedListResponse> {
  const parsed = parseWith(savedListQuerySchema, query);
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  const before = parsed.value.before === undefined ? undefined : parseCursor(parsed.value.before);
  const rows = await db
    .select({
      id: savedMessages.id,
      savedAt: savedMessages.savedAt,
      micros: sql<string>`(extract(epoch from ${savedMessages.savedAt}) * 1000000)::bigint::text`,
      messageId: savedMessages.messageId,
      visible: sql<boolean>`${stillVisible(actor.id)}`,
    })
    .from(savedMessages)
    .where(
      and(
        eq(savedMessages.actorId, actor.id),
        before === undefined ? undefined : sql`(${savedMessages.savedAt}, ${savedMessages.id}) < (${savedAtOf(before.micros)}, ${before.id}::uuid)`,
      ),
    )
    .orderBy(desc(savedMessages.savedAt), desc(savedMessages.id))
    .limit(SAVED_PAGE_SIZE + 1);
  const page = rows.slice(0, SAVED_PAGE_SIZE);
  const visibleIds = page.flatMap((row) => (row.visible && row.messageId !== null ? [row.messageId] : []));
  const found = visibleIds.length === 0 ? [] : await selectMessages(db).where(inArray(messages.id, visibleIds));
  const messageById = new Map(found.map((row) => [row.id, row]));
  const conversationById = await conversationsById(db, actor.id, [...new Set(found.map((row) => row.conversationId))]);
  const items = page.map((row): SavedItem => {
    const message = row.visible && row.messageId !== null ? messageById.get(row.messageId) : undefined;
    const conversation = message === undefined ? undefined : conversationById.get(message.conversationId);
    const base = { id: row.id, saved_at: row.savedAt.toISOString() };
    return message === undefined || conversation === undefined ? base : { ...base, conversation, message: messageForReader(message, actor) };
  });
  const last = page.at(-1);
  return rows.length > SAVED_PAGE_SIZE && last !== undefined ? { items, next_cursor: `${last.micros}_${last.id}` } : { items };
}
