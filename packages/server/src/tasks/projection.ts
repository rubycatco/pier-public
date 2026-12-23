/**
 * A Task that came from a message reports back where that message is: when it
 * is made, so whoever asked sees its number, when it is closed, and when it
 * starts to wait for a person. For a top-level message
 * in a channel, its reports go into the thread under that message (made if it
 * has none yet, with the message's writer following it), keeping the channel
 * free for topics while whoever asked reads the outcome with the discussion
 * (docs/DESIGN.md §4.2). Elsewhere they go into the message's own conversation, except that a message in a thread
 * kept from when direct messages had them reports into the direct conversation: such a thread takes nothing new
 * (T-669). The Task still names that message as where it came from.
 *
 * Each report is a new `projection` message. Nothing is edited in place, so a
 * client that fetches "everything after n" never misses one.
 *
 * A report is posted when the Task reaches a terminal `result` (done or canceled), when it enters `waiting` on a
 * person (`waiting_on` `approval` or `answer`; what one agent asks another stays in the workroom), and when it is
 * made with `--from-msg`. Other changes, such as a new assignee
 * or entering `in_progress`, are not reported. The one at creation reads `T-42 was created for @handle: <title>`
 * (without "for @handle" when nobody is assigned), with the number filled in by the server, so whoever opened the
 * Task need not announce it. Every report counts as unread and wakes nobody (docs/DESIGN.md §8 item 5); which of them
 * a person still has as unread in a thread is worked out on reading (`isNewsOfTaskSql`, inbox/needsMe.ts). The
 * outcome reports trip the Freshness Gate; the creation report does not, since it answers nothing and someone
 * going on with the discussion need not read it first.
 */

import { eq, inArray } from "drizzle-orm";

import { whereToAnswer, type MessageDto, type TaskStatus, type TaskWaitingOn } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { ensureThreadForMessage, followNewThread, isRootOfConversation, isThreadDeleted, root } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, messages } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";

export interface Origin {
  readonly conversationId: string;
  /** Every conversation id to lock before confirming the origin is still open (`conversationId`, plus parent channel for threads). */
  readonly lockIds: readonly string[];
  /** Set when `findOrigin` inserted a new thread row in this transaction (not yet followed, deleted if the channel archived concurrently). */
  readonly createdThread?: { readonly id: string; readonly senderId: string } | undefined;
}

/** Where the Task's reports go, or undefined: it came from no message, the message is gone, or its conversation is archived. */
export async function findOrigin(tx: DbTx, originMessageId: string | null): Promise<Origin | undefined> {
  if (originMessageId === null) return undefined;
  const [origin] = await tx
    .select({
      messageId: messages.id,
      senderId: messages.senderId,
      conversationId: messages.conversationId,
      rootId: root.id,
      kind: conversations.kind,
      archivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
      rootKind: root.kind,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(eq(messages.id, originMessageId));
  if (origin === undefined || origin.archivedAt !== null || (origin.kind === "thread" && origin.rootArchivedAt !== null)) {
    return undefined;
  }
  if (origin.kind === "channel" || origin.kind === "private") {
    const thread = await ensureThreadForMessage(
      tx,
      origin.conversationId,
      { id: origin.messageId, senderId: origin.senderId },
      { deferFollow: true },
    );
    // The owner deleted the thread it would report in (conversations/threadDelete.ts): it reports in its workroom only.
    if (isThreadDeleted(thread)) return undefined;
    return {
      conversationId: thread.id,
      lockIds: [thread.id, origin.conversationId],
      ...(thread.created ? { createdThread: { id: origin.messageId, senderId: origin.senderId } } : {}),
    };
  }
  if (origin.kind === "thread" && origin.rootKind === "dm") return { conversationId: origin.rootId, lockIds: [origin.rootId] };
  return {
    conversationId: origin.conversationId,
    lockIds: origin.kind === "thread" ? [origin.conversationId, origin.rootId] : [origin.conversationId],
  };
}

export interface ProjectedState {
  readonly ref: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly waitingOn: TaskWaitingOn | null;
  readonly waitingNote: string | null;
  readonly waitingEventId?: string | null | undefined;
  readonly result: string | null;
  /** Set when the Task has just been made: who has it, if anyone. */
  readonly created?: { readonly assignee: string | undefined } | undefined;
}

/** One line, whatever the title holds: what is under it is the result or the question, and is read as that (taskReports.ts). */
function headlineOf(state: ProjectedState): string {
  const title = state.title.replaceAll(/\s*\n\s*/g, " ");
  if (state.created !== undefined) {
    return `${state.ref} was created${state.created.assignee === undefined ? "" : ` for @${state.created.assignee}`}: ${title}`;
  }
  return state.status === "waiting"
    ? `${state.ref} waits for a person's ${state.waitingOn}: ${title}`
    : `${state.ref} ${state.status === "done" ? "is done" : "was canceled"}: ${title}`;
}

/**
 * Posts how the Task stands into the conversation it came from, or returns undefined if the origin
 * conversation (or its parent channel) was archived while waiting for locks. The caller holds all
 * `origin.lockIds` (`lockConversationsInOrder`).
 */
export async function postProjection(
  tx: DbTx,
  origin: Origin,
  actor: Actor,
  wakeDepth: number,
  state: ProjectedState,
): Promise<MessageDto | undefined> {
  // Re-check under the conversation locks so a concurrent archive skips the projection without failing the Task update.
  const rows = await tx
    .select({ id: conversations.id, archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(inArray(conversations.id, [...origin.lockIds]));
  if (rows.length !== new Set(origin.lockIds).size || rows.some((row) => row.archivedAt !== null)) {
    if (origin.createdThread !== undefined) {
      await tx.delete(conversations).where(eq(conversations.id, origin.conversationId));
    }
    return undefined;
  }
  if (origin.createdThread !== undefined) {
    await followNewThread(tx, origin.conversationId, origin.createdThread);
  }

  const headline = headlineOf(state);
  const detail = state.created !== undefined ? null : state.status === "waiting" ? state.waitingNote : state.result;
  // Where to answer: what is said in the Task's own conversation reaches whoever has the Task.
  const where = state.created === undefined && state.status === "waiting" ? whereToAnswer(state.ref) : null;

  const stored = await appendMessage(tx, {
    conversationId: origin.conversationId,
    senderId: actor.id,
    kind: "projection",
    content: [headline, detail, where].filter((part) => part !== null).join("\n"),
    metadata: {
      task_ref: state.ref,
      task_status: state.status,
      ...(state.status === "waiting" && state.waitingEventId != null
        ? { waiting_event_id: state.waitingEventId }
        : {}),
    },
    wakeDepth,
    // The outcome of what was asked here: news for the people here, and something an agent
    // about to speak here should have seen. That a Task was made of it is news too, but it
    // answers nothing: whoever goes on with the question here need not read it first.
    countsUnread: true,
    breaksFreshness: state.created === undefined,
  });
  return toMessageDto({ ...stored, senderHandle: actor.handle });
}
