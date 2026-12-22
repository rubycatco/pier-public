/**
 * Deleting a thread for good (T-1493, docs/DESIGN.md §3.2 item 2). A thread is the one conversation ever deleted: no
 * Task or Doc has one as its Home (`findHome`), so nothing else goes with it. Only the owner, signed in to the web page
 * (`DELETE /api/conversations/:id`), on a thread under a conversation they see as a member: looking on at others'
 * direct conversations gives no right to delete in them.
 *
 * What goes, in one transaction: the thread and every message in it, with what refers to them (receipts, obligations,
 * pushes, wake records, follows and read cursors, wakes set there, consults held there with their answers); the text
 * of the message it was under, whose number and time an event of the owner's takes, `deleted a thread`, marked
 * `thread_deleted` and without the text, so that read cursors, paging and daemons never meet a gap and nothing is said
 * under it again (`ensureThreadForMessage`); and the attachments those messages alone link to, their rows now and
 * their files after commit (`AttachmentFiles.removeUnused`). What stays: Tasks made from those messages
 * (`origin_message_id` set null: they report only in their own conversations), Runs that worked there with what they
 * spent (`target_conversation_id` set null), attachments something else still links to (those of the thread move to
 * the conversation it was under, which the same people see), and what was copied elsewhere or read into a session.
 *
 * Lock order (checked by tibo in T-1493:13):
 *   L0 Tasks made from its messages, FOR NO KEY UPDATE in id order: deleting their origin sets it null, while a Task
 *      made meanwhile that depends on one of them takes only KEY SHARE
 *   L1 `channel-archive:<parent>`, exclusive: no Run starts or is given work in the parent or its threads meanwhile
 *   L2 the thread's active Runs, FOR UPDATE in id order: fenced, and stopped by their daemons after commit
 *   L3 consults running in the thread: canceled
 *   L4 wakes set in the thread that have not come, FOR UPDATE in id order
 *   L5 `lockConversationsInOrder([thread, parent])`: no message, upload or Task report there meanwhile
 *   L6 the thread's row, then its message's, FOR UPDATE: writers of read cursors and follows hold KEY SHARE on the
 *      conversation's row (readState.ts), so none of theirs is left behind; a Run's start or delivery holds it on the
 *      conversation and on every message it carries (orchestrator.ts, `stillCarried`), so none hands over what went
 * Under L6 all is read again. Tasks, Runs or consults that came after they were locked raise `ThreadDeleteRaced`, and
 * the whole transaction is done again (`deleteThreadWithRetries`) rather than lock them out of order. A short
 * `lock_timeout` is a fallback only: it does not decide who gives way in a deadlock.
 */

import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, type DeleteThreadResponse, type MessageDto } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockChannelArchive, lockConversationsInOrder } from "../db/locks.ts";
import { actors, attachments, conversations, docComments, docVersions, messages, panels, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError, TryAgainError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { toMessageDto } from "../messages/queries.ts";
import { cancelRunningPanelsOfThread } from "../panels/cancelOnArchive.ts";
import type { StoppedPanelRun } from "../panels/settlePanel.ts";
import { endRun, type EndedRun } from "../runs/runLifecycle.ts";
import { sqlStateOf } from "../db/sqlState.ts";
import { isRootOfConversation, root, visibleTo } from "./access.ts";
import { deletedAttemptKey, THREAD_DELETED_KEY, THREAD_DELETED_TEXT } from "./threadDeletedMark.ts";

export interface DeletedThread {
  readonly response: Omit<DeleteThreadResponse, "files_not_removed">;
  readonly threadId: string;
  /** Active Runs fenced in the thread: their daemons are to stop them after commit. */
  readonly endedRuns: readonly EndedRun[];
  readonly stoppedPanelRuns: readonly StoppedPanelRun[];
  /** The files of the attachments deleted: each goes after commit unless an attachment uses it again by then. */
  readonly storageKeys: readonly string[];
  /** Who had a read cursor or a follow in it: their inbox changed. */
  readonly readers: readonly string[];
}

/** What was locked first no longer covers what the thread holds: the whole deletion is done again. */
export class ThreadDeleteRaced extends Error {
  override readonly name = "ThreadDeleteRaced";
}

/** A UUID anywhere in a text, as a link to an attachment has it (`/api/attachments/<id>/<name>`). */
const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;

const uuidsIn = (texts: readonly string[]): Set<string> =>
  new Set(texts.flatMap((text) => [...text.matchAll(UUID_IN_TEXT)].map((match) => match[0].toLowerCase())));

/** The thread `id`, as the caller may delete it: a thread under a conversation the caller sees. */
async function threadToDelete(tx: DbTx, caller: Pick<Actor, "id">, id: string) {
  const [found] = await tx
    .select({
      id: conversations.id,
      kind: conversations.kind,
      parentId: conversations.parentConversationId,
      parentMessageId: conversations.parentMessageId,
      rootArchivedAt: root.archivedAt,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, id), visibleTo(caller.id)));
  if (found === undefined) throw new ConversationNotFoundError(id);
  if (found.kind !== "thread" || found.parentId === null || found.parentMessageId === null) {
    throw new InvalidRequestError(
      "Only a thread can be deleted. Channels and direct conversations are archived, and Tasks and Docs are closed or archived: none is deleted.",
    );
  }
  if (found.rootArchivedAt !== null) {
    // An archived conversation takes no change; unarchived, its threads can be deleted.
    throw new ConversationArchivedError(id);
  }
  return { id: found.id, parentId: found.parentId, rootMessageId: found.parentMessageId };
}

