/**
 * Which conversations an actor may see, and how the targets people type
 * (`#general`, `@keel`, `T-42`, a conversation id) resolve to one.
 *
 * Every path that shows conversation content goes through `visibleTo`: reading,
 * sending, the inbox, search, and deciding whose mentions count. The one exception is the owner reading, in the web page,
 * a direct conversation of two others (`observable`, T-235), and only where a path asks for it. A Task is seen by
 * whoever sees its workroom, which is whoever sees its Home, and a Doc likewise
 * by its own conversation. `actors.role` is `owner`, `admin` or `member`; there is no guest role. Agent memory has a
 * rule of its own (docs/DESIGN.md §4.4).
 *
 * Direct conversations have no threads (T-669). A DM is a direct conversation and nothing more: work that others may
 * need later belongs in a channel, where everyone can cite it. A top-level message of a channel has a thread; a
 * reply in a thread, or a message in a Task's workroom or a Doc's conversation, does not, and no Task or Doc has a
 * thread as its Home. Threads made under DM messages from T-184 until T-669 stay, read-only: `@handle:12` (the other
 * one's handle, so the same thread reads `@bob:12` to alice and `@alice:12` to bob, resolved only within the
 * caller's own DM) and `<DM id>:12` still read them, as do their attachments, but nothing is sent, attached or
 * watched there any more (`refuseDirectThread`), and no new one is made. A Task made from a message in one reports
 * into the DM.
 *
 * The owner reads others' DMs, read-only (T-235). Pier serves one person, so a DM between two others (two agents,
 * in practice) hides nothing from the owner. Putting the owner in `visibleTo` would bring these DMs into the owner's
 * inbox and let the owner post in them, so instead `findConversation(..., { observe })` also returns such a DM, or a
 * thread under one, with `between` and a target that is the same for anyone. Only reads pass `observe`, and only for
 * the owner signed in to the web page (`isOwnerWebSession`; a request made directly with the owner's API token is
 * refused, which is no second secret, since the web sign-in accepts that token too): `GET .../messages`,
 * `GET .../threads`, `GET .../receipts`, and downloading an attachment of the DM or a thread under it. Such a read
 * moves no cursor and writes no receipt even without `peek` (it returns `last_read_seq = last_seq`, so the page shows
 * nothing unread), and `refs=` is refused, because it would keep a read state. Sending, marking read, pinning,
 * watching, wakes, Tasks from a message, search, refs and wake traces still answer `404`. A Task or Doc whose Home is
 * such a DM is not covered and stays hidden. The web page opens such a DM by id, without a composer and without
 * marking anything read, but no longer lists or links any: the Agent DMs page and `GET /api/agent-dms` were retired in
 * T-471, and the collaboration map that linked them next (`GET /api/collab`, T-251) in T-1274. Nothing is pushed to
 * the owner's page for them: an open one asks for what is new every 15 seconds while the page is in view, and when it
 * comes back into view. Agents see exactly what they saw before.
 */

import { and, arrayContains, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import { docNumberOf, HANDLE_PATTERN, taskNumberOf } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, docs, messages, runs, tasks } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { mentionAllOf } from "../messages/mentionAll.ts";
import { sqlStateOf } from "../db/sqlState.ts";
import { follow } from "./readState.ts";
import { isThreadDeletedMark, threadDeletedText } from "./threadDeletedMark.ts";
import { actorNamed } from "../actors/handles.ts";

/**
 * The conversation that decides visibility: a thread's parent, the Home of a
 * Task's workroom or a Doc's conversation, otherwise the conversation itself. Join it with
 * `isRootOfConversation`.
 */
export const root = alias(conversations, "root");

export const isRootOfConversation: SQL = sql`${root.id} = CASE WHEN ${conversations.kind} IN ('thread', 'task', 'doc') THEN coalesce(${conversations.parentConversationId}, ${conversations.id}) ELSE ${conversations.id} END`;

/**
 * True when the actor may see the conversation whose root is joined as `root`.
 *
 * - A public channel is visible to every actor.
 * - A private channel or DM is visible to its members.
 * - A thread is exactly as visible as its parent.
 * - A Task workroom or a Doc's conversation is exactly as visible as its Home,
 *   and visible to every actor when it has none.
 * - Anything else is hidden: a thread whose parent is itself a thread, or one
 *   whose parent is the workroom of a Task, or the conversation of a Doc, that has a Home.
 */
