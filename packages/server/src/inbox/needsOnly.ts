/**
 * `GET /api/inbox?needs_me=true`: only what waits on a person, for whoever shows no more of the inbox than how much that
 * is: a hidden tab's title, badge and chime, and a push's badge (T-2118). The full list (getInbox.ts) reads every
 * conversation with something new; this starts from the few rows of what the person owes a response
 * (obligations/owedBy.ts) and decides by the same rules (needsMe.ts), so that both count the same.
 */

import { and, desc, eq, isNull, sql } from "drizzle-orm";

import {
  INBOX_NEEDING_OVERFLOW_LIMIT,
  INBOX_REQUESTS_LIMIT,
  INBOX_UNREAD_LIMIT,
  type InboxAsk,
  type InboxEntry,
  type InboxNeeds,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, docs, readStates, tasks } from "../db/schema.ts";
import { asksSql, openAsksSql } from "../tasks/asks.ts";
import { needsMeOf } from "./getInbox.ts";
import {
  convLastReadSql,
  docRead,
  inboxConversationSql,
  isInboxMessageUnreadSql,
  laterInEffectSql,
  mayNeedMeSql,
  needingMessageSql,
  taskAsksSql,
  taskNeedsSql,
  type NeedingMessageRow,
} from "./needsMe.ts";
import { waitingRequests } from "./requests.ts";
import { laterUntilSql, newsOf, UNREAD_DISPLAY_CAP } from "./unreadRows.ts";

/** The most conversations listed: as many as the full list holds of those with something new. */
const MAX_LISTED = INBOX_UNREAD_LIMIT + INBOX_NEEDING_OVERFLOW_LIMIT;
/** The most conversations counted, those that wait now first: more than anyone leaves unread. */
const MAX_COUNTED = 1_000;
/** The most Tasks whose questions are listed. */
const MAX_ASKING_TASKS = 200;

/** What waits on the person, by the statement that finds it: the conversations, and what needs them in each. */
async function whereNeeded(db: DbPool, person: Actor) {
  const news = newsOf(db, person.id, isInboxMessageUnreadSql(person)).as("news");
  return db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      target: targetFor(person.id),
      lastChatAt: conversations.lastChatAt,
      listed: sql<boolean>`${inboxConversationSql(person.id)}`,
      following: sql<boolean>`coalesce(${readStates.following}, false)`,
      unread: news.unread,
      mentioned: news.mentioned,
      needingMessage: sql<NeedingMessageRow | null>`CASE WHEN ${conversations.lastChatSeq} > ${convLastReadSql} THEN ${needingMessageSql(person)} END`,
      asks: sql<boolean>`(${conversations.kind} = 'task' AND ${taskAsksSql(person.id)})`,
      taskNeeds: sql<number>`CASE WHEN ${conversations.kind} = 'task' THEN ${taskNeedsSql(person.id)} ELSE 0 END`,
      laterUntil: laterUntilSql,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, and(eq(readStates.actorId, person.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)))
    .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
    .leftJoin(docRead, and(eq(conversations.kind, "doc"), eq(docRead.actorId, person.id), eq(docRead.targetKind, "doc"), eq(docRead.targetId, docs.id)))
    .crossJoinLateral(news)
    .where(and(mayNeedMeSql(person), isNull(conversations.archivedAt), visibleTo(person.id)))
    .orderBy(laterInEffectSql, desc(conversations.lastChatAt))
    .limit(MAX_COUNTED);
}

/** Each thing a Task asks the person, by Task and then the oldest first, as `GET /api/tasks?waiting_for=me` has them in `asks`. */
async function asksOf(db: DbPool, personId: string): Promise<InboxAsk[]> {
  const rows = await db
    .select({ id: tasks.id, workroomId: tasks.workroomConversationId, asks: openAsksSql(tasks) })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(tasks.status, "waiting"), asksSql(tasks, { whom: personId }), visibleTo(personId)))
    .orderBy(desc(tasks.taskNumber))
    .limit(MAX_ASKING_TASKS);
  return rows.flatMap((row) =>
    (row.asks ?? []).filter((ask) => ask.askedId === personId).map((ask) => ({
      task_id: row.id,
      workroom_conversation_id: row.workroomId,
      waiting_event_id: ask.eventId,
      waiting_since: ask.since?.toISOString() ?? null,
      ...(ask.laterUntil === null ? {} : { later_until: ask.laterUntil.toISOString() }),
    })),
  );
}

/** What waits on the person and how much that is, as `inboxAttention` counts the full list. */
export async function getNeedsOnly(db: DbPool, person: Actor): Promise<InboxNeeds> {
  const [rows, requests, asks] = await Promise.all([whereNeeded(db, person), waitingRequests(db, person), asksOf(db, person.id)]);
  // What they put off waits under "Later" and is not counted (inbox/later.ts).
  const now = rows.filter((row) => row.laterUntil === null);
  const inTasks = now.filter((row) => row.kind === "task" && (row.asks || row.needingMessage !== null)).reduce((sum, row) => sum + row.taskNeeds, 0);
  const inDocs = now.filter((row) => row.kind === "doc" && row.following && row.needingMessage !== null).length;
  const elsewhere = now.filter((row) => row.kind !== "task" && row.kind !== "doc" && row.listed && row.needingMessage !== null).length;
  const waiting = requests.filter((request) => request.later_until === undefined).length;

  const entries: InboxEntry[] = rows
    .filter((row) => row.listed && row.needingMessage !== null)
    .slice(0, MAX_LISTED)
    .map((row) => ({
      conversation: { id: row.id, kind: row.kind, name: row.name, target: row.target },
      unread: Math.min(row.unread, UNREAD_DISPLAY_CAP),
      unread_capped: row.unread > UNREAD_DISPLAY_CAP,
      mentioned: row.mentioned,
      ...needsMeOf(row.needingMessage),
      ...(row.laterUntil === null ? {} : { later_until: row.laterUntil.toISOString() }),
      last_chat_at: row.lastChatAt?.toISOString() ?? null,
    }));
  return {
    entries,
    requests,
    asks,
    attention: {
      count: Math.min(inTasks, UNREAD_DISPLAY_CAP) + Math.min(inDocs, UNREAD_DISPLAY_CAP) + waiting + elsewhere,
      capped:
        inTasks > UNREAD_DISPLAY_CAP ||
        inDocs > UNREAD_DISPLAY_CAP ||
        // Requests are listed waiting first: one put off among them means none that waits was cut.
        (requests.length >= INBOX_REQUESTS_LIMIT && waiting === requests.length) ||
        now.length >= MAX_COUNTED,
    },
  };
}