/** The ids of the Tasks made from the thread's messages or the message it is under, in id order. */
const tasksFrom = (tx: DbTx, threadId: string, rootMessageId: string) =>
  tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      or(
        eq(tasks.originMessageId, rootMessageId),
        inArray(tasks.originMessageId, tx.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, threadId))),
      ),
    )
    .orderBy(asc(tasks.id));

const activeRunsIn = (tx: DbTx, threadId: string) =>
  tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.targetConversationId, threadId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .orderBy(asc(runs.id));

const runningPanelsIn = (tx: DbTx, threadId: string) =>
  tx
    .select({ id: panels.id })
    .from(panels)
    .where(and(eq(panels.conversationId, threadId), eq(panels.status, "running")));

/**
 * Of the attachment ids, those something that stays links to: a message outside the thread and other than its first,
 * a Doc's version or comment, a Task's result, or a panel's subject outside the thread. Matched as text, so a link of
 * any form, or a bare id, keeps the file: in doubt, it stays.
 */
async function linkedElsewhere(tx: DbTx, ids: readonly string[], threadId: string, rootMessageId: string): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  // UUIDs hold only hex digits and dashes, so the alternation is a plain pattern; one scan of each table. Matched in
  // any case, as a link is (`findAttachment` takes an id in capitals too).
  const pattern = ids.join("|");
  const texts = [
    await tx
      .select({ text: sql<string>`${messages.content} || ' ' || ${messages.metadata}::text` })
      .from(messages)
      .where(
        and(
          ne(messages.conversationId, threadId),
          ne(messages.id, rootMessageId),
          or(sql`${messages.content} ~* ${pattern}`, sql`${messages.metadata}::text ~* ${pattern}`),
        ),
      ),
    await tx.select({ text: docVersions.content }).from(docVersions).where(sql`${docVersions.content} ~* ${pattern}`),
    await tx.select({ text: docComments.body }).from(docComments).where(sql`${docComments.body} ~* ${pattern}`),
    await tx.select({ text: sql<string>`${tasks.result}::text` }).from(tasks).where(sql`${tasks.result}::text ~* ${pattern}`),
    await tx
      .select({ text: sql<string>`${panels.subject}::text` })
      .from(panels)
      .where(and(ne(panels.conversationId, threadId), sql`${panels.subject}::text ~* ${pattern}`)),
  ];
  const found = uuidsIn(texts.flat().map((row) => row.text));
  return new Set(ids.filter((id) => found.has(id)));
}

/**
 * Deletes the thread `id` (UUID) as the module comment says, in the caller's transaction. Refused unless the caller
 * is the owner (the route also asks for the web page's sign-in) and sees the thread.
 */
