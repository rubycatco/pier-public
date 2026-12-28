/**
 * Comments on a Doc (docs/DESIGN.md §4.3): threads anchored by quoting the text, drafts published together as one
 * review, and the gate that keeps an agent from changing text whose comments it has not seen.
 *
 * A review is one atomic change set: the writer's `state='draft'` comments (with a whole-Doc submit's text, when
 * `publish_drafts`) all become `'published'` in one transaction with the same `event_seq`, one chat message in the
 * Doc's conversation that mentions whoever last wrote the text it is about, so an agent is woken once however many
 * comments the review has. Editing quoted text is not resolving: the anchor only shows "text changed in vN".
 * Resolving is explicit, and a published reply opens its thread again. The unread-comment gate counts only open
 * threads on the blocks a change touches, or on the whole Doc.
 */

import { and, asc, eq, inArray, isNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  DOC_COMMENT_CONTEXT_LENGTH,
  type CreateDocCommentBody,
  type DocCommentChangeResponse,
  type DocCommentDto,
  type DocCommentsResponse,
  type DocDto,
  type DocStatus,
  type MarkDocReadBody,
  type MarkDocReadResponse,
  type MessageDto,
  type UpdateDocCommentBody,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { actorsWhoSee } from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, docComments, docs, docVersions, messages, readStates, type DocCommentAnchor } from "../db/schema.ts";
import { DocCommentNotFoundError, DocNotFoundError, ForbiddenError, InvalidRequestError, UnreadDocCommentsError } from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { notWrittenBy } from "../messages/byServer.ts";
import { mentionedHandles } from "../messages/mentions.ts";
import { toMessageDto } from "../messages/queries.ts";
import { settleSaid } from "../messages/readElsewhere.ts";
import { recordRecipients, type ReceiptChanges } from "../messages/receipts.ts";
import { mentionedActorIds, type SeenCursor } from "../messages/sendMessage.ts";
import { enqueueMessagePush } from "../push/queue.ts";
import { splitBlocks } from "./blocks.ts";
import { changedPassage } from "./changedPassage.ts";
import { answeredWhole, answersCounted, DOC_REVIEW_ANSWERS_KEY } from "./commentsAnswered.ts";
import { DOC_REVIEW_DIRECT_COMMENT_KEY, DOC_REVIEW_DIRECT_FOR_KEY, unseenCommentsOf } from "./commentsFor.ts";
import { putDocChangesUnder, type JustStored } from "./docChanges.ts";
import { changedDoc, lockDoc, type ChangedDoc, type LockedDoc } from "./docLock.ts";
import { reviewText, whoAnswers, type Asked, type Notified } from "./review.ts";
import { getDoc } from "./docView.ts";
import { matchBlocks } from "./merge.ts";

const author = alias(actors, "author");
const resolver = alias(actors, "resolver");
const thread = alias(docComments, "thread");
const rootThread = alias(docComments, "root_thread");

/**
 * Metadata key written on `updateDoc` settle/reopen events (`{ doc_status: "settled" | "working" }`) so
 * `DocPage` read confirmations distinguish Doc status changes from Discussion-only events (such as Run
 * failure or runtime account limit notices).
 */
export const DOC_STATUS_EVENT_KEY = "doc_status";

/**
 * SQL predicate matching `messages` rows that represent a `DocPage` body version or status event on `docIdExpr`,
 * leaving Discussion-only events (Run failure notices, runtime limit notices, etc.) to the conversation cursor.
 * The Doc's versions are an array, which does not depend on the message, so they are read once, not for each message.
 */
export function isDocVersionOrStatusEventSql(docIdExpr: SQL | AnyColumn): SQL {
  return sql`(${messages.kind} = 'event' AND (
    ${messages.metadata} ? ${DOC_STATUS_EVENT_KEY}
    OR ${messages.convSeq} = ANY(ARRAY(SELECT ${docVersions.eventSeq} FROM ${docVersions} WHERE ${docVersions.docId} = ${docIdExpr}))
    OR ${messages.content} ~ '^Settled D-[0-9]+ at version [0-9]+$'
    OR ${messages.content} ~ '^D-[0-9]+ is working again$'
  ))`;
}

/** A comment as the API shows it, with what the server needs to know besides. */
interface Comment {
  readonly id: string;
  readonly storedAnchor: DocCommentAnchor | null;
  readonly rootId: string;
  /** The comment it answers: the very one it names while it is a draft, its thread's first once it is published. */
  readonly replyToId: string | null;
  readonly directReplyAuthorId: string | null;
  readonly authorId: string;
  readonly eventSeq: number | null;
  readonly dto: DocCommentDto;
}