export function visibleTo(
  actorId: string | AnyPgColumn | SQL,
  of: { readonly id: AnyPgColumn; readonly kind: AnyPgColumn; readonly parentConversationId: AnyPgColumn } = root,
): SQL {
  return sql`(${of.kind} = 'channel' OR (${of.kind} IN ('task', 'doc') AND ${of.parentConversationId} IS NULL) OR (${of.kind} IN ('private', 'dm') AND EXISTS (
    SELECT 1 FROM ${conversationMembers}
     WHERE ${conversationMembers.conversationId} = ${of.id} AND ${conversationMembers.actorId} = ${actorId}
  )))`;
}

const MESSAGE_CONVERSATION = "message_conversation";
const MESSAGE_ROOT = "message_root";
const messagesConversation = alias(conversations, MESSAGE_CONVERSATION);
const messagesRoot = alias(conversations, MESSAGE_ROOT);

/**
 * True when the actor may see the conversation of the message `messageId` names: `visibleTo` for a message, usable
 * inside a query that has joined `root` for something else, such as a Task's origin next to the Task.
 */
export function messageVisibleTo(actorId: string | AnyPgColumn | SQL, messageId: AnyPgColumn | SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${messages}
      JOIN ${conversations} AS ${sql.identifier(MESSAGE_CONVERSATION)} ON ${messagesConversation.id} = ${messages.conversationId}
      JOIN ${conversations} AS ${sql.identifier(MESSAGE_ROOT)} ON ${messagesRoot.id} = CASE WHEN ${messagesConversation.kind} IN ('thread', 'task', 'doc') THEN coalesce(${messagesConversation.parentConversationId}, ${messagesConversation.id}) ELSE ${messagesConversation.id} END
     WHERE ${messages.id} = ${messageId} AND ${visibleTo(actorId, messagesRoot)}
  )`;
}

/**
 * True when every actor may see the conversation whose root is joined as `root`: `visibleTo` without its members.
 * What may be shown to whoever reads a public channel, such as a debug report, names only such conversations.
 */
export const everyoneSees: SQL = sql`(${root.kind} = 'channel' OR (${root.kind} IN ('task', 'doc') AND ${root.parentConversationId} IS NULL))`;

/** Which of the given actors may see the conversation. */
export async function actorsWhoSee(db: DbPool, conversationId: string, actorIds: readonly string[]): Promise<Set<string>> {
  if (actorIds.length === 0) return new Set();
  const rows = await db
    .select({ id: actors.id })
    .from(actors)
    .innerJoin(conversations, eq(conversations.id, conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(actors.id, [...actorIds]), visibleTo(actors.id)));
  return new Set(rows.map((row) => row.id));
}

interface ChannelColumns {
  readonly kind: AnyPgColumn;
  readonly name: AnyPgColumn;
  readonly formerNames: AnyPgColumn;
  readonly archivedAt: AnyPgColumn;
}

/**
 * True for the open channel `name` names: the one called so now, or the one that was before it was renamed. At most
 * one open channel matches, because a name one has, or had, is no other's (`claimChannelName` in channelNames.ts).
 */
export function channelNamed(name: string, table: ChannelColumns = conversations): SQL {
  return and(
    inArray(table.kind, ["channel", "private"]),
    isNull(table.archivedAt),
    or(eq(table.name, name), arrayContains(table.formerNames, [name])),
  ) as SQL;
}

/**
 * True when the conversation in scope as `conversations` (with `root` joined via `isRootOfConversation`) is open:
 * neither archived itself nor a thread whose parent channel is archived. Tasks and Docs keep working when their
 * Home channel is archived, so only threads inherit `root.archived_at`.
 */
export const isNotArchived: SQL = and(
  isNull(conversations.archivedAt),
  or(ne(conversations.kind, "thread"), isNull(root.archivedAt)),
) as SQL;

/**
 * Re-checks under held conversation locks that `conversation` (and for a thread, its parent channel) is still open.
 * Throws `ConversationArchivedError` when a concurrent archive committed first.
 */
export async function assertNotArchived(
  tx: DbTx,
  conversation: { readonly id: string; readonly kind: string; readonly rootId: string },
  targetText: string,
): Promise<void> {
  const ids = conversation.kind === "thread" ? [conversation.id, conversation.rootId] : [conversation.id];
  const rows = await tx
    .select({ archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(inArray(conversations.id, ids));
  // Gone since it was found: the owner deleted the thread (conversations/threadDelete.ts).
  if (rows.length !== new Set(ids).size) throw new ConversationNotFoundError(targetText);
  if (rows.some((row) => row.archivedAt !== null)) throw new ConversationArchivedError(targetText);
}

export type Target =
  | { readonly type: "id"; readonly id: string }
  | { readonly type: "channel"; readonly name: string }
  | { readonly type: "dm"; readonly handle: string }
  /** The workroom of Task `T-<number>`. */
  | { readonly type: "task"; readonly number: number }
  /** The conversation of Doc `D-<number>`. */
  | { readonly type: "doc"; readonly number: number }
  /**
   * The thread under message `seq` of channel `#name` (`#name:<seq>`), of the caller's direct conversation with
   * `@handle` (`@handle:<seq>`), or of the channel or direct conversation with that id (`<uuid>:<seq>`).
   */
  | { readonly type: "thread"; readonly channel?: string; readonly handle?: string; readonly parentId?: string; readonly seq: number };

