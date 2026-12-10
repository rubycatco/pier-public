/**
 * Which conversations an actor may see, and how the targets people type
 * (`#general`, `@keel`, `T-42`, a conversation id) resolve to one.
 *
 * Every path that shows conversation content goes through `visibleTo`: reading,
 * sending, the inbox, and deciding whose mentions count. A Task is seen by
 * whoever sees its workroom, which is whoever sees its Home, and a Doc likewise
 * by its own conversation.
 */

import { and, arrayContains, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import { docNumberOf, HANDLE_PATTERN, taskNumberOf } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, docs, messages, runs, tasks } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { follow } from "./readState.ts";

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
export function visibleTo(actorId: string | AnyPgColumn | SQL): SQL {
  return sql`(${root.kind} = 'channel' OR (${root.kind} IN ('task', 'doc') AND ${root.parentConversationId} IS NULL) OR (${root.kind} IN ('private', 'dm') AND EXISTS (
    SELECT 1 FROM ${conversationMembers}
     WHERE ${conversationMembers.conversationId} = ${root.id} AND ${conversationMembers.actorId} = ${actorId}
  )))`;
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
  if (rows.length !== new Set(ids).size || rows.some((row) => row.archivedAt !== null)) {
    throw new ConversationArchivedError(targetText);
  }
}

export type Target =
  | { readonly type: "id"; readonly id: string }
  | { readonly type: "channel"; readonly name: string }
  | { readonly type: "dm"; readonly handle: string }
  /** The workroom of Task `T-<number>`. */
  | { readonly type: "task"; readonly number: number }
  /** The conversation of Doc `D-<number>`. */
  | { readonly type: "doc"; readonly number: number }
  /** The thread under message `seq` of channel `#name` (`#name:<seq>`) or channel id (`<uuid>:<seq>`). */
  | { readonly type: "thread"; readonly channel?: string; readonly channelId?: string; readonly seq: number };

/** `#name:<seq>`: the thread under an open channel's message. */
const THREAD_TARGET = /^#([^\s:#]+):([1-9]\d{0,14})$/;
/** `<uuid>:<seq>`: the thread under a channel addressed by its immutable id. */
const THREAD_BY_ID_TARGET = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,14})$/i;

export function parseTarget(text: string): Target {
  if (isUuid(text)) return { type: "id", id: text.toLowerCase() };
  const thread = THREAD_TARGET.exec(text);
  if (thread?.[1] !== undefined && thread[2] !== undefined) return { type: "thread", channel: thread[1], seq: Number(thread[2]) };
  const threadById = THREAD_BY_ID_TARGET.exec(text);
  if (threadById?.[1] !== undefined && threadById[2] !== undefined) {
    return { type: "thread", channelId: threadById[1].toLowerCase(), seq: Number(threadById[2]) };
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
    `"${text}" does not name a conversation. Use #channel, #channel:<number> for the thread under a message, @handle, T-<number> for a Task's workroom, D-<number> for a Doc's conversation, or a conversation id.`,
  );
}

/**
 * `ConversationDto.target` for the conversation in scope as `conversations`: what
 * this actor types to address it. Written as literal SQL, because it is used in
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
      SELECT '#' || "thread_parent"."name" || ':' || "thread_root"."conv_seq" FROM "conversations" AS "thread_parent"
        JOIN "messages" AS "thread_root" ON "thread_root"."id" = "conversations"."parent_message_id"
       WHERE "thread_parent"."id" = "conversations"."parent_conversation_id"
         AND "thread_parent"."kind" IN ('channel', 'private')
         AND "thread_parent"."archived_at" IS NULL), "conversations"."id"::text)
    ELSE "conversations"."id"::text
  END`;
}

export type VisibleConversation = Pick<
  typeof conversations.$inferSelect,
  "id" | "kind" | "name" | "archivedAt" | "lastSeq"
> & { readonly rootId: string; readonly target: string };

/** The conversation the target names, if it exists and the actor may see it. */
export async function findConversation(
  db: DbPool,
  actorId: string,
  target: Target,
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
    const parentMatch =
      target.channelId !== undefined
        ? and(eq(threadParent.id, target.channelId), inArray(threadParent.kind, ["channel", "private"]))
        : channelNamed(target.channel ?? "", threadParent);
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
      target: targetFor(actorId),
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(named, visibleTo(actorId)))
    .limit(1);
  if (conversation === undefined) return undefined;
  const { rootArchivedAt, ...rest } = conversation;
  return {
    ...rest,
    archivedAt: rest.kind === "thread" ? (rest.archivedAt ?? rootArchivedAt) : rest.archivedAt,
  };
}