/** Where the anchor's quote is in `content`: the occurrence whose surroundings match best. Undefined once it is gone. */
export function locate(content: string, anchor: DocCommentAnchor): { start: number; end: number } | undefined {
  let best: { start: number; end: number; score: number } | undefined;
  for (let at = content.indexOf(anchor.quote); at !== -1; at = content.indexOf(anchor.quote, at + 1)) {
    const end = at + anchor.quote.length;
    const score = commonSuffix(content.slice(0, at), anchor.prefix) + commonPrefix(content.slice(end), anchor.suffix);
    if (best === undefined || score > best.score) best = { start: at, end, score };
  }
  return best === undefined ? undefined : { start: best.start, end: best.end };
}

function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

/** The last ATX heading before `at`, as its text. */
function headingBefore(content: string, at: number): string | null {
  let heading: string | null = null;
  for (const match of content.slice(0, at).matchAll(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) heading = match[1] ?? null;
  return heading;
}

/** The Doc's comments the actor may see, threads in order, each followed by its replies. */
async function commentsOf(db: DbPool, actorId: string, doc: { readonly id: string; readonly content: string }, where?: SQL): Promise<Comment[]> {
  const rows = await db
    .select({
      id: docComments.id,
      number: docComments.commentNumber,
      authorId: docComments.authorId,
      author: author.handle,
      replyToId: docComments.replyToId,
      directReplyAuthorId: thread.authorId,
      directReplyNumber: thread.commentNumber,
      rootReplyId: thread.replyToId,
      rootReplyNumber: rootThread.commentNumber,
      state: docComments.state,
      anchor: docComments.anchor,
      body: docComments.body,
      version: docComments.version,
      resolvedAt: docComments.resolvedAt,
      resolvedBy: resolver.handle,
      eventSeq: docComments.eventSeq,
      createdAt: docComments.createdAt,
    })
    .from(docComments)
    .innerJoin(author, eq(author.id, docComments.authorId))
    .leftJoin(resolver, eq(resolver.id, docComments.resolvedBy))
    .leftJoin(thread, eq(thread.id, docComments.replyToId))
    .leftJoin(rootThread, eq(rootThread.id, thread.replyToId))
    .where(
      and(
        eq(docComments.docId, doc.id),
        or(eq(docComments.state, "published"), eq(docComments.authorId, actorId)),
        where,
      ),
    )
    .orderBy(sql`coalesce(${rootThread.commentNumber}, ${thread.commentNumber}, ${docComments.commentNumber})`, asc(docComments.commentNumber));

  const comments: Comment[] = [];
  for (const row of rows) {
    let anchor: DocCommentDto["anchor"] = null;
    if (row.anchor !== null) {
      const { quote, heading } = row.anchor;
      const at = locate(doc.content, row.anchor);
      if (at === undefined) {
        const [gone] = await db
          .select({ version: sql<number | null>`min(${docVersions.version})` })
          .from(docVersions)
          .where(and(eq(docVersions.docId, doc.id), sql`${docVersions.version} > ${row.version}`, sql`strpos(${docVersions.content}, ${quote}) = 0`));
        anchor = { quote, heading, start: null, end: null, changed_in_version: gone?.version ?? row.version };
      } else {
        anchor = { quote, heading, ...at, changed_in_version: null };
      }
    }
    comments.push({
      id: row.id,
      storedAnchor: row.anchor,
      rootId: row.rootReplyId ?? row.replyToId ?? row.id,
      replyToId: row.replyToId,
      directReplyAuthorId: row.directReplyAuthorId,
      authorId: row.authorId,
      eventSeq: row.eventSeq,
      dto: {
        number: row.number,
        author: row.author,
        reply_to: row.rootReplyNumber ?? row.directReplyNumber,
        state: row.state,
        anchor,
        body: row.body,
        version: row.version,
        resolved: row.resolvedAt === null ? null : { by: row.resolvedBy ?? "", at: row.resolvedAt.toISOString() },
        created_at: row.createdAt.toISOString(),
      },
    });
  }
  return comments;
}

/** Reuse the thread's visibility and first missing version without marking any comments as seen. */
export async function getCommentChange(db: DbPool, actorId: string, reference: string, number: number): Promise<DocCommentChangeResponse> {
  const doc = await getDoc(db, actorId, reference);
  const content = await currentContent(db, doc.id, doc.version);
  const [comment] = await commentsOf(db, actorId, { id: doc.id, content }, eq(docComments.commentNumber, number));
  if (comment === undefined) throw new DocCommentNotFoundError(doc.ref, number);
  const version = comment.dto.anchor?.changed_in_version;
  if (version === null || version === undefined || comment.storedAnchor === null || version <= comment.dto.version) {
    throw new InvalidRequestError("This comment has no changed quote to compare.");
  }

  const before = await currentContent(db, doc.id, version - 1);
  const at = locate(before, comment.storedAnchor);
  const [change] = await db
    .select({ content: docVersions.content, author: actors.handle })
    .from(docVersions)
    .innerJoin(actors, eq(actors.id, docVersions.authorId))
    .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, version)));
  if (at === undefined || change === undefined) throw new Error("The versions for a changed quote are inconsistent.");
  return { version, author: change.author, ...changedPassage(before, change.content, at) };
}