/** `#name:<seq>`: the thread under an open channel's message. */
const THREAD_TARGET = /^#([^\s:#]+):([1-9]\d{0,14})$/;
/** `@handle:<seq>`: the thread under a message of the caller's direct conversation with `@handle`. */
const DM_THREAD_TARGET = /^@([^\s:@]+):([1-9]\d{0,14})$/;
/** `<uuid>:<seq>`: the thread under a channel's or a direct conversation's message, the conversation named by its immutable id. */
const THREAD_BY_ID_TARGET = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,14})$/i;

/** The kinds of conversation whose messages have threads. */
const THREAD_PARENT_KINDS = ["channel", "private", "dm"] as const;

export function parseTarget(text: string): Target {
  if (isUuid(text)) return { type: "id", id: text.toLowerCase() };
  const thread = THREAD_TARGET.exec(text);
  if (thread?.[1] !== undefined && thread[2] !== undefined) return { type: "thread", channel: thread[1], seq: Number(thread[2]) };
  const dmThread = DM_THREAD_TARGET.exec(text);
  if (dmThread?.[1] !== undefined && dmThread[2] !== undefined && HANDLE_PATTERN.test(dmThread[1].toLowerCase())) {
    return { type: "thread", handle: dmThread[1].toLowerCase(), seq: Number(dmThread[2]) };
  }
  const threadById = THREAD_BY_ID_TARGET.exec(text);
  if (threadById?.[1] !== undefined && threadById[2] !== undefined) {
    return { type: "thread", parentId: threadById[1].toLowerCase(), seq: Number(threadById[2]) };
  }
  const taskNumber = taskNumberOf(text);
  if (taskNumber !== undefined) return { type: "task", number: taskNumber };
  const docNumber = docNumberOf(text);
  if (docNumber !== undefined) return { type: "doc", number: docNumber };
  if (text.startsWith("#") && text.length > 1) return { type: "channel", name: text.slice(1) };
  if (text.startsWith("@")) {
    const handle = text.slice(1).toLowerCase();
    if (HANDLE_PATTERN.test(handle)) return { type: "dm", handle };
  }
  throw new InvalidRequestError(
    `"${text}" does not name a conversation. Use #channel, #channel:<number> for the thread under a message, @handle for a direct conversation, T-<number> for a Task's workroom, D-<number> for a Doc's conversation, or a conversation id.`,
  );
}

/** The conversation whose message a thread target's thread is under, as a target of its own, and as the caller wrote it. */
export function threadParentOf(target: Extract<Target, { type: "thread" }>): { readonly target: Target; readonly text: string } {
  if (target.parentId !== undefined) return { target: { type: "id", id: target.parentId }, text: target.parentId };
  if (target.handle !== undefined) return { target: { type: "dm", handle: target.handle }, text: `@${target.handle}` };
  return { target: { type: "channel", name: target.channel ?? "" }, text: `#${target.channel ?? ""}` };
}

