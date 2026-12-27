/**
 * Which conversation a Doc was changed for (T-1722): a line under the reply that followed, a list on the Task, and
 * `Editing D-12` while a Run is at it. Only shown: no one approves, is woken by, or has unread because of any of it.
 *
 * - A version keeps the Run that wrote it (`run_id`). An agent may have several Runs alive at once, so its author and
 *   time do not say which. A person's versions have none, and nor do those from before this was kept.
 * - What the Run then says in the conversation it works in takes every version it has not spoken of yet (`reply_id`,
 *   `putDocChangesUnder`): a message, a request to the owner, comments on the Doc whose conversation it is once they are
 *   published (comments.ts), and in a Task's workroom the event that makes it done or asks someone. A Run woken by a new
 *   topic in a channel answers in the topic's thread, so there it is a reply in the channel, or in the thread of a topic
 *   that called on the agent, or that it opened, in this turn. A channel holds many topics, so what an earlier turn left
 *   unsaid there goes under no later reply. What a Run says anywhere else takes nothing.
 * - Versions no reply followed are under none, and no later Run takes them. The Task still lists them, by `runs.task_id`.
 *
 * Every reply that can take a Run's versions holds the lock of the Run's own conversation: it is sent there, or in a
 * thread of it, which locks both (`lockConversationsInOrder`), or it is comments, which lock the Doc and then, as their
 * message is stored (`appendMessage`), its conversation. They are read under that lock, in a statement of its own, so of
 * two replies at once the later sees what the earlier took and what was stored meanwhile. Nothing read before the lock
 * is used.
 *
 * `lines_added` and `lines_removed` can be worked out again from the two texts (docs/DESIGN.md §3.2 item 9). They are kept,
 * on the last version of each span, because a page of replies would otherwise read both texts of every line it shows:
 * they only ever say how many, and decide nothing. Counted from the version before the span to its last, not added
 * up per version, so that a line written and rewritten before the reply counts once.
 *
 * Both ways nobody learns of what they cannot see: each read here leaves out Docs the reader does not see, and no read
 * of a Doc gives these columns.
 */

import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";

import { docRef, type DocBeingEditedDto, type DocChangeDto, type DocSpanDto, type TaskDocChangeDto } from "@pier/shared/protocol";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { conversations, docs, docVersions, messages, obligations, runs } from "../db/schema.ts";
import { matchBlocks } from "./merge.ts";

/**
 * True for a version in scope as `doc_versions` stored in the turn its Run, in scope as `runs`, is in or was last in.
 * A turn's end is dated by the daemon's clock, so a clock well behind the database's may still show the last seconds
 * of an earlier turn. Until a turn has ended with a date, every version is of this one.
 */
const inThisTurn: SQL<boolean> = sql<boolean>`(${runs.lastTurnEndedAt} IS NULL OR ${docVersions.createdAt} > ${runs.lastTurnEndedAt})`;

/** Whether the version just stored is the first of the Doc its Run made since it last spoke: it is now `editing` it. */
export async function startsEditing(tx: DbTx, runId: string, docId: string, version: number): Promise<boolean> {
  const [earlier] = await tx
    .select({ version: docVersions.version })
    .from(docVersions)
    .innerJoin(runs, eq(runs.id, docVersions.runId))
    .where(and(eq(docVersions.runId, runId), eq(docVersions.docId, docId), isNull(docVersions.replyId), lt(docVersions.version, version), inThisTurn))
    .limit(1);
  return earlier === undefined;
}

/** The live Run that speaks (`holdRunLive`). */
export interface SpeakingRun {
  readonly id: string;
  readonly taskId: string | null;
  readonly targetConversationId: string;
}

/** A version the Run stored earlier in the same transaction, and whether it is now `editing` the Doc for it (`startsEditing`). */
export interface JustStored {
  readonly docId: string;
  readonly version: number;
  readonly startsEditing: boolean;
}

/**
 * Puts what the Run changed in Docs, and has not spoken of, under what it just said. Call it once the message is
 * stored, holding the locks it was stored under. Returns whether the Docs the Run is `editing` changed, counting what
 * was `justStored`: under this at once, it never showed as `editing`; not under it, it does now.
 */