/** Up to which `conv_seq` of the Doc's conversation the actor has seen its comments. */
async function seenUpTo(db: DbPool, actorId: string, docId: string): Promise<number> {
  const [state] = await db
    .select({ seq: readStates.lastReadSeq })
    .from(readStates)
    .where(and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "doc"), eq(readStates.targetId, docId)));
  return state?.seq ?? 0;
}

async function markSeen(tx: DbTx, actorId: string, docId: string, seq: number): Promise<void> {
  await tx
    .insert(readStates)
    .values({ actorId, targetKind: "doc", targetId: docId, lastReadSeq: seq })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { lastReadSeq: sql`GREATEST(${readStates.lastReadSeq}, excluded.last_read_seq)` },
    });
}

async function currentContent(db: DbPool, docId: string, version: number): Promise<string> {
  const [row] = await db
    .select({ content: docVersions.content })
    .from(docVersions)
    .where(and(eq(docVersions.docId, docId), eq(docVersions.version, version)));
  if (row === undefined) throw new Error(`Doc ${docId} has no version ${version}`);
  return row.content;
}

function minNonNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * Checks visibility and holds a `FOR SHARE` row lock on `docs` until the transaction commits so no concurrent
 * Doc mutation (`lockDoc`'s `FOR UPDATE`) can commit an unseen version, status event, or comment publication
 * between reading the Doc snapshot and advancing the caller's `DocPage` read cursor.
 */
async function getDocForRead(tx: DbTx, actorId: string, reference: string): Promise<DocDto> {
  const visible = await getDoc(tx, actorId, reference);
  const [locked] = await tx
    .select({
      status: docs.status,
      version: docs.currentVersion,
      settledVersion: docs.settledVersion,
    })
    .from(docs)
    .where(eq(docs.id, visible.id))
    .for("share");
  if (locked === undefined) throw new DocNotFoundError(reference);
  return {
    ...visible,
    status: locked.status,
    version: locked.version,
    settled_version: locked.settledVersion,
  };
}

/**
 * Advances a person's `DocPage` cursor (`target_kind = 'doc'`) over Doc version/status events and published
 * reviews actually shown on screen, stopping strictly before any newer unshown version/status event or
 * unshown comment publication, and leaving the Discussion chat cursor (`target_kind = 'conv'`) untouched.
 */
async function advanceHumanDocSeen(
  tx: DbTx,
  readerId: string,
  doc: DocDto,
  body: MarkDocReadBody,
): Promise<{ readonly lastReadSeq: number; readonly advanced: boolean }> {
  const seen = await seenUpTo(tx, readerId, doc.id);
  const hasShownBody = body.version !== undefined;
  const hasShownComments = typeof body.comment_seq === "number";
  if (!hasShownBody && !hasShownComments) return { lastReadSeq: seen, advanced: false };

  const [convState] = await tx
    .select({
      lastReadSeq: readStates.lastReadSeq,
      following: readStates.following,
      pinnedAt: readStates.pinnedAt,
    })
    .from(readStates)
    .where(
      and(
        eq(readStates.actorId, readerId),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, doc.conversation_id),
      ),
    );
  const effectiveSeen = Math.max(seen, convState?.lastReadSeq ?? 0);
  const pinCutoff = convState?.following !== true ? (convState?.pinnedAt ?? null) : null;
  const docEventSql = isDocVersionOrStatusEventSql(sql`${doc.id}::uuid`);

  let firstUnshownEventSeq: number | null = null;
  if (!hasShownBody) {
    const [unshownEvent] = await tx
      .select({ seq: sql<number | null>`min(${messages.convSeq})` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, doc.conversation_id),
          docEventSql,
          eq(messages.countsUnread, true),
          sql`${messages.convSeq} > ${effectiveSeen}`,
          pinCutoff === null ? undefined : sql`${messages.createdAt} > ${pinCutoff}`,
          notWrittenBy(readerId),
        ),
      );
    firstUnshownEventSeq = unshownEvent?.seq ?? null;
  } else {
    const shownVersion = body.version!;
    if (shownVersion > doc.version) {
      throw new InvalidRequestError(`${doc.ref} has no version ${shownVersion}; its latest is ${doc.version}.`);
    }
    const statusMatches = body.status === undefined || body.status === doc.status;
    if (shownVersion < doc.version || !statusMatches) {
      const [shownRow] = await tx
        .select({ seq: docVersions.eventSeq })
        .from(docVersions)
        .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, shownVersion)));
      if (shownRow === undefined) {
        throw new InvalidRequestError(`${doc.ref} has no version ${shownVersion}.`);
      }
      let shownAnchorSeq = shownRow.seq;
      if (body.status === "settled") {
        const [nextRow] =
          shownVersion < doc.version
            ? await tx
                .select({ seq: sql<number | null>`min(${docVersions.eventSeq})` })
                .from(docVersions)
                .where(and(eq(docVersions.docId, doc.id), sql`${docVersions.version} > ${shownVersion}`))
            : [{ seq: null }];
        const nextVersionSeq = nextRow?.seq ?? null;
        const [settledRow] = await tx
          .select({ seq: sql<number | null>`min(${messages.convSeq})` })
          .from(messages)
          .where(
            and(
              eq(messages.conversationId, doc.conversation_id),
              eq(messages.kind, "event"),
              sql`(${messages.metadata}->>${DOC_STATUS_EVENT_KEY} = 'settled' OR ${messages.content} ~ '^Settled D-[0-9]+ at version [0-9]+$')`,
              sql`${messages.convSeq} > ${shownRow.seq}`,
              nextVersionSeq === null ? undefined : sql`${messages.convSeq} < ${nextVersionSeq}`,
            ),
          );
        if (settledRow?.seq !== null && settledRow?.seq !== undefined) {
          shownAnchorSeq = settledRow.seq;
        }
      }
      const [unshownEvent] = await tx
        .select({ seq: sql<number | null>`min(${messages.convSeq})` })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, doc.conversation_id),
            docEventSql,
            eq(messages.countsUnread, true),
            sql`${messages.convSeq} > ${shownAnchorSeq}`,
            notWrittenBy(readerId),
          ),
        );
      firstUnshownEventSeq = unshownEvent?.seq ?? null;
    }
  }

  const [unshownComment] = await tx
    .select({ seq: sql<number | null>`min(${docComments.eventSeq})` })
    .from(docComments)
    .innerJoin(
      messages,
      and(eq(messages.conversationId, doc.conversation_id), eq(messages.convSeq, docComments.eventSeq)),
    )
    .where(
      and(
        eq(docComments.docId, doc.id),
        eq(docComments.state, "published"),
        sql`${docComments.eventSeq} > ${effectiveSeen}`,
        pinCutoff === null ? undefined : sql`${messages.createdAt} > ${pinCutoff}`,
        sql`${docComments.authorId} <> ${readerId}`,
        hasShownComments ? sql`${docComments.eventSeq} > ${body.comment_seq!}` : undefined,
      ),
    );
  const firstUnshownCommentSeq = unshownComment?.seq ?? null;
  const stopBefore = minNonNull(firstUnshownEventSeq, firstUnshownCommentSeq);

  const [target] = await tx
    .select({ seq: sql<number | null>`max(${messages.convSeq})` })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, doc.conversation_id),
        or(docEventSql, sql`${messages.metadata} ? 'doc_review'`),
        stopBefore === null ? undefined : sql`${messages.convSeq} < ${stopBefore}`,
      ),
    );
  const nextSeq = Math.max(seen, target?.seq ?? 0);
  const advanced = nextSeq > seen;
  if (advanced) await markSeen(tx, readerId, doc.id, nextSeq);
  return { lastReadSeq: nextSeq, advanced };
}