/**
 * `ConversationDto.target` for the conversation in scope as `conversations`: what
 * this actor types to address it. A thread under a direct message is `@<the other one>:<seq>`, so the same thread
 * reads differently to each of the two: each writes to it as it is shown to them. Written as literal SQL, because it is used in
 * select lists, where Drizzle drops table qualifiers from interpolated columns.
 *
 * Archived channels — and threads under archived channels — release their `#name`
 * and are addressed by their immutable conversation id instead.
 */
export function targetFor(actorId: string): SQL<string> {
  return sql<string>`CASE
    WHEN "conversations"."kind" IN ('channel', 'private') THEN
      CASE WHEN "conversations"."archived_at" IS NULL THEN '#' || "conversations"."name"
           ELSE "conversations"."id"::text END
    WHEN "conversations"."kind" = 'dm' THEN '@' || (
      SELECT "actors"."handle" FROM "conversation_members"
        JOIN "actors" ON "actors"."id" = "conversation_members"."actor_id"
       WHERE "conversation_members"."conversation_id" = "conversations"."id"
         AND "conversation_members"."actor_id" <> ${actorId}
       LIMIT 1)
    WHEN "conversations"."kind" = 'task' THEN coalesce('T-' || (
      SELECT "tasks"."task_number" FROM "tasks"
       WHERE "tasks"."workroom_conversation_id" = "conversations"."id"), "conversations"."id"::text)
    WHEN "conversations"."kind" = 'doc' THEN coalesce('D-' || (
      SELECT "docs"."doc_number" FROM "docs"
       WHERE "docs"."conversation_id" = "conversations"."id"), "conversations"."id"::text)
    WHEN "conversations"."kind" = 'thread' THEN coalesce((
      SELECT CASE WHEN "thread_parent"."kind" = 'dm' THEN '@' || (
                 SELECT "actors"."handle" FROM "conversation_members"
                   JOIN "actors" ON "actors"."id" = "conversation_members"."actor_id"
                  WHERE "conversation_members"."conversation_id" = "thread_parent"."id"
                    AND "conversation_members"."actor_id" <> ${actorId}
                  LIMIT 1)
               ELSE '#' || "thread_parent"."name" END || ':' || "thread_root"."conv_seq"
        FROM "conversations" AS "thread_parent"
        JOIN "messages" AS "thread_root" ON "thread_root"."id" = "conversations"."parent_message_id"
       WHERE "thread_parent"."id" = "conversations"."parent_conversation_id"
         AND "thread_parent"."kind" IN ('channel', 'private', 'dm')
         AND "thread_parent"."archived_at" IS NULL), "conversations"."id"::text)
    ELSE "conversations"."id"::text
  END`;
}

export type VisibleConversation = Pick<
  typeof conversations.$inferSelect,
  "id" | "kind" | "name" | "archivedAt" | "lastSeq"
> & {
  readonly rootId: string;
  /** The kind of `rootId`: for a thread, of the conversation it is under. */
  readonly rootKind: string;
  readonly target: string;
  /**
   * Set only when the actor is not one of the two of a direct conversation, or of the one a thread is under, and
   * reads it as the owner looking on (`observable`): the handles of the two, sorted. Such a conversation is read-only to the actor.
   */
  readonly between?: readonly [string, string];
};

/**
 * True for a direct conversation, or a thread under one, in scope as `conversations` with `root` joined: what the
 * owner may read in the web page without being one of the two (T-235). Only the paths that read pass `observe`
 * to `findConversation`; whatever writes, marks read, wakes, notifies or lists still goes by `visibleTo` alone, so
 * these never reach the owner's inbox, unread counts or notifications, and nobody else sees more than before. A Task's
 * or a Doc's conversation whose Home is such a direct conversation is not one.
 */
export const observable: SQL = sql`(${conversations.kind} IN ('dm', 'thread') AND ${root.kind} = 'dm')`;

/** The handles of the two of the direct conversation joined as `root`, sorted. */
const rootDmPair = sql<string[]>`(SELECT array_agg("pair_actor"."handle" ORDER BY "pair_actor"."handle")
  FROM "conversation_members" "pair_member"
  JOIN "actors" "pair_actor" ON "pair_actor"."id" = "pair_member"."actor_id"
  WHERE "pair_member"."conversation_id" = "root"."id")`;