export async function putDocChangesUnder(
  tx: DbTx,
  run: SpeakingRun,
  said: { readonly id: string; readonly conversationId: string },
  justStored?: JustStored,
): Promise<boolean> {
  // What there is to tell when this takes nothing.
  const untaken = justStored?.startsEditing ?? false;
  const elsewhere = said.conversationId !== run.targetConversationId;
  // A Task's Run works in the workroom alone.
  if (elsewhere && run.taskId !== null) return untaken;
  const pending = await tx
    .select({ docId: docVersions.docId, version: docVersions.version, inThisTurn })
    .from(docVersions)
    .innerJoin(runs, eq(runs.id, docVersions.runId))
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .where(and(eq(docVersions.runId, run.id), isNull(docVersions.replyId), or(sql`${conversations.kind} NOT IN ('channel', 'private')`, inThisTurn)))
    .orderBy(asc(docVersions.docId), asc(docVersions.version));
  if (pending.length === 0) return untaken;
  if (elsewhere && !(await answersTopicOf(tx, run, said.conversationId))) return untaken;

  for (const span of spansByDoc(pending, (row) => row.docId)) {
    // oxlint-disable-next-line no-await-in-loop -- one connection, and nearly always one span.
    const texts = await tx
      .select({ version: docVersions.version, content: docVersions.content })
      .from(docVersions)
      .where(and(eq(docVersions.docId, span.key), inArray(docVersions.version, [span.from ?? 0, span.to])));
    const textOf = (version: number | null): string => texts.find((text) => text.version === version)?.content ?? "";
    const { added, removed } = changedLines(textOf(span.from), textOf(span.to));
    const onLast = (count: number): SQL => sql`CASE WHEN ${docVersions.version} = ${span.to} THEN ${count}::int END`;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await tx
      .update(docVersions)
      .set({ replyId: said.id, linesAdded: onLast(added), linesRemoved: onLast(removed) })
      .where(and(eq(docVersions.docId, span.key), gt(docVersions.version, span.from ?? 0), sql`${docVersions.version} <= ${span.to}`));
  }
  return pending.some((row) => row.inThisTurn && !(row.docId === justStored?.docId && row.version === justStored.version));
}

