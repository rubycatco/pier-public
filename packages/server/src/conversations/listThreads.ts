import { and, desc, eq, sql } from "drizzle-orm";

import { summarizeThreadTopic, type ThreadsResponse } from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, tasks } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { REPORT_SOURCE_CHARS, taskReportOf, type ReportRow } from "../tasks/taskReports.ts";
import { findConversation, isThreadParent, parseTarget } from "./access.ts";

/** `GET /api/conversations/:target/threads` lists at most this many, under the newest messages. */
const MAX_THREADS_LISTED = 500;
/** How many of a thread's newest repliers `/threads` names, newest first. */
const MAX_REPLIERS_LISTED = 3;
/** `?previews=` names at most this many threads, by the `conv_seq` of the message each is under. */
export const MAX_PREVIEWED_THREADS = 50;
/** How many of a thread's last `chat` replies a preview holds. */
const PREVIEW_REPLIES = 3;
/** What a preview line keeps of a reply, on one line: about a line's width on a wide screen, in Chinese too. */
const PREVIEW_CHARS = 120;
/** What is read of a reply from the database to make that line: enough for the Markdown around 120 characters of text. */
const PREVIEW_SOURCE_CHARS = 1_000;

/** The threads under the messages of a channel or a direct conversation, with total entries, real `chat` reply counts, the last reply's time and the newest repliers for each. */
export async function listThreads(
  db: DbPool,
  actor: Actor,
  targetText: string,
  previews?: string | undefined,
): Promise<ThreadsResponse> {
  const previewSeqs = previews === undefined ? undefined : parsePreviewSeqs(previews);
  const conversation = await findConversation(db, actor.id, parseTarget(targetText), { observe: isOwnerWebSession(actor) });
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);
  if (!isThreadParent(conversation.kind)) return { threads: [] };
  if (previewSeqs !== undefined) return { threads: await listPreviews(db, conversation, previewSeqs) };

  const page = db.$with("thread_page").as(
    db.select({ id: conversations.id, seq: messages.convSeq, replies: conversations.lastSeq })
      .from(conversations)
      .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, conversation.id)))
      .orderBy(desc(messages.convSeq))
      .limit(MAX_THREADS_LISTED),
  );
  // Restrict the aggregates to this page even when most chat messages belong to other channels. One row per replier
  // first, so the newest repliers can be taken from it; the thread's totals are sums over those rows.
  const bySender = db
    .select({
      conversationId: messages.conversationId,
      handle: actors.handle,
      count: sql<number>`count(*)::int`.as("sender_count"),
      lastAt: sql<Date>`max(${messages.createdAt})`.as("sender_last_at"),
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(and(eq(messages.kind, "chat"), sql`${messages.conversationId} = ANY(ARRAY(SELECT ${page.id} FROM ${page}))`))
    .groupBy(messages.conversationId, actors.handle)
    .as("by_sender");
  const counts = db
    .select({
      conversationId: bySender.conversationId,
      count: sql<number>`sum(${bySender.count})::int`.as("chat_count"),
      lastAt: sql<string>`to_char(max(${bySender.lastAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as("last_reply_at"),
      repliers: sql<string[]>`(array_agg(${bySender.handle} ORDER BY ${bySender.lastAt} DESC, ${bySender.handle}))[1:${sql.raw(String(MAX_REPLIERS_LISTED))}]`.as("repliers"),
    })
    .from(bySender)
    .groupBy(bySender.conversationId)
    .as("reply_counts");
  const rows = await db
    .with(page)
    .select({
      id: page.id,
      seq: page.seq,
      replies: page.replies,
      chatReplies: sql<number>`coalesce(${counts.count}, 0)`,
      lastReplyAt: counts.lastAt,
      repliers: counts.repliers,
    })
    .from(page)
    .leftJoin(counts, eq(counts.conversationId, page.id))
    .orderBy(desc(page.seq));
  return {
    threads: rows.map(({ id, seq, replies, chatReplies, lastReplyAt, repliers }) => ({
      seq,
      // Archived channels release their `#name`: address their historical threads by immutable thread id. The target
      // of a direct conversation the owner looks on at is its id already, so its threads are `<id>:<seq>`.
      target: conversation.archivedAt === null ? `${conversation.target}:${seq}` : id,
      replies,
      chat_replies: chatReplies,
      last_reply_at: lastReplyAt ?? null,
      repliers: repliers ?? [],
    })),
  };
}

