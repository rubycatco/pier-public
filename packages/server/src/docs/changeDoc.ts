/**
 * Making, changing and settling Docs (docs/DESIGN.md §4.3).
 *
 * Every version is a new `doc_versions` row with who last changed each block,
 * and an event in the Doc's conversation records it. A change takes the Doc's
 * row lock first and decides everything under it, so versions of one Doc are
 * written one after another and each change is worked out against the version
 * it really lands on.
 *
 * Text is located by quoting it. An agent's main path is Quote-Replace (`editDoc`): each `{ old_text, new_text }`
 * applies when its old text occurs exactly once; otherwise only that edit is refused, and when none applies the
 * refusal returns the current text. A person's web save, and any whole-Doc submit (`submitDoc`), goes through the
 * block-level three-way merge (`merge.ts`), which answers 409 only where both sides changed the same block to
 * different results.
 *
 * The overwrite guard: an agent's whole-Doc submit that changes or removes a block someone else wrote last (by
 * `block_blame`, `blocks.ts`) is refused with `409 OVERWRITES_OTHERS`, showing that text side by side. Sending the
 * same text again does not help; only `keep_others` (`--keep-others`) or switching to quoting edits gets through.
 * An agent's quoting edit that copies out another author's current text is allowed. A person's web edit changes
 * what they see and is not subject to the guard.
 *
 * Under the lock, in this order: locate the quotes or merge (the overwrite guard is part of the merge) → refuse on
 * unread comments on the touched blocks or the whole Doc (`comments.ts`) → refuse once if settled → write the
 * version, its `block_blame`, its event, and the writer's follow. There is no idempotent replay step yet.
 *
 * Settling locks nothing. The first change to a settled Doc is refused once (`DOC_SETTLED`); the same change sent
 * again with `reopen` writes and puts the Doc back to `working`. Settling does not require resolved comments.
 *
 * Folders and archiving are tidying, not writing (D-42). A move (`PATCH /api/docs/:ref {folder}`, the folder as
 * `normalizeDocFolder` makes it) writes no version and no event, does not touch `updated_at`, read cursors or
 * following, needs no `reopen` on a settled Doc, and wakes no one. Whoever may see a Doc may move it, as whoever
 * may see it may edit it. `{archived: true}` archives a working or settled Doc; `{archived: false}` makes an
 * archived Doc `working` and leaves any other as it is; settling or reopening an archived Doc is refused until it
 * is unarchived. A real change of status records one event (`Archived D-n`, `D-n is working again`, with
 * `metadata.doc_status`) that followers count unread and that wakes no agent; asking for the status the Doc
 * already has records nothing. Edits to an archived Doc are not refused and leave it archived.
 *
 * A rename (`{title}`, on its own) is tidying too (T-1757): it changes `docs.title` and nothing else, whatever the
 * Doc's status, so it needs no `reopen` and holds back for no unread comment. Unlike a move it records one event with
 * both names, which counts as unread for nobody and wakes no one, since the old name is kept nowhere else. The text is
 * left as written: a heading at its top is text, and editing that heading does not rename the Doc.
 */

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  docRef,
  MAX_DOC_CONTENT_LENGTH,
  MAX_DOC_LINES,
  withinDocLines,
  type CreateDocBody,
  type DocCommentDto,
  type DocDto,
  type DocStatus,
  type EditDocBody,
  type KeptDocBlock,
  type MessageDto,
  type RefusedDocEdit,
  type SubmitDocBody,
  type UpdateDocBody,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { findHome, homeOfRun, root, visibleTo } from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversations, docs, docVersions } from "../db/schema.ts";
import {
  ConversationArchivedError,
  DocConflictError,
  DocEditRefusedError,
  DocIsGuideError,
  DocSettledError,
  InvalidRequestError,
  OverwritesOthersError,
} from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { blameBlocks, splitBlocks } from "./blocks.ts";
import { DOC_STATUS_EVENT_KEY, publishDrafts, refuseIfUnreadComments, type Publishing } from "./comments.ts";
import { startsEditing } from "./docChanges.ts";
import { lockDoc, type LockedDoc } from "./docLock.ts";
import { getDoc } from "./docView.ts";
import { mergeDoc, type OthersText } from "./merge.ts";