/**
 * Confirms the Doc version/status and published comments a person actually viewed on `DocPage`
 * (`POST /api/docs/:ref/read`).
 */
export async function markDocRead(
  tx: DbTx,
  reader: Actor,
  reference: string,
  body: MarkDocReadBody,
): Promise<MarkDocReadResponse> {
  if (reader.kind !== "human") {
    throw new ForbiddenError("Only people mark a Doc page read. An agent reads it: pier doc show <D-n>");
  }
  const doc = await getDocForRead(tx, reader.id, reference);
  const { lastReadSeq, advanced } = await advanceHumanDocSeen(tx, reader.id, doc, body);
  return { last_read_seq: lastReadSeq, advanced };
}

export interface ListDocCommentsOptions {
  readonly peek?: boolean | undefined;
  readonly seenVersion?: number | undefined;
  readonly seenStatus?: DocStatus | undefined;
  readonly onReadAdvanced?: (() => void) | undefined;
}

/** The Doc's comments as the actor may see them. Fetching them counts as having seen them unless `peek` is true. */
export async function listComments(
  tx: DbTx,
  actor: Actor,
  reference: string,
  options: ListDocCommentsOptions = {},
): Promise<DocCommentsResponse> {
  const doc = options.peek === true ? await getDoc(tx, actor.id, reference) : await getDocForRead(tx, actor.id, reference);
  const comments = await commentsOf(tx, actor.id, { id: doc.id, content: await currentContent(tx, doc.id, doc.version) });
  const maxPublishedCommentSeq = Math.max(
    0,
    ...comments.filter((comment) => comment.dto.state === "published").map((comment) => comment.eventSeq ?? 0),
  );
  if (options.peek !== true) {
    if (actor.kind === "human") {
      const { advanced } = await advanceHumanDocSeen(tx, actor.id, doc, {
        version: options.seenVersion,
        status: options.seenStatus,
        comment_seq: maxPublishedCommentSeq,
      });
      if (advanced) options.onReadAdvanced?.();
      return {
        comments: comments.map((comment) => comment.dto),
        ...(await unseenCommentsOf(tx, actor, doc)),
        comment_seq: maxPublishedCommentSeq,
      };
    }
    const latest = Math.max(0, ...comments.map((comment) => comment.eventSeq ?? 0));
    if (latest > 0) {
      const seen = await seenUpTo(tx, actor.id, doc.id);
      if (latest > seen) {
        await markSeen(tx, actor.id, doc.id, latest);
        options.onReadAdvanced?.();
      }
    }
    return {
      comments: comments.map((comment) => comment.dto),
      unseen_comments: 0,
      comment_seq: maxPublishedCommentSeq,
    };
  }

  return {
    comments: comments.map((comment) => comment.dto),
    ...(await unseenCommentsOf(tx, actor, doc)),
    comment_seq: maxPublishedCommentSeq,
  };
}