/** `?previews=12,15,40`: distinct message numbers, at least one and at most `MAX_PREVIEWED_THREADS`. */
function parsePreviewSeqs(text: string): readonly number[] {
  const parts = text.split(",").map((part) => part.trim());
  const seqs = [...new Set(parts.map(Number))];
  if (parts.some((part) => !/^[1-9][0-9]{0,15}$/.test(part)) || seqs.length > MAX_PREVIEWED_THREADS) {
    throw new InvalidRequestError(`previews takes 1 to ${MAX_PREVIEWED_THREADS} message numbers, separated by commas.`);
  }
  return seqs;
}

interface PreviewRow {
  readonly id: string;
  readonly seq: number | string;
  readonly replies: number | string;
  readonly chat_replies: number | string;
  readonly latest: readonly { readonly sender_handle: string; readonly content: string }[] | string | null;
  readonly report: ReportRow | string | null;
}

/**
 * The threads under the given messages of `conversation`, each with its last `PREVIEW_REPLIES` `chat` replies as
 * one-line text, the oldest first (T-655), and the Task that ended after them, if any (T-1051). A Task at work again
 * since is left out. Reads no read state and moves no cursor. Only a slice of each text is read from the database.
 */
async function listPreviews(
  db: DbPool,
  conversation: { readonly id: string; readonly target: string; readonly archivedAt: Date | null },
  seqs: readonly number[],
): Promise<ThreadsResponse["threads"]> {
  const result = (await db.execute(sql`
    SELECT t.id, pm.conv_seq AS seq, t.last_seq AS replies,
      (SELECT count(*)::int FROM ${messages} c WHERE c.conversation_id = t.id AND c.kind = 'chat') AS chat_replies,
      (SELECT coalesce(json_agg(json_build_object('sender_handle', l.handle, 'content', l.content) ORDER BY l.conv_seq), '[]'::json)
         FROM (SELECT a.handle, left(m.content, ${PREVIEW_SOURCE_CHARS}) AS content, m.conv_seq
                 FROM ${messages} m JOIN ${actors} a ON a.id = m.sender_id
                WHERE m.conversation_id = t.id AND m.kind = 'chat'
                ORDER BY m.conv_seq DESC LIMIT ${PREVIEW_REPLIES}) l) AS latest,
      (SELECT json_build_object('seq', p.conv_seq, 'task_ref', p.metadata->>'task_ref', 'task_status', p.metadata->>'task_status',
                'content', left(p.content, ${REPORT_SOURCE_CHARS}))
         FROM ${messages} p
         JOIN ${tasks} r ON r.task_number = substring(p.metadata->>'task_ref' from 3)::bigint AND r.status::text = p.metadata->>'task_status'
        WHERE p.conversation_id = t.id AND p.kind = 'projection' AND p.metadata->>'task_status' IN ('done', 'canceled')
          AND p.conv_seq > coalesce((SELECT max(c.conv_seq) FROM ${messages} c WHERE c.conversation_id = t.id AND c.kind = 'chat'), 0)
        ORDER BY p.conv_seq DESC LIMIT 1) AS report
      FROM ${conversations} t
      JOIN ${messages} pm ON pm.id = t.parent_message_id
     WHERE t.kind = 'thread' AND t.parent_conversation_id = ${conversation.id}
       AND pm.conv_seq = ANY(${`{${seqs.join(",")}}`}::bigint[])
     ORDER BY pm.conv_seq DESC
  `)) as { readonly rows: readonly PreviewRow[] };
  return result.rows.map((row) => {
    const seq = Number(row.seq);
    const latest = typeof row.latest === "string" ? (JSON.parse(row.latest) as Exclude<PreviewRow["latest"], string>) : row.latest;
    const reported = typeof row.report === "string" ? (JSON.parse(row.report) as Exclude<PreviewRow["report"], string>) : row.report;
    const report = reported === null ? undefined : taskReportOf(reported);
    return {
      seq,
      target: conversation.archivedAt === null ? `${conversation.target}:${seq}` : row.id,
      replies: Number(row.replies),
      chat_replies: Number(row.chat_replies),
      latest_replies: (latest ?? []).map((reply) => ({
        sender_handle: reply.sender_handle,
        text: summarizeThreadTopic(reply.content, PREVIEW_CHARS) ?? "",
      })),
      ...(report === undefined ? {} : { latest_report: report }),
    };
  });
}