export interface DocChange {
  readonly doc: DocDto;
  /** The event in the Doc's conversation that records the change; none when nothing changed. */
  readonly event: MessageDto | undefined;
  /** An agent's Run is now changing the Doc, and was not before this (`RunDto.editing`): the live Runs are to be read again. */
  readonly startsEditing?: boolean;
}

/**
 * Makes a Doc, its conversation and its first version. The Doc's audience is
 * its Home's: the conversation named by `home`, or else, when a Run makes the
 * Doc, the one that decides who sees the conversation the Run is in. With
 * neither, or with `home: null`, every actor sees it.
 */
export async function createDoc(tx: DbTx, creator: Actor, body: CreateDocBody): Promise<DocChange & { event: MessageDto }> {
  const run = creator.run === undefined ? undefined : await holdRunLive(tx, creator.run.id);
  const home =
    typeof body.home === "string"
      ? await findHome(tx, creator.id, body.home, "Doc")
      : body.home === undefined && creator.run !== undefined
        ? await homeOfRun(tx, creator.id, creator.run.id, "Doc")
        : null;
  if (home !== null) {
    const [homeRow] = await tx
      .select({ archivedAt: conversations.archivedAt })
      .from(conversations)
      .where(eq(conversations.id, home.id))
      .for("share");
    if (homeRow === undefined || homeRow.archivedAt !== null) {
      throw new ConversationArchivedError(typeof body.home === "string" ? body.home : home.target);
    }
  }

  const [conversation] = await tx
    .insert(conversations)
    .values({ kind: "doc", parentConversationId: home?.id ?? null })
    .returning({ id: conversations.id });
  if (conversation === undefined) throw new Error("INSERT ... RETURNING produced no row");
  const [doc] = await tx
    .insert(docs)
    .values({ conversationId: conversation.id, title: body.title, folder: body.folder ?? null, createdBy: creator.id })
    .returning({ id: docs.id, number: docs.docNumber });
  if (doc === undefined) throw new Error("INSERT ... RETURNING produced no row");

  // News of the Doc reaches whoever made it, and whoever later changes it or talks about it.
  await follow(tx, [creator.id], conversation.id);
  const event = await appendMessage(tx, {
    conversationId: conversation.id,
    senderId: creator.id,
    kind: "event",
    content: `Created ${docRef(doc.number)}: ${body.title}`,
    wakeDepth: wakeDepthOf(creator, run),
    // Only its creator follows it yet, and nobody has to have read that it was made.
    countsUnread: false,
    breaksFreshness: false,
  });
  await tx.insert(docVersions).values({
    docId: doc.id,
    version: 1,
    baseVersion: null,
    authorId: creator.id,
    content: body.content,
    blockBlame: blameBlocks(splitBlocks(body.content), [], { authorId: creator.id, version: 1 }),
    eventSeq: event.convSeq,
    runId: creator.run?.id ?? null,
  });

  return {
    doc: await getDoc(tx, creator.id, doc.id),
    event: toMessageDto({ ...event, senderHandle: creator.handle }),
    startsEditing: creator.run !== undefined,
  };
}

/** The last step before writing: a settled Doc changes only when the writer says it reopens it. */
function refuseIfSettled(doc: LockedDoc, reopen: boolean | undefined): void {
  if (doc.status === "settled" && reopen !== true) {
    throw new DocSettledError(doc.ref, { version: doc.version, settled_version: doc.settledVersion ?? doc.version });
  }
}

/** Agents read a guide as soon as it is stored. One of a channel the writer does not see is not told of. */
async function refuseIfGuide(tx: DbTx, writer: Actor, doc: LockedDoc): Promise<void> {
  const [channel] = await tx
    .select({ name: root.name })
    .from(root)
    .where(and(eq(root.guideDocId, doc.id), isNull(root.archivedAt), visibleTo(writer.id)))
    .limit(1);
  if (channel !== undefined) throw new DocIsGuideError(doc.ref, channel.name ?? "");
}

