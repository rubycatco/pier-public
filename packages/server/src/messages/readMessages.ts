import { and, asc, desc, eq, gt, lt } from "drizzle-orm";

import type { ReadMessagesQuery } from "@pier/shared/core";
import type { ReadMessagesResponse } from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { findConversation, isThreadParent, parseTarget, threadParentOf, type Target } from "../conversations/access.ts";
import { linkedPictureSizes } from "../attachments/attachments.ts";
import { threadSummaries } from "../conversations/listThreads.ts";
import { advanceReadCursor, lastReadSeq } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { refsWithRead } from "../refs/withRead.ts";
import { markRead } from "../obligations/settle.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../runs/wake.ts";
import { docChangesUnder } from "../docs/docChanges.ts";
import { reviewComments } from "../docs/review.ts";
import { messageForReader, selectMessages, type MessageRow } from "./queries.ts";
import { firstToWake, isServedBy } from "./readElsewhere.ts";
import { markReadMessages, withReceipts, type ReceiptChanges } from "./receipts.ts";

/**
 * Returns one page of a conversation and, unless the reader only peeks, moves
 * the reader's cursor over it.
 *
 * The cursor means "read without a gap up to here", so it moves only when the
 * page continues from it. Jumping to the newest messages of a long backlog shows
 * them without marking the skipped ones read, and the Freshness Gate, which
 * falls back to this cursor, keeps treating them as unseen.
 *
 * An agent's cursor is shared by all its sessions, and what is past it is what wakes the agent. So a session reads
 * for the agent only where Pier would wake that session (`sessionReadsUpTo`); elsewhere it only looks, as with
 * peeking, and the session Pier wakes there is still given what it looked at (T-572, after T-68:18). A look still
 * keeps where references were shown, and the daemon's per-Run seen cursor still lets that Run past the Freshness
 * Gate. The Run is held live in the transaction (`holdRunLive`), and whose workroom it is is read after the page, so
 * an assignment shown on the page counts. A request with no Run, a person's or an agent's own token, reads in full.
 */
export async function readMessages(
  tx: DbTx,
  reader: Actor,
  targetText: string,
  query: ReadMessagesQuery,
  changes: ReceiptChanges = new Set(),
  wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT,
  /** When the Run's daemon passed the read on, by its clock (`READ_AT_HEADER`). */
  readAt?: Date,
): Promise<ReadMessagesResponse> {
  const target = parseTarget(targetText);
  const conversation = await findConversation(tx, reader.id, target, { observe: isOwnerWebSession(reader) });
  if (conversation === undefined) throw await notFound(tx, reader, target, targetText);

  if (query.refs !== undefined && query.peek === "true") {
    throw new InvalidRequestError("refs= keeps where the references were last shown to you, so it does not go with peek=true.");
  }
  // The owner looking on at two others' direct conversation only reads it: nothing of theirs is moved or marked.
  const looksOn = conversation.between !== undefined;
  if (query.refs !== undefined && looksOn) {
    throw new InvalidRequestError(
      `refs= keeps where the references were last shown to you, so it does not go with ${conversation.target}, which you only look on at.`,
    );
  }
  const cursor = await lastReadSeq(tx, reader.id, conversation.id);
  const inConversation = eq(messages.conversationId, conversation.id);
  const after = query.unread === "true" ? cursor : query.after;

  let page: MessageRow[];
  if (after !== undefined) {
    page = await selectMessages(tx)
      .where(and(inConversation, gt(messages.convSeq, after)))
      .orderBy(asc(messages.convSeq))
      .limit(query.limit);
  } else {
    const newestFirst = await selectMessages(tx)
      .where(and(inConversation, query.before === undefined ? undefined : lt(messages.convSeq, query.before)))
      .orderBy(desc(messages.convSeq))
      .limit(query.limit);
    page = newestFirst.toReversed();
  }

  const first = page.at(0);
  const last = page.at(-1);
  const continuesFromCursor = first !== undefined && last !== undefined && first.convSeq <= cursor + 1;
  // Asked for after the page, so that a Task given to the agent on it is one this sees as the agent's.
  const session = query.peek === "true" || looksOn ? { upTo: 0, own: false } : await sessionReadsUpTo(tx, reader, conversation.id, page, wakeDepthLimit);
  const upTo = session.upTo;
  const through = Math.min(last?.convSeq ?? 0, upTo);
  const readThrough =
    continuesFromCursor && through > cursor ? await advanceReadCursor(tx, reader.id, conversation, through) : cursor;
  // What was meant for the reader and is on the page has been read, even where the cursor cannot move over it.
  const read = page.filter((row) => row.convSeq <= upTo);
  if (read.length > 0) {
    await markReadMessages(
      tx,
      reader.id,
      read.map((row) => row.id),
      changes,
    );
  }

  const refs = query.refs === undefined ? undefined : await refsWithRead(tx, reader, conversation, query.refs);
  // Read by the Run serving it there, what is on the page is done with once that turn ends well; read anywhere else,
  // or by a turn that fails, it is still owed (obligations/settle.ts). After the cursor and the references, which are
  // kept in the read state.
  if (session.own && reader.run !== undefined && first !== undefined) {
    await markRead(tx, reader.id, reader.run.id, conversation.id, { from: first.convSeq, through }, readAt);
  }
  // What the web page draws under the page's messages, read with them (T-1133): only the threads under this page.
  const summaries =
    query.include_previews !== "true"
      ? undefined
      : isThreadParent(conversation.kind)
        ? await threadSummaries(tx, conversation, page.filter((row) => (row.threadReplies ?? 0) > 0).map((row) => row.convSeq))
        : [];
  // The web page adds new messages to those it holds without asking for previews, and shows this under them too (T-1723).
  const docChanges = reader.webSession === true || query.include_previews === "true" ? await docChangesUnder(tx, reader.id, page.map((row) => row.id)) : undefined;
  const comments = reader.webSession && conversation.kind === "doc" ? await reviewComments(tx, conversation.id, page) : undefined;
  const imageSizes = query.include_previews === "true" ? await linkedPictureSizes(tx, reader, page.map((row) => row.content)) : undefined;

  return {
    conversation: {
      id: conversation.id,
      kind: conversation.kind,
      name: conversation.name,
      target: conversation.target,
      ...(conversation.archivedAt === null ? {} : { archived_at: conversation.archivedAt.toISOString() }),
      ...(conversation.between === undefined ? {} : { between: conversation.between }),
    },
    messages: (await withReceipts(tx, page.map((row) => messageForReader(row, reader, comments?.get(row.convSeq))))).map((message) => {
      const under = docChanges?.get(message.id);
      return under === undefined ? message : { ...message, doc_changes: under };
    }),
    // A message may have committed after the conversation row was read.
    last_seq: Math.max(conversation.lastSeq, last?.convSeq ?? 0),
    // Whoever only looks on has nothing unread there: nothing in it was meant for them.
    last_read_seq: looksOn ? Math.max(conversation.lastSeq, last?.convSeq ?? 0) : readThrough,
    ...(refs === undefined ? {} : { refs }),
    ...(summaries === undefined ? {} : { thread_summaries: summaries }),
    ...(imageSizes === undefined ? {} : { image_sizes: imageSizes }),
  };
}

