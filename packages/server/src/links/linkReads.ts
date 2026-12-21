/**
 * The reads `links.ts` builds its graph from (T-591), each for a batch of Tasks, each only what the reader may see.
 * Nothing here writes: a thread that does not exist yet is not made (no `findOrigin`), and nothing is marked read.
 */

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import { parseRef, type ConversationKind, type LinkPrDto, type LinkReportDto, type PierRef, type TaskDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { annotateMergedPrs, type LiveReleases } from "../release.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, docs, messages, taskDependencies, tasks } from "../db/schema.ts";
import { findDocs } from "../docs/docView.ts";
import { markdownRefs } from "../refs/markdownRefs.ts";
import { messageContainsAny, messageRef, resolve } from "../refs/refs.ts";
import { findTasks } from "../tasks/taskView.ts";

/** More would be a crowd, not a graph: the rest is in the Task's References. */
export const MAX_NAMES_PER_TEXT = 12;
/** Message references in one text resolved one by one; Tasks and Docs are read in one query each. */
const MAX_MESSAGE_NAMES_PER_TEXT = 6;
const EXCERPT_LENGTH = 120;

export interface MessageRow {
  readonly id: string;
  readonly conversationId: string;
  readonly conversationKind: ConversationKind;
  readonly target: string;
  readonly seq: number;
  readonly senderHandle: string;
  readonly content: string;
  readonly createdAt: Date;
}

/** `content`'s first non-empty line, shortened. */
export function excerptOf(content: string): string {
  const line = content.split("\n").find((each) => each.trim() !== "")?.trim() ?? "";
  return line.length <= EXCERPT_LENGTH ? line : `${line.slice(0, EXCERPT_LENGTH - 1)}…`;
}

/** The messages with these ids whose conversations the reader may see. */
export async function messagesById(db: DbPool, reader: Actor, ids: readonly string[]): Promise<Map<string, MessageRow>> {
  if (ids.length === 0) return new Map();
  return new Map((await selectMessageRows(db, reader, inArray(messages.id, [...new Set(ids)]))).map((row) => [row.id, row]));
}

/** Message `seq` of the conversation, if the reader may see it. */
export async function messageAt(db: DbPool, reader: Actor, conversationId: string, seq: number): Promise<MessageRow | undefined> {
  const [row] = await selectMessageRows(db, reader, and(eq(messages.conversationId, conversationId), eq(messages.convSeq, seq)) as SQL);
  return row;
}

async function selectMessageRows(db: DbPool, reader: Actor, where: SQL): Promise<MessageRow[]> {
  return db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      conversationKind: conversations.kind,
      target: targetFor(reader.id),
      seq: messages.convSeq,
      senderHandle: actors.handle,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(and(where, visibleTo(reader.id)));
}

export const refOfRow = (row: Pick<MessageRow, "target" | "seq">, reader: Actor): string =>
  messageRef(row.target, row.seq, reader.handle.toLowerCase());

/** The visible Tasks whose workrooms these are, by workroom id. */
export async function tasksByWorkroom(db: DbPool, reader: Actor, workroomIds: readonly string[]): Promise<Map<string, TaskDto>> {
  if (workroomIds.length === 0) return new Map();
  const found = await findTasks(db, reader.id, inArray(tasks.workroomConversationId, [...new Set(workroomIds)]), workroomIds.length);
  return new Map(found.map((task) => [task.workroom_conversation_id, task]));
}

/** The visible Docs whose conversations these are, by conversation id. */
export async function docsByConversation(
  db: DbPool,
  reader: Actor,
  conversationIds: readonly string[],
): Promise<Map<string, { readonly ref: string; readonly title: string }>> {
  if (conversationIds.length === 0) return new Map();
  const found = await findDocs(db, reader.id, inArray(docs.conversationId, [...new Set(conversationIds)]), conversationIds.length);
  return new Map(found.map((doc) => [doc.conversation_id, { ref: doc.ref, title: doc.title }]));
}

/** The visible Tasks made from a message in one of these conversations (a workroom, or a thread and its root). */
export async function tasksMadeIn(db: DbPool, reader: Actor, made: SQL, limit: number): Promise<TaskDto[]> {
  return findTasks(db, reader.id, inArray(tasks.originMessageId, db.select({ id: messages.id }).from(messages).where(made)), limit);
}

/** The visible Tasks that depend on one of these Tasks. */
export async function dependentsOf(db: DbPool, reader: Actor, taskIds: readonly string[], limit: number): Promise<TaskDto[]> {
  if (taskIds.length === 0) return [];
  const needing = db.select({ id: taskDependencies.taskId }).from(taskDependencies).where(inArray(taskDependencies.dependsOnTaskId, [...taskIds]));
  return findTasks(db, reader.id, inArray(tasks.id, needing), limit);
}

/**
 * The brief of each of these workrooms: the message right after the event that made the Task (`conv_seq = 2`), when
 * it is a chat message said with the Task (`wakes_assignee`). A Task made without one has none: a later message is not it.
 */
const isBrief: SQL = sql`${messages.convSeq} = 2 AND ${messages.kind} = 'chat' AND ${messages.metadata} @> '{"wakes_assignee": true}'::jsonb`;

export async function briefsOf(db: DbPool, workroomIds: readonly string[]): Promise<Map<string, { readonly content: string }>> {
  if (workroomIds.length === 0) return new Map();
  const rows = await db
    .select({ conversationId: messages.conversationId, content: messages.content })
    .from(messages)
    .where(and(inArray(messages.conversationId, [...workroomIds]), isBrief));
  return new Map(rows.map((row) => [row.conversationId, { content: row.content }]));
}

/** The briefs the reader may see that hold one of `forms` as itself (the reference index), with their workrooms. */
export async function briefsNaming(
  db: DbPool,
  reader: Actor,
  forms: ReadonlySet<string>,
): Promise<{ readonly conversationId: string; readonly content: string }[]> {
  if (forms.size === 0) return [];
  return db
    .select({ conversationId: messages.conversationId, content: messages.content })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    // Only those the reader may see count toward the limit, so hidden workrooms take no room from visible ones.
    .where(and(eq(conversations.kind, "task"), isBrief, messageContainsAny(forms), visibleTo(reader.id)))
    .orderBy(desc(messages.createdAt))
    .limit(200);
}

/** The references `content` makes as the page renders it (not in code, links or quotes of DMs), each once, in order. */
export function namesIn(content: string): { readonly text: string; readonly ref: PierRef }[] {
  const seen = new Set<string>();
  const found: { text: string; ref: PierRef }[] = [];
  for (const { text } of markdownRefs(content)) {
    if (seen.has(text)) continue;
    const ref = parseRef(text);
    if (ref === undefined) continue;
    seen.add(text);
    found.push({ text, ref });
  }
  return found.slice(0, MAX_NAMES_PER_TEXT);
}

/** What a name in a text turned out to be, among what the reader may see. */
export type Named =
  | { readonly kind: "task"; readonly task: TaskDto }
  | { readonly kind: "doc"; readonly ref: string; readonly title: string }
  | { readonly kind: "message"; readonly row: MessageRow };

/**
 * Each name in `texts` that is something the reader may see, by text. What is hidden is as absent as what does not
 * exist. A message is looked up as `GET /api/refs` resolves it.
 */
export async function resolveNames(
  db: DbPool,
  reader: Actor,
  texts: readonly (readonly { readonly text: string; readonly ref: PierRef }[])[],
): Promise<Map<string, Named>> {
  const taskNumbers = new Set<number>();
  const docNumbers = new Set<number>();
  const messageTexts = new Set<string>();
  for (const names of texts) {
    let messageCount = 0;
    for (const { text, ref } of names) {
      if ((ref.kind === "task" || ref.kind === "doc") && ref.seq === undefined) (ref.kind === "task" ? taskNumbers : docNumbers).add(ref.number);
      else if (messageCount < MAX_MESSAGE_NAMES_PER_TEXT) {
        messageCount += 1;
        messageTexts.add(text);
      }
    }
  }
  const named = new Map<string, Named>();
  if (taskNumbers.size > 0) {
    for (const task of await findTasks(db, reader.id, inArray(tasks.taskNumber, [...taskNumbers]), taskNumbers.size)) {
      named.set(task.ref, { kind: "task", task });
    }
  }
  if (docNumbers.size > 0) {
      for (const doc of await findDocs(db, reader.id, inArray(docs.docNumber, [...docNumbers]), docNumbers.size)) {
      named.set(doc.ref, { kind: "doc", ref: doc.ref, title: doc.title });
    }
  }
  for (const text of messageTexts) {
    let found;
    try {
      found = await resolve(db, reader, text);
    } catch {
      continue; // Not there, or not the reader's to see: the same to them.
    }
    if (found.message === undefined || found.seq === undefined) continue;
    const [row] = await selectMessageRows(db, reader, eq(messages.id, found.message.id));
    if (row !== undefined) named.set(text, { kind: "message", row });
  }
  return named;
}

/** A Task's pull requests: those merged (when it was done, or seen merged since), and those Pier watches now. */
export function prsOf(task: TaskDto, releases?: LiveReleases): LinkPrDto[] {
  const merged = annotateMergedPrs(task.merged_prs ?? [], releases).map((pr): LinkPrDto => ({
    pr: `${pr.repo}#${pr.number}`,
    url: pr.url,
    state: "merged",
    ...(pr.deployed === undefined ? {} : { deployed: pr.deployed }),
  }));
  const seen = new Set(merged.map((pr) => pr.pr.toLowerCase()));
  const open = (task.watched_prs ?? []).flatMap(({ pr }): LinkPrDto[] => {
    if (seen.has(pr.toLowerCase())) return [];
    const match = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(pr);
    return [{ pr, url: match === null ? null : `https://github.com/${match[1]}/pull/${match[2]}`, state: "open" }];
  });
  return [...merged, ...open];
}

const reportKind = (status: unknown): LinkReportDto["kind"] =>
  status === "done" || status === "canceled" ? "result" : status === "waiting" ? "waiting" : "created";

/**
 * Where each Task's reports were posted, as found: the `projection` messages naming it (`task_ref`) in the
 * conversations its origin could have reported to, among those the reader may see. Looked for only there, so through
 * the conversation index: under a channel's message, the thread under it if there is one; a direct conversation's
 * message, the conversation itself; any other (a reply, a workroom's or a Doc's message), its own conversation. A
 * report that was never posted (its conversation was archived) is not found, and none is claimed.
 */
export async function reportsOf(
  db: DbPool,
  reader: Actor,
  origins: ReadonlyMap<string, MessageRow>,
): Promise<Map<string, LinkReportDto[]>> {
  if (origins.size === 0) return new Map();
  const channelRoots = [...origins.values()].filter((row) => row.conversationKind === "channel" || row.conversationKind === "private");
  const threads =
    channelRoots.length === 0
      ? []
      : await db
          .select({ id: conversations.id, rootId: conversations.parentMessageId })
          .from(conversations)
          .where(and(eq(conversations.kind, "thread"), inArray(conversations.parentMessageId, channelRoots.map((row) => row.id))));
  const threadOf = new Map(threads.map((thread) => [thread.rootId, thread.id]));
  const placeOf = new Map<string, string>();
  for (const [ref, origin] of origins) {
    const place = origin.conversationKind === "channel" || origin.conversationKind === "private" ? threadOf.get(origin.id) : origin.conversationId;
    if (place !== undefined) placeOf.set(ref, place);
  }
  if (placeOf.size === 0) return new Map();
  const rows = await db
    .select({
      taskRef: sql<string>`${messages.metadata}->>'task_ref'`,
      status: sql<string | null>`${messages.metadata}->>'task_status'`,
      conversationId: messages.conversationId,
      seq: messages.convSeq,
      target: targetFor(reader.id),
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        inArray(messages.conversationId, [...new Set(placeOf.values())]),
        eq(messages.kind, "projection"),
        or(...[...placeOf.keys()].map((ref) => sql`${messages.metadata}->>'task_ref' = ${ref}`)),
        visibleTo(reader.id),
      ),
    )
    .orderBy(desc(messages.convSeq));
  const reports = new Map<string, LinkReportDto[]>();
  for (const row of rows) {
    if (placeOf.get(row.taskRef) !== row.conversationId) continue;
    const kind = reportKind(row.status);
    const list = reports.get(row.taskRef) ?? [];
    if (list.some((report) => report.kind === kind)) continue; // The newest of each kind, rows come newest first.
    list.push({ kind, ref: messageRef(row.target, row.seq, reader.handle.toLowerCase()), at: row.createdAt.toISOString() });
    reports.set(row.taskRef, list);
  }
  const order: readonly LinkReportDto["kind"][] = ["created", "waiting", "result"];
  for (const list of reports.values()) list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return reports;
}

/** The visible `projection` messages in a thread, newest first per Task: who reported there. */
export async function reportedIn(db: DbPool, reader: Actor, threadId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ taskRef: sql<string>`${messages.metadata}->>'task_ref'`, seq: messages.convSeq, target: targetFor(reader.id) })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(messages.conversationId, threadId), eq(messages.kind, "projection"), visibleTo(reader.id)))
    .orderBy(desc(messages.convSeq));
  const found = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.taskRef === "string" && !found.has(row.taskRef)) found.set(row.taskRef, messageRef(row.target, row.seq, reader.handle.toLowerCase()));
  }
  return found;
}