/** Writes the next version, records it in the Doc's conversation, and returns the Doc as it is afterwards. */
async function writeVersion(
  tx: DbTx,
  writer: Actor,
  doc: LockedDoc,
  change: { readonly content: string; readonly baseVersion: number; readonly summary: string | undefined; readonly note: string },
): Promise<DocChange & { event: MessageDto }> {
  if (change.content.length > MAX_DOC_CONTENT_LENGTH) {
    throw new InvalidRequestError(`${doc.ref} would be longer than ${MAX_DOC_CONTENT_LENGTH} characters.`);
  }
  if (!withinDocLines(change.content)) throw new InvalidRequestError(`${doc.ref} would have more than ${MAX_DOC_LINES} lines.`);
  const version = doc.version + 1;
  const reopened = doc.status === "settled";
  const event = await appendMessage(tx, {
    conversationId: doc.conversationId,
    senderId: writer.id,
    kind: "event",
    content: `Changed ${doc.ref} to version ${version}${change.note}${reopened ? "; it is working again" : ""}${
      change.summary === undefined ? "" : `: ${change.summary}`
    }`,
    wakeDepth: doc.wakeDepth,
    // Whoever follows the Doc sees in their inbox that it changed. It wakes nobody.
    countsUnread: true,
    breaksFreshness: false,
  });
  await tx.insert(docVersions).values({
    docId: doc.id,
    version,
    baseVersion: change.baseVersion,
    authorId: writer.id,
    content: change.content,
    blockBlame: blameBlocks(splitBlocks(change.content), doc.blame, { authorId: writer.id, version }),
    summary: change.summary ?? null,
    eventSeq: event.convSeq,
    runId: writer.run?.id ?? null,
  });
  await tx
    .update(docs)
    .set({ currentVersion: version, ...(reopened ? { status: "working" as const } : {}), updatedAt: sql`now()` })
    .where(eq(docs.id, doc.id));
  await follow(tx, [writer.id], doc.conversationId);
  return {
    doc: await getDoc(tx, writer.id, doc.id),
    event: toMessageDto({ ...event, senderHandle: writer.handle }),
    startsEditing: writer.run !== undefined && (await startsEditing(tx, writer.run.id, doc.id, version)),
  };
}

export interface DocEdit extends DocChange {
  readonly event: MessageDto;
  readonly applied: number;
  readonly refused: readonly RefusedDocEdit[];
}

/**
 * Applies Quote-Replace edits in order, each to the text the ones before it
 * left. An edit whose `old_text` does not occur exactly once is refused on its
 * own; the others still apply. When none applies, nothing is written and the
 * refusal carries the Doc as it is, so the writer can quote from it.
 */
export async function editDoc(tx: DbTx, editor: Actor, reference: string, body: EditDocBody): Promise<DocEdit> {
  const doc = await lockDoc(tx, editor, reference);

  let content = doc.content;
  const refused: RefusedDocEdit[] = [];
  body.edits.forEach((edit, index) => {
    const occurrences = countUpToTwo(content, edit.old_text);
    if (occurrences !== 1) {
      refused.push({ index, reason: occurrences === 0 ? "not_found" : "ambiguous", occurrences });
    } else if (edit.old_text === edit.new_text) {
      refused.push({ index, reason: "unchanged", occurrences });
    } else {
      const at = content.indexOf(edit.old_text);
      content = content.slice(0, at) + edit.new_text + content.slice(at + edit.old_text.length);
    }
  });
  const applied = body.edits.length - refused.length;
  if (applied === 0) {
    throw new DocEditRefusedError(doc.ref, { refused, version: doc.version, content: doc.content });
  }
  await refuseIfUnreadComments(tx, editor, doc, content);
  refuseIfSettled(doc, body.reopen);

  const written = await writeVersion(tx, editor, doc, { content, baseVersion: doc.version, summary: body.summary, note: "" });
  return { ...written, applied, refused };
}

/**
 * Writes the locked Doc's next version with `content`, as a quoting edit would: refused on unread comments on the
 * blocks it touches and on a settled Doc. A Task made from a passage appends its reference with it (tasks/fromDoc.ts).
 */
export async function writeQuotedChange(
  tx: DbTx,
  writer: Actor,
  doc: LockedDoc,
  content: string,
  summary: string,
): Promise<DocChange & { event: MessageDto }> {
  await refuseIfUnreadComments(tx, writer, doc, content);
  refuseIfSettled(doc, false);
  return writeVersion(tx, writer, doc, { content, baseVersion: doc.version, summary, note: "" });
}