/**
 * How far into the page a read counts as the reader's: past it, the reader only looks, and nothing is moved or
 * marked read. All of it for a person, and for an agent outside a Run.
 *
 * Inside a Run, a read counts only where Pier wakes that Run (`isServedBy`). Read from anywhere else, a message would be
 * taken from the session that is to be given it, and nobody would be woken for it (T-68). And the Run that serves no
 * Task, reading a conversation other than the one it was started for, stops short of the first message Pier is still to
 * wake the agent for there: a person's, which it read while busy with something else (T-1075), or a `pier wake` of the
 * agent's that no turn was given yet (`firstToWake`).
 */
async function sessionReadsUpTo(
  tx: DbTx,
  reader: Actor,
  conversationId: string,
  page: readonly MessageRow[],
  wakeDepthLimit: number,
): Promise<{ readonly upTo: number; readonly own: boolean }> {
  if (reader.run === undefined) return { upTo: Number.POSITIVE_INFINITY, own: false };
  // Moving the cursor, marking receipts and keeping where references were shown are writes for the Run: only while it lives.
  const run = await holdRunLive(tx, reader.run.id);
  if (!(await isServedBy(tx, reader.id, run, conversationId))) return { upTo: 0, own: false };
  const [first, last] = [page.at(0), page.at(-1)];
  // The conversation the Run is for: its Task's workroom, or where it was started.
  const own = run.taskId !== null || run.targetConversationId === conversationId;
  if (own || first === undefined || last === undefined) return { upTo: Number.POSITIVE_INFINITY, own };
  const toWake = await firstToWake(tx, reader.id, conversationId, { after: first.convSeq - 1, before: last.convSeq + 1 }, wakeDepthLimit);
  return { upTo: toWake === undefined ? Number.POSITIVE_INFINITY : toWake - 1, own: false };
}

/**
 * Why `target` names nothing the reader can read. A thread is made by its first
 * reply, so the thread under a message the reader can see may not exist yet:
 * then say how to start it, keeping the same error. Anywhere else, including a
 * message the reader cannot see or that does not exist, the text stays the
 * usual one, so it tells nothing about what the reader cannot see.
 */
async function notFound(tx: DbTx, reader: Actor, target: Target, targetText: string): Promise<ConversationNotFoundError> {
  if (target.type !== "thread") return new ConversationNotFoundError(targetText);
  const named = threadParentOf(target);
  const parent = await findConversation(tx, reader.id, named.target);
  if (parent === undefined || !isThreadParent(parent.kind)) return new ConversationNotFoundError(targetText);
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, parent.id), eq(messages.convSeq, target.seq)));
  if (message === undefined) return new ConversationNotFoundError(targetText);
  const parentLabel = target.parentId === undefined ? named.text : parent.target;
  // A direct conversation has no threads (T-669): the message is read, and answered, in the conversation itself.
  if (parent.kind === "dm") {
    return new ConversationNotFoundError(
      targetText,
      `Message ${target.seq} of ${parentLabel} has no thread, and direct conversations have no threads: the message is in ${parentLabel} itself, and a reply goes there too.`,
    );
  }
  return new ConversationNotFoundError(
    targetText,
    `Message ${target.seq} of ${parentLabel} has no replies yet, so ${targetText} has nothing to read. Send to ${targetText} to start its thread.`,
  );
}