/**
 * The conversation the target names, if it exists and the actor may see it. With `observe` (the owner signed in to
 * the web page, `isOwnerWebSession`), also a direct conversation, or a thread under one, the actor is not one of
 * the two of: it comes back with `between`, and with a target that names it the same for anyone (its id, or
 * `<direct conversation id>:<seq>` for a thread), for a caller to read only.
 */
export async function findConversation(
  db: DbPool,
  actorId: string,
  target: Target,
  options: { readonly observe?: boolean } = {},
): Promise<VisibleConversation | undefined> {
  let named: SQL | undefined;
  if (target.type === "id") {
    named = eq(conversations.id, target.id);
  } else if (target.type === "channel") {
    named = channelNamed(target.name);
  } else if (target.type === "task") {
    named = inArray(
      conversations.id,
      db.select({ id: tasks.workroomConversationId }).from(tasks).where(eq(tasks.taskNumber, target.number)),
    );
  } else if (target.type === "doc") {
    named = inArray(conversations.id, db.select({ id: docs.conversationId }).from(docs).where(eq(docs.docNumber, target.number)));
  } else if (target.type === "thread") {
    let parentMatch: SQL | undefined;
    if (target.parentId !== undefined) {
      parentMatch = and(eq(threadParent.id, target.parentId), inArray(threadParent.kind, [...THREAD_PARENT_KINDS]));
    } else if (target.handle !== undefined) {
      // Only the caller's own direct conversation with `@handle`: another's is no business of this target.
      const otherId = await findActorId(db, target.handle);
      if (otherId === undefined) return undefined;
      parentMatch = and(eq(threadParent.kind, "dm"), eq(threadParent.dmKey, dmKey(actorId, otherId)));
    } else {
      parentMatch = channelNamed(target.channel ?? "", threadParent);
    }
    named = and(
      eq(conversations.kind, "thread"),
      inArray(
        conversations.parentMessageId,
        db
          .select({ id: messages.id })
          .from(messages)
          .innerJoin(threadParent, eq(threadParent.id, messages.conversationId))
          .where(and(eq(messages.convSeq, target.seq), parentMatch)),
      ),
    );
  } else {
    const otherId = await findActorId(db, target.handle);
    if (otherId === undefined) return undefined;
    named = eq(conversations.dmKey, dmKey(actorId, otherId));
  }

  const [conversation] = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      archivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
      lastSeq: conversations.lastSeq,
      rootId: root.id,
      rootKind: root.kind,
      target: targetFor(actorId),
      // Literal SQL, as in `targetFor`: rows the `where` lets through are seen unless only `observable` let them.
      seen: options.observe === true
        ? sql<boolean>`(NOT ("conversations"."kind" IN ('dm', 'thread') AND "root"."kind" = 'dm') OR EXISTS (
            SELECT 1 FROM "conversation_members" "seen_member"
             WHERE "seen_member"."conversation_id" = "root"."id" AND "seen_member"."actor_id" = ${actorId}))`
        : sql<boolean>`true`,
      pair: options.observe === true ? rootDmPair : sql<string[] | null>`NULL`,
      threadSeq: options.observe === true
        ? sql<number | null>`(SELECT "thread_root"."conv_seq" FROM "messages" "thread_root"
            WHERE "thread_root"."id" = "conversations"."parent_message_id")`.mapWith(Number)
        : sql<number | null>`NULL`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(named, options.observe === true ? or(visibleTo(actorId), observable) : visibleTo(actorId)))
    .limit(1);
  if (conversation === undefined) return undefined;
  const { rootArchivedAt, seen, pair, threadSeq, ...rest } = conversation;
  const found = {
    ...rest,
    archivedAt: rest.kind === "thread" ? (rest.archivedAt ?? rootArchivedAt) : rest.archivedAt,
  };
  if (seen) return found;
  const [first, second] = pair ?? [];
  if (first === undefined || second === undefined) return undefined;
  return {
    ...found,
    // `targetFor` names a direct conversation by the one of the two who is not the caller: here, either of them.
    target: rest.kind === "thread" && threadSeq !== null ? `${rest.rootId}:${threadSeq}` : rest.id,
    between: [first, second],
  };
}