export interface DocSubmission extends Omit<DocChange, "startsEditing"> {
  readonly changed: boolean;
  readonly merged: boolean;
  readonly kept: readonly KeptDocBlock[];
  readonly published: readonly DocCommentDto[];
  /** The message that published the drafts, if any were. */
  readonly review: MessageDto | undefined;
  /** The Docs an agent's Run is `editing` changed, by the text and the drafts together: the live Runs are to be read again. */
  readonly editingChanged: boolean;
}

/**
 * Writes the whole Doc as submitted over `base_version`, merging in block by
 * block what others changed since. Refused, with nothing written, where both
 * changed the same blocks differently; and for an agent, where its text would
 * change or remove blocks someone else wrote last, unless it keeps those.
 */
export async function submitDoc(tx: DbTx, writer: Actor, reference: string, body: SubmitDocBody, publishing: Omit<Publishing, "justStored"> = {}): Promise<DocSubmission> {
  const doc = await lockDoc(tx, writer, reference);
  if (body.base_version > doc.version) {
    throw new InvalidRequestError(`${doc.ref} has no version ${body.base_version}; its latest is ${doc.version}.`);
  }
  const [base] =
    body.base_version === doc.version
      ? [{ content: doc.content }]
      : await tx
          .select({ content: docVersions.content })
          .from(docVersions)
          .where(and(eq(docVersions.docId, doc.id), eq(docVersions.version, body.base_version)));
  if (base === undefined) throw new Error(`${doc.ref} has no version ${body.base_version}`);

  const result = mergeDoc({
    base: base.content,
    theirs: doc.content,
    yours: body.content,
    theirAuthorIds: doc.blame.map((entry) => entry.author_id),
    // People see the Doc as they change it; agents are held to what others wrote.
    guard: writer.kind === "agent" ? { submitterId: writer.id, keepOthers: body.keep_others === true } : undefined,
    resolutions: body.resolutions,
  });
  if (result.outcome === "conflict") {
    const handles = await handlesOf(tx, result.conflicts.flatMap((conflict) => conflict.theirAuthorIds));
    throw new DocConflictError(doc.ref, {
      version: doc.version,
      conflicts: result.conflicts.map((conflict) => ({
        base: conflict.base,
        theirs: conflict.theirs,
        their_authors: conflict.theirAuthorIds.map((id) => handles.get(id) ?? ""),
        yours: conflict.yours,
        base_block: conflict.baseBlock,
      })),
    });
  }
  if (result.outcome === "overwrites") {
    throw new OverwritesOthersError(doc.ref, { version: doc.version, overwrites: await keptBlocks(tx, result.overwrites) });
  }
  const kept = await keptBlocks(tx, result.kept);
  // Published against the Doc as it ends up, so that the review mentions who wrote that text.
  const withDrafts = async (written: DocChange, changed: boolean, merged: boolean): Promise<DocSubmission> => {
    const editsNow = written.startsEditing === true;
    const justStored = changed ? { docId: doc.id, version: written.doc.version, startsEditing: editsNow } : undefined;
    const review = body.publish_drafts === true ? await publishDrafts(tx, writer, await lockDoc(tx, writer, doc.id), { ...publishing, justStored }, body.drafts) : undefined;
    return {
      doc: review === undefined ? written.doc : await getDoc(tx, writer.id, doc.id),
      event: written.event,
      changed,
      merged,
      kept,
      published: review?.comments ?? [],
      review: review?.message,
      editingChanged: review?.editingChanged ?? editsNow,
    };
  };
  if (result.content === doc.content) {
    return withDrafts({ doc: await getDoc(tx, writer.id, doc.id), event: undefined }, false, false);
  }
  await refuseIfUnreadComments(tx, writer, doc, result.content);
  refuseIfSettled(doc, body.reopen);
  if (body.by_itself === true) await refuseIfGuide(tx, writer, doc);

  const merged = body.base_version !== doc.version;
  const written = await writeVersion(tx, writer, doc, {
    content: result.content,
    baseVersion: body.base_version,
    summary: body.summary,
    note: merged ? ` (written over version ${body.base_version}, merged with the changes since)` : "",
  });
  return withDrafts(written, true, merged);
}