/** Whether the conversation is the thread of a topic in the Run's channel that called on its agent, or that it opened, in this turn. */
async function answersTopicOf(tx: DbTx, run: SpeakingRun, threadId: string): Promise<boolean> {
  const [topic] = await tx
    .select({ id: messages.id })
    .from(conversations)
    .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
    .innerJoin(runs, eq(runs.id, run.id))
    .where(
      and(
        eq(conversations.id, threadId),
        eq(messages.conversationId, run.targetConversationId),
        gt(messages.convSeq, sql`coalesce(${runs.turnFrom}, 0)`),
        or(
          eq(messages.senderId, runs.agentId),
          sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id} AND ${obligations.debtorId} = ${runs.agentId})`,
        ),
      ),
    );
  return topic !== undefined;
}

/**
 * Takes the versions under the messages of a thread about to be deleted, and of the message it hangs from, off their Run
 * (conversations/threadDelete.ts). The foreign key alone would empty `reply_id`, and a Run still alive in the channel would
 * then be `editing` them again and put them under its next reply. Only a Run outside Tasks speaks in a thread, so
 * no Task's list loses them.
 */
export async function forgetDocChangesOf(tx: DbTx, threadId: string, rootMessageId: string): Promise<void> {
  const going = tx.select({ id: messages.id }).from(messages).where(or(eq(messages.conversationId, threadId), eq(messages.id, rootMessageId)));
  await tx
    .update(docVersions)
    .set({ runId: null, replyId: null, linesAdded: null, linesRemoved: null })
    .where(and(isNotNull(docVersions.replyId), inArray(docVersions.replyId, going)));
}

/** What is read of a version: enough for its line, and none of its text. */
const shownColumns = {
  number: docs.docNumber,
  title: docs.title,
  version: docVersions.version,
  added: docVersions.linesAdded,
  removed: docVersions.linesRemoved,
};

/** The Docs changed before each of the messages was said, by message id, among those the reader sees. */
export async function docChangesUnder(db: DbPool, readerId: string, messageIds: readonly string[]): Promise<Map<string, DocChangeDto[]>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select({ ...shownColumns, replyId: docVersions.replyId })
    .from(docVersions)
    .innerJoin(docs, eq(docs.id, docVersions.docId))
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(docVersions.replyId, [...messageIds]), visibleTo(readerId)))
    .orderBy(asc(docs.docNumber), asc(docVersions.version));
  const total = (own: typeof rows, count: "added" | "removed"): number => own.reduce((sum, row) => sum + (row[count] ?? 0), 0);
  const under = new Map<string, DocChangeDto[]>();
  for (const [replyId, own] of Map.groupBy(rows, (row) => row.replyId)) {
    if (replyId === null) continue;
    under.set(replyId, [...Map.groupBy(own, (row) => row.number).values()].map((ofDoc) => ({
      ...lineOf(ofDoc), added: total(ofDoc, "added"), removed: total(ofDoc, "removed"),
    })));
  }
  return under;
}

/** The Docs the Task's Runs changed, said of or not, among those the reader sees. The caller has found the Task for them. */
export async function docChangesOfTask(db: DbPool, readerId: string, taskId: string): Promise<TaskDocChangeDto[]> {
  const rows = await db
    .select({ number: docs.docNumber, title: docs.title, version: docVersions.version })
    .from(runs)
    .innerJoin(docVersions, eq(docVersions.runId, runs.id))
    .innerJoin(docs, eq(docs.id, docVersions.docId))
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(runs.taskId, taskId), visibleTo(readerId)))
    .orderBy(asc(docs.docNumber), asc(docVersions.version));
  return [...Map.groupBy(rows, (row) => row.number).values()].map(lineOf);
}

/** The Docs each of the Runs changed in the turn it is in and has not spoken of, by Run id, among those the reader sees. */
export async function docsBeingEdited(db: DbPool, readerId: string, runIds: readonly string[]): Promise<Map<string, DocBeingEditedDto[]>> {
  if (runIds.length === 0) return new Map();
  const rows = await db
    .selectDistinct({ runId: runs.id, number: docs.docNumber, title: docs.title })
    .from(docVersions)
    .innerJoin(runs, eq(runs.id, docVersions.runId))
    .innerJoin(docs, eq(docs.id, docVersions.docId))
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(docVersions.runId, [...runIds]), isNull(docVersions.replyId), inThisTurn, visibleTo(readerId)))
    .orderBy(asc(docs.docNumber));
  return new Map(
    [...Map.groupBy(rows, (row) => row.runId)].map(([runId, own]) => [runId, own.map((row) => ({ doc_ref: docRef(row.number), title: row.title }))]),
  );
}

interface VersionOfDoc {
  readonly number: number;
  readonly title: string;
  readonly version: number;
}

/** One Doc's versions, ascending, as one line. */
function lineOf(rows: readonly VersionOfDoc[]): TaskDocChangeDto {
  const [first] = rows;
  if (first === undefined) throw new Error("A Doc's line has its versions");
  return { doc_ref: docRef(first.number), title: first.title, spans: spansByDoc(rows, () => "").map(({ from, to }) => ({ from, to })) };
}

/** The unbroken stretches of versions of each Doc, from rows in the order of Doc and version. */
export function spansByDoc<T extends { readonly version: number }>(rows: readonly T[], keyOf: (row: T) => string): (DocSpanDto & { readonly key: string })[] {
  const spans: { key: string; from: number | null; to: number }[] = [];
  for (const row of rows) {
    const [key, last] = [keyOf(row), spans.at(-1)];
    if (last?.key === key && last.to === row.version - 1) last.to = row.version;
    else spans.push({ key, from: row.version === 1 ? null : row.version - 1, to: row.version });
  }
  return spans;
}

/** The text's lines but the blank ones, as `matchBlocks` compares them. */
const linesOf = (text: string) => text.split("\n").filter((line) => line.trim() !== "").map((line) => ({ sha1: line }));

/** How many lines `after` has that `before` does not, in order, and the other way round. Blank lines do not count. */
export function changedLines(before: string, after: string): { readonly added: number; readonly removed: number } {
  const [from, to] = [linesOf(before), linesOf(after)];
  const kept = matchBlocks(from, to).filter((at) => at !== -1).length;
  return { added: to.length - kept, removed: from.length - kept };
}