export interface PublishedComments {
  readonly doc: ChangedDoc;
  readonly comments: readonly DocCommentDto[];
  /** The message that published them; none for a draft. */
  readonly message: MessageDto | undefined;
  /** The Docs its writer's Run is `editing` changed (`putDocChangesUnder`): the live Runs are to be read again. */
  readonly editingChanged?: boolean;
}

/** What goes with comments as they are published. */
export interface Publishing {
  /** What the writer's Run has seen of the Doc's conversation, as its daemon says; without it, how far the agent has read there stands in. */
  readonly seen?: SeenCursor | undefined;
  /** Takes the conversations whose receipts this changed. */
  readonly changes?: ReceiptChanges;
  /** The text sent with them. */
  readonly justStored?: JustStored | undefined;
}

/** Makes a comment: published at once as a review of its own, or kept as a draft. */
export async function createComment(tx: DbTx, writer: Actor, reference: string, body: CreateDocCommentBody, publishing: Publishing = {}): Promise<PublishedComments> {
  const doc = await lockDoc(tx, writer, reference);

  let replyToId: string | null = null;
  let anchor: DocCommentAnchor | null = null;
  if (body.reply_to !== undefined) {
    const [answered] = await tx
      .select({ id: docComments.id })
      .from(docComments)
      .where(and(eq(docComments.docId, doc.id), eq(docComments.commentNumber, body.reply_to), eq(docComments.state, "published")));
    if (answered === undefined) throw new DocCommentNotFoundError(doc.ref, body.reply_to);
    // Kept as the specific comment answered while in draft so `publish` knows whose comment was replied to;
    // normalized to the root comment once published.
    replyToId = answered.id;
  } else if (body.quote !== undefined) {
    const at = doc.content.indexOf(body.quote);
    if (at === -1 || doc.content.indexOf(body.quote, at + 1) !== -1) {
      throw new InvalidRequestError(
        `The quote must occur exactly once in ${doc.ref} as it is (version ${doc.version}); it occurs ${at === -1 ? "nowhere" : "more than once"}. Quote more of the text around it.`,
      );
    }
    const end = at + body.quote.length;
    anchor = {
      quote: body.quote,
      prefix: doc.content.slice(Math.max(0, at - DOC_COMMENT_CONTEXT_LENGTH), at),
      suffix: doc.content.slice(end, end + DOC_COMMENT_CONTEXT_LENGTH),
      heading: headingBefore(doc.content, at),
    };
  }

  const [comment] = await tx
    .insert(docComments)
    .values({ docId: doc.id, version: doc.version, authorId: writer.id, replyToId, anchor, body: body.body, state: "draft" })
    .returning({ id: docComments.id });
  if (comment === undefined) throw new Error("INSERT ... RETURNING produced no row");
  if (body.draft === true) {
    const [draft] = await commentsOf(tx, writer.id, doc, eq(docComments.id, comment.id));
    if (draft === undefined) throw new Error("A comment just made is missing");
    return { doc: changedDoc(doc), comments: [draft.dto], message: undefined };
  }
  return publish(tx, writer, doc, [comment.id], publishing);
}