const threadParent = alias(conversations, "thread_parent");

/** What `ensureThreadForMessage` answers when the message's thread was deleted (T-1493): none is made under it again. */
export const THREAD_DELETED = { deleted: true } as const;

/** Thrown inside the savepoint of `ensureThreadForMessage` to take back a thread made under a message gone meanwhile. */
class ThreadGone extends Error {}

/**
 * The id of the thread under `message` of channel `parentId`, made if it has none yet. Whoever wrote the message,
 * and whoever it named, follow the thread from its start, so replies and Task reports under it reach them. Only
 * when it is made: one who stopped following it later stays so. Safe to race (`uq_thread_per_message`).
 *
 * `THREAD_DELETED` when the owner deleted the thread under it (conversations/threadDelete.ts): the message is gone, or
 * is the event left in its place. That is read after the insert, in a statement of its own: the insert waits for a
 * deletion already under way to commit, and a read before it would miss that (T-1493:10). What this made is then
 * taken back, in a savepoint, and the caller's transaction goes on.
 */
export async function ensureThreadForMessage(
  tx: DbTx,
  parentId: string,
  message: { readonly id: string; readonly senderId: string },
  options: { readonly deferFollow?: boolean } = {},
): Promise<{ readonly id: string; readonly created: boolean } | typeof THREAD_DELETED> {
  try {
    return await tx.transaction(async (savepoint) => {
      const [made] = await savepoint
        .insert(conversations)
        .values({ kind: "thread", parentConversationId: parentId, parentMessageId: message.id })
        .onConflictDoNothing()
        .returning({ id: conversations.id });
      const [under] = await savepoint.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, message.id));
      if (under === undefined || isThreadDeletedMark(under.metadata)) throw new ThreadGone();
      if (made !== undefined) {
        if (options.deferFollow !== true) {
          await followNewThread(savepoint, made.id, message);
        }
        return { id: made.id, created: true };
      }
      const [existing] = await savepoint
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, message.id)));
      // The one it ran into was deleted since, with its message, which was read above while still there.
      if (existing === undefined) throw new ThreadGone();
      return { id: existing.id, created: false };
    });
  } catch (error) {
    // The message was deleted with its thread while the insert waited for it (its foreign key).
    if (error instanceof ThreadGone || sqlStateOf(error) === "23503") return THREAD_DELETED;
    throw error;
  }
}

/** `ensureThreadForMessage` under a message that cannot have lost its thread, such as one written in this transaction. */
export async function threadOfKnownMessage(
  tx: DbTx,
  parentId: string,
  message: { readonly id: string; readonly senderId: string },
  options: { readonly deferFollow?: boolean } = {},
): Promise<{ readonly id: string; readonly created: boolean }> {
  const thread = await ensureThreadForMessage(tx, parentId, message, options);
  if (isThreadDeleted(thread)) throw new Error(`The thread under message ${message.id} was deleted`);
  return thread;
}

/** Whether `ensureThreadForMessage` found the message's thread deleted. */
export const isThreadDeleted = (thread: { readonly id: string; readonly created: boolean } | typeof THREAD_DELETED): thread is typeof THREAD_DELETED =>
  "deleted" in thread;

/** Subscribes to a newly created thread those who follow it from its start. */
export async function followNewThread(
  tx: DbTx,
  threadId: string,
  message: { readonly id: string; readonly senderId: string },
): Promise<void> {
  await follow(tx, await followersOfNewThread(tx, message), threadId);
}

/** Who follows a thread under `message` from its start: its author and anyone it named, not those its `@all` alone reached. */
export async function followersOfNewThread(tx: DbTx, message: { readonly id: string; readonly senderId: string }): Promise<string[]> {
  const [parent] = await tx.select({ mentions: messages.mentions, metadata: messages.metadata }).from(messages).where(eq(messages.id, message.id));
  // Those the message's `@all` reached follow it only if it names them too (messages/mentionAll.ts).
  const named = parent === undefined ? [] : (mentionAllOf(parent.metadata)?.named ?? parent.mentions);
  return [...new Set([message.senderId, ...named])];
}