/**
 * Settles the Doc at its latest version, puts it back to `working`, archives or unarchives it, and moves it
 * to a folder. Settling locks nothing: the next change is refused once, and goes through when sent again
 * with `reopen`. Unarchiving makes an archived Doc `working`, and leaves any other as it is. A move is
 * tidying, not a change to the Doc: no version, no event, no new `updated_at`, no follow, and a settled
 * Doc stays settled. A new title is tidying as well, but recorded (`renameDoc`).
 */
export async function updateDoc(tx: DbTx, actor: Actor, reference: string, body: UpdateDocBody): Promise<DocChange> {
  const doc = await lockDoc(tx, actor, reference);
  if (body.title !== undefined) return renameDoc(tx, actor, doc, body.title);
  if (body.status !== undefined && doc.status === "archived") {
    throw new InvalidRequestError(`${doc.ref} is archived: unarchive it first, which makes it working.`);
  }
  const status: DocStatus =
    body.archived === true ? "archived" : body.archived === false ? (doc.status === "archived" ? "working" : doc.status) : (body.status ?? doc.status);

  if (body.folder !== undefined) {
    await tx
      .update(docs)
      .set({ folder: body.folder })
      .where(and(eq(docs.id, doc.id), sql`${docs.folder} IS DISTINCT FROM ${body.folder}`));
  }
  if (status === doc.status) return { doc: await getDoc(tx, actor.id, doc.id), event: undefined };

  await tx
    .update(docs)
    .set({ status, ...(status === "settled" ? { settledVersion: doc.version } : {}), updatedAt: sql`now()` })
    .where(eq(docs.id, doc.id));
  const event = await appendMessage(tx, {
    conversationId: doc.conversationId,
    senderId: actor.id,
    kind: "event",
    content:
      status === "settled" ? `Settled ${doc.ref} at version ${doc.version}` : status === "archived" ? `Archived ${doc.ref}` : `${doc.ref} is working again`,
    metadata: { [DOC_STATUS_EVENT_KEY]: status },
    wakeDepth: doc.wakeDepth,
    countsUnread: true,
    breaksFreshness: false,
  });
  await follow(tx, [actor.id], doc.conversationId);
  return { doc: await getDoc(tx, actor.id, doc.id), event: toMessageDto({ ...event, senderHandle: actor.handle }) };
}

/** Gives the locked Doc another title and says so in its conversation. Asking for the title it has does nothing. */
async function renameDoc(tx: DbTx, actor: Actor, doc: LockedDoc, title: string): Promise<DocChange> {
  if (title === doc.title) return { doc: await getDoc(tx, actor.id, doc.id), event: undefined };
  await tx.update(docs).set({ title }).where(eq(docs.id, doc.id));
  const event = await appendMessage(tx, {
    conversationId: doc.conversationId,
    senderId: actor.id,
    kind: "event",
    content: `Renamed ${doc.ref} from "${doc.title}" to "${title}"`,
    wakeDepth: doc.wakeDepth,
    // For whoever looks for the old name later; nobody has to have read it.
    countsUnread: false,
    breaksFreshness: false,
  });
  return { doc: await getDoc(tx, actor.id, doc.id), event: toMessageDto({ ...event, senderHandle: actor.handle }) };
}

async function handlesOf(tx: DbTx, ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await tx.select({ id: actors.id, handle: actors.handle }).from(actors).where(inArray(actors.id, unique));
  return new Map(rows.map((row) => [row.id, row.handle]));
}

async function keptBlocks(tx: DbTx, texts: readonly OthersText[]): Promise<KeptDocBlock[]> {
  const handles = await handlesOf(tx, texts.flatMap((text) => text.authorIds));
  return texts.map((text) => ({ text: text.text, authors: text.authorIds.map((id) => handles.get(id) ?? ""), yours: text.yours }));
}

/** How often `part` occurs in `text`, overlaps included, counting no further than 2. */
function countUpToTwo(text: string, part: string): number {
  const first = text.indexOf(part);
  if (first === -1) return 0;
  return text.indexOf(part, first + 1) === -1 ? 1 : 2;
}