/** Publishes the writer's drafts on the Doc, or those with these numbers, as one review. */
export async function publishReview(tx: DbTx, writer: Actor, reference: string, publishing: Publishing = {}, numbers?: readonly number[]): Promise<PublishedComments> {
  const doc = await lockDoc(tx, writer, reference);
  const published = await publishDrafts(tx, writer, doc, publishing, numbers);
  if (published === undefined) throw new InvalidRequestError(numbers === undefined ? `You have no draft comments on ${doc.ref}.` : `None of those comments on ${doc.ref} is a draft of yours now.`);
  return published;
}

/** Publishes the writer's drafts on the Doc, held under its lock, or those with these numbers, as one review; undefined when there are none. */
export async function publishDrafts(tx: DbTx, writer: Actor, doc: LockedDoc, publishing: Publishing, numbers?: readonly number[]): Promise<PublishedComments | undefined> {
  const drafts = await tx
    .select({ id: docComments.id })
    .from(docComments)
    .where(and(
      eq(docComments.docId, doc.id),
      eq(docComments.authorId, writer.id),
      eq(docComments.state, "draft"),
      numbers === undefined ? undefined : inArray(docComments.commentNumber, [...numbers]),
    ));
  return drafts.length === 0 ? undefined : publish(tx, writer, doc, drafts.map((draft) => draft.id), publishing);
}

async function publish(tx: DbTx, writer: Actor, doc: LockedDoc, ids: readonly string[], { seen, changes = new Set(), justStored }: Publishing): Promise<PublishedComments> {
  const drafts = await commentsOf(tx, writer.id, doc, inArray(docComments.id, [...ids]));
  // An answer opens its thread again.
  const answered = [...new Set(drafts.filter((comment) => comment.rootId !== comment.id).map((comment) => comment.rootId))];
  if (answered.length > 0) {
    await tx.update(docComments).set({ resolvedAt: null, resolvedBy: null }).where(inArray(docComments.id, answered));
  }

  const { rootId, notified, directFor, directComment, asked } = await whoToNotify(tx, writer, doc, drafts, answered);
  const those: Notified[] =
    notified.length === 0
      ? []
      : await tx.select({ id: actors.id, handle: actors.handle, kind: actors.kind, archivedAt: actors.archivedAt }).from(actors).where(inArray(actors.id, notified));
  const answering = whoAnswers(writer.kind === "human" ? asked : [], those);
  const answers = await answersCounted(tx, writer, doc, drafts);
  const message = await appendMessage(tx, {
    conversationId: doc.conversationId,
    senderId: writer.id,
    kind: "chat",
    content: reviewText(doc, drafts.map((comment) => comment.dto), those.map((actor) => actor.handle).toSorted(), answering),
    mentions: notified,
    metadata: {
      doc_review: doc.ref,
      [DOC_REVIEW_DIRECT_FOR_KEY]: directFor,
      [DOC_REVIEW_DIRECT_COMMENT_KEY]: directComment,
      ...(answers.length === 0 ? {} : { [DOC_REVIEW_ANSWERS_KEY]: answers }),
    },
    wakeDepth: doc.wakeDepth,
    countsUnread: true,
    breaksFreshness: true,
  });
  await tx
    .update(docComments)
    .set({
      state: "published",
      eventSeq: message.convSeq,
      replyToId: sql`coalesce((SELECT "parent"."reply_to_id" FROM "doc_comments" AS "parent" WHERE "parent"."id" = ${docComments.replyToId}), ${docComments.replyToId})`,
    })
    .where(inArray(docComments.id, [...ids]));
  await follow(tx, [...new Set([writer.id, ...notified])], doc.conversationId);
  // An agent is done with what it answers here as with what it answers in a message (messages/sendMessage.ts).
  if (writer.kind === "agent") {
    const evidence = { seen, answers: await answeredWhole(tx, writer.id, doc, answers) };
    await settleSaid(tx, writer, doc.run, { id: doc.conversationId, kind: "doc" }, message.convSeq, evidence, changes);
  }
  // Receipts as on any message (messages/sendMessage.ts). After the follow, which decides whom the review needs (docs/DESIGN.md §4.7).
  if (writer.kind === "human") await recordRecipients(tx, message, { id: doc.conversationId, kind: "doc", rootId });
  await enqueueMessagePush(tx, message);
  const editingChanged = doc.run !== undefined && (await putDocChangesUnder(tx, doc.run, message, justStored));

  const published = await commentsOf(tx, writer.id, doc, inArray(docComments.id, [...ids]));
  return { doc: changedDoc(doc), comments: published.map((comment) => comment.dto), message: toMessageDto({ ...message, senderHandle: writer.handle }), editingChanged };
}