export async function deleteThread(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role">,
  id: string,
  now: Date,
  hooks?: {
    /** Test hook invoked holding every lock, after all was read again, before anything is deleted. */
    readonly afterLocks?: (() => Promise<void>) | undefined;
  },
): Promise<DeletedThread> {
  requireOwner(caller);
  if (!isUuid(id)) throw new ConversationNotFoundError(id);
  const thread = await threadToDelete(tx, caller, id.toLowerCase());

  // L0
  const lockedTasks = await tasksFrom(tx, thread.id, thread.rootMessageId).for("no key update");
  // L1
  await lockChannelArchive(tx, thread.parentId);
  // L2: fence the Runs at work there; drop what failed there from being done again.
  const endedRuns: EndedRun[] = [];
  for (const run of await activeRunsIn(tx, thread.id).for("update")) {
    // oxlint-disable-next-line no-await-in-loop -- in id order, as the lock order says.
    const ended = await endRun(tx, run.id, "fenced", now);
    if (ended !== undefined) endedRuns.push(ended);
  }
  await tx
    .update(runs)
    .set({ retryThrough: null })
    .where(and(eq(runs.targetConversationId, thread.id), isNotNull(runs.retryThrough)));
  // L3
  const stoppedPanelRuns = await cancelRunningPanelsOfThread(tx, thread.id, now);
  // L4
  const pendingWakes = await tx
    .select({ id: wakes.id })
    .from(wakes)
    .where(and(eq(wakes.conversationId, thread.id), isNull(wakes.firedAt), isNull(wakes.canceledAt)))
    .orderBy(asc(wakes.id))
    .for("update");
  // L5
  await lockConversationsInOrder(tx, [thread.id, thread.parentId]);
  // L6, and everything read again under it.
  const [locked] = await tx
    .select({ parentId: conversations.parentConversationId, parentMessageId: conversations.parentMessageId })
    .from(conversations)
    .where(eq(conversations.id, thread.id))
    .for("update");
  if (locked === undefined) throw new ConversationNotFoundError(id);
  if (locked.parentId !== thread.parentId || locked.parentMessageId !== thread.rootMessageId) throw new ThreadDeleteRaced();
  const still = await threadToDelete(tx, caller, thread.id);
  if (still.parentId !== thread.parentId) throw new ThreadDeleteRaced();
  const [child] = await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.parentConversationId, thread.id)).limit(1);
  if (child !== undefined) {
    throw new InvalidRequestError("Something else is kept under this thread, so it was not deleted: nothing was changed.");
  }
  const [rootMessage] = await tx
    .select({
      seq: messages.convSeq,
      createdAt: messages.createdAt,
      content: messages.content,
      metadata: messages.metadata,
      senderId: messages.senderId,
      idempotencyKey: messages.idempotencyKey,
    })
    .from(messages)
    .where(and(eq(messages.id, thread.rootMessageId), eq(messages.conversationId, thread.parentId)))
    .for("update");
  if (rootMessage === undefined) throw new ThreadDeleteRaced();
  const known = new Set(lockedTasks.map((task) => task.id));
  const sourceTasks = await tasksFrom(tx, thread.id, thread.rootMessageId);
  const laterRuns = await activeRunsIn(tx, thread.id);
  const laterPanels = await runningPanelsIn(tx, thread.id);
  if (sourceTasks.some((task) => !known.has(task.id)) || laterRuns.length > 0 || laterPanels.length > 0) throw new ThreadDeleteRaced();
  await hooks?.afterLocks?.();

  // What the thread holds, counted before it goes.
  const inThread = await tx.select({ content: messages.content, metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, thread.id));
  const [runsThere] = await tx.select({ n: count() }).from(runs).where(eq(runs.targetConversationId, thread.id));

  // Attachments: the thread's own, and those of the conversation it is under that its messages link to (uploaded before
  // its first reply, T-331). Kept where something that stays links to them.
  const linked = uuidsIn([rootMessage, ...inThread].flatMap((message) => [message.content, JSON.stringify(message.metadata)]));
  const candidates = await tx
    .select({ id: attachments.id, conversationId: attachments.conversationId })
    .from(attachments)
    .where(
      linked.size === 0
        ? eq(attachments.conversationId, thread.id)
        : or(eq(attachments.conversationId, thread.id), and(eq(attachments.conversationId, thread.parentId), inArray(attachments.id, [...linked]))),
    )
    .orderBy(asc(attachments.id));
  const kept = await linkedElsewhere(
    tx,
    candidates.map((file) => file.id),
    thread.id,
    thread.rootMessageId,
  );
  const moved = candidates.filter((file) => kept.has(file.id) && file.conversationId === thread.id).map((file) => file.id);
  if (moved.length > 0) await tx.update(attachments).set({ conversationId: thread.parentId }).where(inArray(attachments.id, moved));
  const gone = candidates.filter((file) => !kept.has(file.id)).map((file) => file.id);
  const removed = gone.length === 0 ? [] : await tx.delete(attachments).where(inArray(attachments.id, gone)).returning({ key: attachments.storageKey });

  // Read cursors and follows have no foreign key (`read_states.target_id`); their writers wait for L6 (readState.ts).
  const readers = await tx
    .delete(readStates)
    .where(and(eq(readStates.targetKind, "conv"), eq(readStates.targetId, thread.id)))
    .returning({ actorId: readStates.actorId });
  // The thread, its messages and all that refers to them; Runs and Tasks keep their rows (schema.ts).
  await tx.delete(conversations).where(eq(conversations.id, thread.id));
  // Its message's number and time go to an event without its text.
  await tx.delete(messages).where(eq(messages.id, thread.rootMessageId));
  const [event] = await tx
    .insert(messages)
    .values({
      conversationId: thread.parentId,
      convSeq: rootMessage.seq,
      senderId: caller.id,
      kind: "event",
      countsUnread: false,
      breaksFreshness: false,
      content: THREAD_DELETED_TEXT,
      metadata: { [THREAD_DELETED_KEY]: true },
      // A retry of the send that wrote it is told it was deleted, rather than say it again (threadDeletedMark.ts).
      idempotencyKey: rootMessage.idempotencyKey === null ? null : deletedAttemptKey(rootMessage.senderId, rootMessage.idempotencyKey),
      createdAt: rootMessage.createdAt,
    })
    .returning();
  if (event === undefined) throw new Error("INSERT ... RETURNING produced no row");
  // The message may have been the last that counts as unread: the conversation's mark of where that is moves back to the
  // one before, so nobody is shown news that is not there. `last_seq` stays: numbers are never given twice.
  await tx
    .update(conversations)
    .set({
      lastChatSeq: sql`coalesce((SELECT max(${messages.convSeq}) FROM ${messages} WHERE ${messages.conversationId} = ${thread.parentId} AND ${messages.countsUnread}), 0)`,
      lastChatAt: sql`(SELECT ${messages.createdAt} FROM ${messages} WHERE ${messages.conversationId} = ${thread.parentId} AND ${messages.countsUnread}
        ORDER BY ${messages.convSeq} DESC LIMIT 1)`,
    })
    .where(and(eq(conversations.id, thread.parentId), eq(conversations.lastChatSeq, rootMessage.seq)));

  const [sender] = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.id, caller.id));
  const eventDto: MessageDto = toMessageDto({ ...event, senderHandle: sender?.handle ?? "" });
  return {
    response: {
      conversation_id: thread.parentId,
      root_seq: rootMessage.seq,
      event: eventDto,
      messages: inThread.length,
      attachments: removed.length,
      attachments_kept: kept.size,
      tasks_unlinked: sourceTasks.length,
      runs_kept: runsThere?.n ?? 0,
      wakes_canceled: pendingWakes.length,
    },
    threadId: thread.id,
    endedRuns,
    stoppedPanelRuns,
    storageKeys: [...new Set(removed.map((row) => row.key))],
    readers: [...new Set(readers.map((row) => row.actorId))],
  };
}

const RETRIES = 5;
/** Waiting on a lock longer than this, the deletion gives way and is done again: a fallback, not what keeps it right. */
const LOCK_TIMEOUT = "200ms";

/** Errors after which the whole deletion is done again: a race it found, a deadlock, or a lock it waited too long for. */
function isRetryable(error: unknown): boolean {
  if (error instanceof ThreadDeleteRaced) return true;
  const code = sqlStateOf(error);
  return code === "40P01" || code === "55P03" || code === "40001";
}

/** `deleteThread` in a transaction of its own, done again a few times when other work there got in its way. */
export async function deleteThreadWithRetries(
  db: DbPool,
  caller: Pick<Actor, "id" | "kind" | "role">,
  id: string,
  now: () => Date,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<DeletedThread> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other.
      return await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
        return deleteThread(tx, caller, id, now());
      });
    } catch (error) {
      if (!isRetryable(error)) throw error;
      if (attempt >= RETRIES) throw new TryAgainError("Other work in this thread kept it from being deleted, and nothing was deleted. Try again in a moment.");
      // oxlint-disable-next-line no-await-in-loop -- spread out, so the work in the way can finish.
      await pause(25 * 2 ** attempt * (0.5 + Math.random()));
    }
  }
}