/**
 * The thread `#name:<seq>` names, made if the message has none yet. Only the message of a channel has a thread: a
 * Task's or a Doc's conversation is one already, a thread has none of its own, and a direct conversation has none
 * (T-669), so `@handle:<seq>` is refused here as `refuseDirectThread` refuses it.
 *
 * Whoever wrote the message, and whoever it named, follow the thread from its start, so replies to it reach them,
 * and wake them when they are an agent, without a mention. Safe to race: a message has at most one thread
 * (`uq_thread_per_message`), and the loser of the race uses the winner's.
 */
export async function ensureThread(
  tx: DbTx,
  actorId: string,
  target: Extract<Target, { type: "thread" }>,
): Promise<void> {
  const { parent, message } = await threadRootMessage(tx, actorId, target);
  const thread = await ensureThreadForMessage(tx, parent.id, message);
  if (isThreadDeleted(thread)) throw new ConversationNotFoundError(`${parent.target}:${target.seq}`, threadDeletedText(`${parent.target}:${target.seq}`));
}

/**
 * The conversation a thread target's thread is under, and the message it is under, whether or not the thread exists
 * yet: refused as `ensureThread` refuses, when the actor does not see that conversation, it has no threads, it is
 * archived, or it has no message of that number. Only for writing: a direct conversation, which has threads only to
 * read (T-669), is refused once the caller is known to see it.
 */
export async function threadRootMessage(
  tx: DbTx,
  actorId: string,
  target: Extract<Target, { type: "thread" }>,
): Promise<{ readonly parent: VisibleConversation; readonly message: { readonly id: string; readonly senderId: string } }> {
  const { target: parentTarget, text: parentText } = threadParentOf(target);
  const parent = await findConversation(tx, actorId, parentTarget);
  if (parent === undefined || !isThreadParent(parent.kind)) throw new ConversationNotFoundError(parentText);
  if (parent.archivedAt !== null) throw new ConversationArchivedError(parentText);
  if (parent.kind === "dm") throw directThreadRefusal(`${parent.target}:${target.seq}`, parent.target);

  const [found] = await tx
    .select({ id: messages.id, senderId: messages.senderId, metadata: messages.metadata })
    .from(messages)
    .where(and(eq(messages.conversationId, parent.id), eq(messages.convSeq, target.seq)));
  if (found === undefined) throw new InvalidRequestError(`${parentText} has no message ${target.seq}.`);
  if (isThreadDeletedMark(found.metadata)) throw new ConversationNotFoundError(`${parent.target}:${target.seq}`, threadDeletedText(`${parent.target}:${target.seq}`));
  return { parent, message: { id: found.id, senderId: found.senderId } };
}

/**
 * True for a kind of conversation whose messages may have threads to read: a channel, private or not, or a direct
 * conversation, whose threads from before T-669 are kept read-only.
 */
export function isThreadParent(kind: string): boolean {
  return (THREAD_PARENT_KINDS as readonly string[]).includes(kind);
}

/** Why nothing is written to a thread under a direct message (T-669), naming the direct conversation to write to instead. */
export function directThreadRefusal(targetText: string, direct: string): InvalidRequestError {
  return new InvalidRequestError(
    `${targetText} would be a thread under a direct message, and direct conversations have no threads: reply in ${direct} itself. Talk that others may need later belongs in a channel, where you call people with @.`,
  );
}

/**
 * Refuses to write to `conversation` when it is a thread under a direct message: those from before T-669 are kept
 * to read only. Called once the writer is known to see it, so the refusal tells nothing about what it does not see.
 */
export function refuseDirectThread(conversation: VisibleConversation, targetText: string): void {
  if (conversation.kind !== "thread" || conversation.rootKind !== "dm") return;
  throw directThreadRefusal(targetText, conversation.target.replace(/:\d+$/, ""));
}

/**
 * The conversation `targetText` names as the Home of a new Task or Doc: a
 * channel or a direct conversation, which is made if it does not exist yet.
 */