/**
 * Who a review is for, other than its writer, among those who see the Doc (`rootId`: the conversation that decides it):
 * - `notified` (delivery and wake semantics): whoever last wrote the text a comment quotes (all of it,
 *   for a comment on the whole Doc), whoever wrote in a thread that is answered, and whoever is
 *   mentioned as `@handle`.
 * - `directFor` (Docs sidebar `needs_me` badge): the narrower subset explicitly mentioned as `@handle`
 *   in a comment body or whose specific comment was directly replied to.
 * - `directComment`: for each of `directFor`, the number of the first comment that is for it, which its notification
 *   opens. Numbers, not where a reply is filed: publishing files a reply under its thread's first comment.
 * - `asked`: for each new comment on a passage that is still there, whom it names and who wrote that passage, which say
 *   who answers it (`whoAnswers`).
 */
async function whoToNotify(
  tx: DbTx,
  writer: Actor,
  doc: LockedDoc,
  comments: readonly Comment[],
  answeredThreads: readonly string[],
): Promise<{ readonly rootId: string; readonly notified: string[]; readonly directFor: string[]; readonly directComment: Record<string, number>; readonly asked: Asked[] }> {
  const blocks = splitBlocks(doc.content);
  const candidates = new Set<string>();
  // Those it is directly for, each with the first comment for them.
  const firstFor = new Map<string, number>();
  const asked = new Map<number, Asked>();
  const direct = (id: string, number: number) => firstFor.set(id, Math.min(number, firstFor.get(id) ?? number));
  for (const comment of comments) {
    if (comment.directReplyAuthorId !== null) {
      candidates.add(comment.directReplyAuthorId);
      direct(comment.directReplyAuthorId, comment.dto.number);
    }
    if (comment.rootId !== comment.id) continue;
    const anchor = comment.dto.anchor;
    const quoted = blocks.flatMap((block, index) => {
      const authorId = doc.blame[index]?.author_id;
      const inIt = anchor === null || (anchor.start !== null && block.start < anchor.end && anchor.start < block.end);
      return authorId !== undefined && inIt ? [authorId] : [];
    });
    for (const id of quoted) candidates.add(id);
    if (anchor !== null && anchor.start !== null) asked.set(comment.dto.number, { number: comment.dto.number, names: mentionedHandles(comment.dto.body).length, named: [], quoted });
  }
  if (answeredThreads.length > 0) {
    const writers = await tx
      .select({ authorId: docComments.authorId })
      .from(docComments)
      .where(
        and(
          eq(docComments.state, "published"),
          or(inArray(docComments.id, [...answeredThreads]), inArray(docComments.replyToId, [...answeredThreads])),
        ),
      );
    for (const row of writers) candidates.add(row.authorId);
  }
  const [conversation] = await tx
    .select({ rootId: sql<string>`coalesce(${conversations.parentConversationId}, ${conversations.id})` })
    .from(conversations)
    .where(eq(conversations.id, doc.conversationId));
  const rootId = conversation?.rootId ?? doc.conversationId;
  for (const comment of comments) {
    for (const id of await mentionedActorIds(tx, rootId, comment.dto.body)) {
      candidates.add(id);
      direct(id, comment.dto.number);
      asked.get(comment.dto.number)?.named.push(id);
    }
  }
  candidates.delete(writer.id);
  firstFor.delete(writer.id);
  const seeing = new Set(await actorsWhoSee(tx, doc.conversationId, [...candidates]));
  const directFor = [...firstFor.keys()].filter((id) => seeing.has(id)).toSorted();
  return {
    rootId,
    notified: [...seeing].toSorted(),
    directFor,
    directComment: Object.fromEntries(directFor.map((id) => [id, firstFor.get(id)!])),
    asked: [...asked.values()],
  };
}