const threadParent = alias(conversations, "thread_parent");

/**
 * The id of the thread under `message` of `channelId`, made if it has none yet.
 * Whoever wrote the message, and whoever it named, follow the thread from its
 * start, so replies and Task reports under it reach them. Only when it is made:
 * one who stopped following it later stays so. Safe to race (`uq_thread_per_message`).
 */
export async function ensureThreadForMessage(
  tx: DbTx,
  channelId: string,
  message: { readonly id: string; readonly senderId: string },
  options: { readonly deferFollow?: boolean } = {},
): Promise<{ readonly id: string; readonly created: boolean }> {
  const [made] = await tx
    .insert(conversations)
    .values({ kind: "thread", parentConversationId: channelId, parentMessageId: message.id })
    .onConflictDoNothing()
    .returning({ id: conversations.id });
  if (made !== undefined) {
    if (options.deferFollow !== true) {
      await followNewThread(tx, made.id, message);
    }
    return { id: made.id, created: true };
  }
  const [existing] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, message.id)));
  if (existing === undefined) throw new Error(`Thread for message ${message.id} is missing right after it was created`);
  return { id: existing.id, created: false };
}

/** Subscribes the root message's author and anyone it named to a newly created thread. */
export async function followNewThread(
  tx: DbTx,
  threadId: string,
  message: { readonly id: string; readonly senderId: string },
): Promise<void> {
  const [named] = await tx.select({ mentions: messages.mentions }).from(messages).where(eq(messages.id, message.id));
  await follow(tx, [...new Set([message.senderId, ...(named?.mentions ?? [])])], threadId);
}

/**
 * The thread `#name:<seq>` names, made if the message has none yet. Only a
 * channel's message has a thread: a direct conversation is already a thread of
 * its own, and a Task's or a Doc's conversation is one too.
 *
 * Whoever wrote the message, and whoever it named, follow the thread from its
 * start, so replies to it reach them, and wake them when they are an agent,
 * without a mention.
 * Safe to race: a message has at most one thread (`uq_thread_per_message`), and
 * the loser of the race uses the winner's.
 */
export async function ensureThread(
  tx: DbTx,
  actorId: string,
  target: Extract<Target, { type: "thread" }>,
): Promise<void> {
  const channelText = target.channelId !== undefined ? target.channelId : `#${target.channel}`;
  const channel = await findConversation(
    tx,
    actorId,
    target.channelId !== undefined ? { type: "id", id: target.channelId } : { type: "channel", name: target.channel ?? "" },
  );
  if (channel === undefined || (channel.kind !== "channel" && channel.kind !== "private")) {
    throw new ConversationNotFoundError(channelText);
  }
  if (channel.archivedAt !== null) throw new ConversationArchivedError(channelText);

  const [message] = await tx
    .select({ id: messages.id, senderId: messages.senderId })
    .from(messages)
    .where(and(eq(messages.conversationId, channel.id), eq(messages.convSeq, target.seq)));
  if (message === undefined) throw new InvalidRequestError(`${channelText} has no message ${target.seq}.`);

  await ensureThreadForMessage(tx, channel.id, message);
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
  const conversation = run === undefined ? undefined : await findConversation(tx, actorId, { type: "id", id: run.conversationId });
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
  const otherId = await findActorId(tx, handle);
  if (otherId === undefined) return;
  if (otherId === actorId) {
    throw new InvalidRequestError("A direct conversation needs two different actors.");
  }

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

/** `conversations.dm_key` of the DM between two actors: their ids, sorted, joined with ':'. */
function dmKey(actorId: string, otherId: string): string {
  return [actorId, otherId].toSorted().join(":");
}

async function findActorId(db: DbPool, handle: string): Promise<string | undefined> {
  const [actor] = await db.select({ id: actors.id }).from(actors).where(eq(actors.handle, handle));
  return actor?.id;
}