export async function findHome(tx: DbTx, actorId: string, targetText: string, of: "Task" | "Doc"): Promise<VisibleConversation> {
  const target = parseTarget(targetText);
  if (target.type === "dm") await ensureDirectConversation(tx, actorId, target.handle);
  const home = await findConversation(tx, actorId, target);
  if (home === undefined) throw new ConversationNotFoundError(targetText);
  if (home.archivedAt !== null) throw new ConversationArchivedError(targetText);
  if (home.kind !== "channel" && home.kind !== "private" && home.kind !== "dm") {
    throw new InvalidRequestError(`A ${of}'s Home is a channel or a direct conversation, not a thread, a Task or a Doc.`);
  }
  return home;
}

/**
 * The id of the conversation `targetText` names as the Home a list of Tasks or Docs is narrowed to. Unlike
 * `findHome`, it only reads: a direct conversation that does not exist yet is not made, and an archived channel,
 * named by its id, still lists what was made there.
 */
export async function findListedHome(db: DbPool, actorId: string, targetText: string, of: "Tasks" | "Docs"): Promise<string> {
  const home = await findConversation(db, actorId, parseTarget(targetText));
  if (home === undefined) throw new ConversationNotFoundError(targetText);
  if (home.kind !== "channel" && home.kind !== "private" && home.kind !== "dm") {
    throw new InvalidRequestError(`${of} have a channel or a direct conversation as their Home, not a thread, a Task or a Doc.`);
  }
  return home.id;
}

/**
 * The Home of a Task or Doc that a Run makes without naming one: the conversation that decides who sees the
 * conversation the Run is in. What a session makes is then seen by whoever sees what the session is told and
 * says, and making it for a wider audience is a choice someone states. Null when that is everyone already:
 * the Run is in the workroom of a Task, or the conversation of a Doc, that has no Home.
 */
export async function homeOfRun(tx: DbTx, actorId: string, runId: string, of: "Task" | "Doc"): Promise<VisibleConversation | null> {
  const [run] = await tx.select({ conversationId: runs.targetConversationId }).from(runs).where(eq(runs.id, runId));
  const conversation = run?.conversationId == null ? undefined : await findConversation(tx, actorId, { type: "id", id: run.conversationId });
  const home =
    conversation === undefined || conversation.rootId === conversation.id
      ? conversation
      : await findConversation(tx, actorId, { type: "id", id: conversation.rootId });
  if (home === undefined) {
    throw new InvalidRequestError(
      `You no longer see the conversation this session is in, which would be the ${of}'s Home. Name a Home (--home <target>), or make the ${of} for everyone (--everyone).`,
    );
  }
  if (home.kind === "task" || home.kind === "doc") return null;
  if (home.archivedAt !== null) throw new ConversationArchivedError(home.target);
  return home;
}

/**
 * Creates the DM between the actor and `@handle` unless it exists. Does nothing
 * when no actor has that handle; the caller's lookup then finds no conversation.
 * Safe to race: `dm_key` is unique, and the loser of the race reuses the winner's row.
 */
export async function ensureDirectConversation(tx: DbTx, actorId: string, handle: string): Promise<void> {
  const otherId = await otherInDirect(tx, actorId, handle);
  if (otherId === undefined) return;

  const key = dmKey(actorId, otherId);
  await tx.insert(conversations).values({ kind: "dm", dmKey: key }).onConflictDoNothing({ target: conversations.dmKey });
  const [dm] = await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.dmKey, key));
  if (dm === undefined) throw new Error(`DM ${key} is missing right after it was created`);
  await tx
    .insert(conversationMembers)
    .values([
      { conversationId: dm.id, actorId },
      { conversationId: dm.id, actorId: otherId },
    ])
    .onConflictDoNothing();
}

/** Who `@handle` is, for a direct conversation with them, there yet or not: undefined when nobody has that handle. */
export async function otherInDirect(tx: DbTx, actorId: string, handle: string): Promise<string | undefined> {
  const otherId = await findActorId(tx, handle);
  if (otherId === actorId) {
    throw new InvalidRequestError("A direct conversation needs two different actors.");
  }
  return otherId;
}

/** `conversations.dm_key` of the DM between two actors: their ids, sorted, joined with ':'. */
export function dmKey(actorId: string, otherId: string): string {
  return [actorId, otherId].toSorted().join(":");
}

async function findActorId(db: DbPool, handle: string): Promise<string | undefined> {
  const [actor] = await db.select({ id: actors.id }).from(actors).where(actorNamed(handle));
  return actor?.id;
}