/** Resolves a thread, or opens it again. Naming a reply means its thread. */
export async function updateComment(
  tx: DbTx,
  actor: Actor,
  reference: string,
  number: number,
  body: UpdateDocCommentBody,
): Promise<{ readonly doc: ChangedDoc; readonly comment: DocCommentDto; readonly message: MessageDto | undefined }> {
  const doc = await lockDoc(tx, actor, reference);
  const [named] = await tx
    .select({ id: docComments.id, replyToId: docComments.replyToId })
    .from(docComments)
    .where(and(eq(docComments.docId, doc.id), eq(docComments.commentNumber, number), eq(docComments.state, "published")));
  if (named === undefined) throw new DocCommentNotFoundError(doc.ref, number);
  const rootId = named.replyToId ?? named.id;

  const [changed] = await tx
    .update(docComments)
    .set(body.resolved ? { resolvedAt: sql`now()`, resolvedBy: actor.id } : { resolvedAt: null, resolvedBy: null })
    .where(and(eq(docComments.id, rootId), body.resolved ? isNull(docComments.resolvedAt) : sql`${docComments.resolvedAt} IS NOT NULL`))
    .returning({ number: docComments.commentNumber });
  let message: MessageDto | undefined;
  if (changed !== undefined) {
    const event = await appendMessage(tx, {
      conversationId: doc.conversationId,
      senderId: actor.id,
      kind: "event",
      content: `${body.resolved ? "Resolved" : "Reopened"} comment [${changed.number}] on ${doc.ref}`,
      wakeDepth: doc.wakeDepth,
      // The thread itself shows it; nobody has to be told.
      countsUnread: false,
      breaksFreshness: false,
    });
    message = toMessageDto({ ...event, senderHandle: actor.handle });
  }
  const [root] = await commentsOf(tx, actor.id, doc, eq(docComments.id, rootId));
  if (root === undefined) throw new Error("A comment just changed is missing");
  return { doc: changedDoc(doc), comment: root.dto, message };
}

/**
 * Refuses an agent's change from `doc.content` to `next` when an open thread
 * on the text it changes, or on the whole Doc, has a comment by someone else
 * that the agent has not fetched. People see the comments as they edit.
 */
export async function refuseIfUnreadComments(tx: DbTx, writer: Actor, doc: LockedDoc, next: string): Promise<void> {
  if (writer.kind !== "agent") return;
  const seen = await seenUpTo(tx, writer.id, doc.id);
  const unseen = await commentsOf(
    tx,
    writer.id,
    doc,
    and(eq(docComments.state, "published"), sql`${docComments.eventSeq} > ${seen}`, sql`${docComments.authorId} <> ${writer.id}`),
  );
  if (unseen.length === 0) return;

  const before = splitBlocks(doc.content);
  const kept = matchBlocks(before, splitBlocks(next));
  const touched = before.filter((_, index) => kept[index] === -1);
  const threads = await commentsOf(tx, writer.id, doc, inArray(docComments.id, [...new Set(unseen.map((comment) => comment.rootId))]));
  const concerned = new Set(
    threads
      .filter(({ dto }) => {
        if (dto.resolved !== null) return false;
        if (dto.anchor === null) return true;
        const { start, end } = dto.anchor;
        return start !== null && touched.some((block) => block.start < end && start < block.end);
      })
      .map((root) => root.id),
  );
  if (concerned.size === 0) return;
  const all = await commentsOf(tx, writer.id, doc, eq(docComments.state, "published"));
  throw new UnreadDocCommentsError(doc.ref, { comments: all.filter((comment) => concerned.has(comment.rootId)).map((comment) => comment.dto) });
}
