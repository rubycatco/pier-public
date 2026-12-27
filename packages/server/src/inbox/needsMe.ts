import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import { MAX_INBOX_TASK_REPORTS, type ObligationKind } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, docComments, docs, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { isDocVersionOrStatusEventSql } from "../docs/comments.ts";
import { commentForSql, DOC_REVIEW_DIRECT_FOR_KEY } from "../docs/commentsFor.ts";
import { BY_SERVER, notWrittenBy } from "../messages/byServer.ts";
import { asksSql } from "../tasks/asks.ts";
import { REPORT_SOURCE_CHARS, type ReportRow } from "../tasks/taskReports.ts";

/**
 * What counts as unread in the inbox, and which of it needs the reader (docs/DESIGN.md §4.7). One place, because the
 * inbox (`getInbox.ts`) and Web Push (`push/`) must not each decide for themselves.
 *
 * The fragments here expect `conversations`, `root` (`isRootOfConversation`), the reader's `readStates` row for the
 * conversation (`target_kind = 'conv'`, left-joined), `docs` and `docRead` (`target_kind = 'doc'`, left-joined) in scope.
 */
export const docRead = alias(readStates, "doc_read");
// Aliases a raw `sql` subquery names in its FROM itself: `${alias}` there renders only the alias's name.
const closedTask = alias(tasks, "closed_task");
const closedTaskFrom = sql`${tasks} AS ${sql.identifier("closed_task")}`;
const needingSender = alias(actors, "needing_sender");
const needingSenderFrom = sql`${actors} AS ${sql.identifier("needing_sender")}`;
/**
 * The actor's read states of conversations, read whole and once, under the name `readStates` has in a query. For a query
 * over all the actor's conversations: with the table itself Postgres expects few of them to be visible, and looks each
 * one's row up on its own. `OFFSET 0` keeps the two apart.
 */
export const ownReadStatesSql = (actorId: string): SQL =>
  sql`(SELECT * FROM ${readStates} WHERE ${readStates.actorId} = ${actorId} AND ${readStates.targetKind} = 'conv' OFFSET 0) AS ${readStates}`;
export const convLastReadSql = sql`coalesce(${readStates.lastReadSeq}, 0)`;
export const docPageSeenSeqSql = sql`GREATEST(coalesce(${readStates.lastReadSeq}, 0), coalesce(${docRead.lastReadSeq}, 0))`;
/** How far an agent has read a Doc's conversation, or been shown the Doc's versions (docs/versionsShown.ts). */
const versionsShownSeqSql = sql`GREATEST(coalesce(${readStates.lastReadSeq}, 0), coalesce(${docRead.lastDeliveredSeq}, 0))`;

/**
 * True for a message in `conversations` that is news to the actor as far as following goes: in a thread the actor
 * does not follow, only one that mentions it, such as a person's `@all` (messages/mentionAll.ts); anywhere else,
 * any. With `messages`, `conversations` and the actor's `readStates` row (left-joined) in scope.
 */
export const isNewsWhereFollowedSql = (actorId: string): SQL =>
  sql`(${conversations.kind} <> 'thread' OR coalesce(${readStates.following}, false) OR ${actorId} = ANY(${messages.mentions}))`;

const reportedTask = alias(tasks, "reported_task");
const reportedTaskFrom = sql`${tasks} AS ${sql.identifier("reported_task")}`;
const askingTask = alias(tasks, "asking_task");
const askingTaskFrom = sql`${tasks} AS ${sql.identifier("asking_task")}`;

/**
 * True for a message that is news to the actor as far as Task reports go (T-1051). To a person, a report in the thread
 * a Task came from (tasks/projection.ts) is news when the Task was done or canceled, or while it waits for what the
 * report asks; that it was made, or asked something since answered or asked anew, is not. Worked out on reading, so
 * `counts_unread` stays as stored and an agent's unread is as it was. In a direct conversation, a Task's or a Doc's,
 * every report counts. With `messages` and `conversations` in scope.
 */
export function isNewsOfTaskSql(actor: Pick<Actor, "kind">): SQL {
  if (actor.kind !== "human") return sql`true`;
  return sql`(${conversations.kind} <> 'thread' OR ${messages.kind} <> 'projection' OR CASE ${messages.metadata}->>'task_status'
    WHEN 'todo' THEN false
    WHEN 'backlog' THEN false
    WHEN 'waiting' THEN EXISTS (
      SELECT 1 FROM ${reportedTaskFrom}
       WHERE ${reportedTask.taskNumber} = substring(${messages.metadata}->>'task_ref' from 3)::bigint
         AND ${asksSql(reportedTask, { event: sql`(${messages.metadata}->>'waiting_event_id')::uuid` })}
    )
    ELSE true END)`;
}

/**
 * Unread predicate shared across `getInbox`, `getActivityPage`, `hasUnreadOfKind`, and `markAllRead('doc')`
 * when `conversations`, `readStates` (`target_kind = 'conv'`), `docs`, and `docRead` (`target_kind = 'doc'`) are in scope:
 * - For people on `doc` conversations, actual `DocPage` version/status events (`isDocVersionOrStatusEventSql`) and
 *   published reviews (`metadata ? 'doc_review'`) clear once seen on `DocPage` (`docRead`) or in Discussion
 *   (`readStates`), while plain Discussion chat and Discussion-only events (such as Run failure or runtime limit
 *   notices) clear only via the conversation cursor (`readStates`). For agents, version/status events also clear once
 *   shown as their guide or by `pier doc show` (`docRead.last_delivered_seq`, docs/versionsShown.ts); everything else,
 *   reviews too, only via `readStates` (`'conv'`), so fetching comments never hides unread Doc messages from `pier inbox`.
 * - Pure readers who pinned a Doc without following it (`NOT following AND pinned_at IS NOT NULL`) see only updates
 *   created after `pinned_at`; existing followers keep all unreads after their cursor.
 * - In a thread the actor does not follow, only what mentions it (`isNewsWhereFollowedSql`).
 * - In a thread, for a person, only the Task reports that still tell something (`isNewsOfTaskSql`).
 *
 * `pastCursorSql` is never true of a message up to the conversation's cursor. Saying so on its own changes nothing but
 * the cost: the index on (`conversation_id`, `conv_seq`) is then read from the cursor on, not from the first message.
 */
export function isInboxMessageUnreadSql(actor: Pick<Actor, "id" | "kind">): SQL {
  return sql`${messages.conversationId} = ${conversations.id}
    AND ${messages.convSeq} > ${convLastReadSql}
    AND ${pastCursorSql(actor)}
    AND (${conversations.kind} <> 'doc' OR coalesce(${readStates.following}, false) OR (${readStates.pinnedAt} IS NOT NULL AND ${messages.createdAt} > ${readStates.pinnedAt}))
    AND ${isNewsWhereFollowedSql(actor.id)}
    AND ${messages.countsUnread}
    AND ${notWrittenBy(actor.id)}
    AND ${isNewsOfTaskSql(actor)}`;
}

/**
 * True for a message past the actor's cursor for it: for a Doc's versions and status, and a person's Doc reviews, the
 * Doc page's or Discussion's, whichever is further; for anything else, the conversation's (`isInboxMessageUnreadSql`).
 * Same scope. A person's open row for a message no longer past it is done with (obligations/readByPeople.ts).
 */
export function pastCursorSql(actor: Pick<Actor, "kind">): SQL {
  const docPage =
    actor.kind === "human"
      ? { match: sql`(${isDocVersionOrStatusEventSql(docs.id)} OR ${messages.metadata} ? 'doc_review')`, seen: docPageSeenSeqSql }
      : { match: isDocVersionOrStatusEventSql(docs.id), seen: versionsShownSeqSql };
  return sql`(CASE
      WHEN ${conversations.kind} = 'doc' AND ${docPage.match}
        THEN ${messages.convSeq} > ${docPage.seen}
      ELSE ${messages.convSeq} > ${convLastReadSql}
    END)`;
}

/** What stays unread until the person opens Discussion, even after they see all the text and comments. */
export function discussionUnreadSql(unread: SQL): SQL {
  return sql`${unread} AND NOT (${messages.metadata} ? 'doc_review') AND NOT ${isDocVersionOrStatusEventSql(docs.id)}`;
}

/**
 * The oldest unread Task reports of a thread as a JSON array of `ReportRow`s, the oldest first, when nothing else is
 * unread there for the person (`InboxEntry.task_reports`); otherwise null. Taken with the unread count in one
 * statement, so a reply that comes later has a higher `conv_seq` than any of them. Same scope as `isInboxMessageUnreadSql`.
 */
export function unreadTaskReportsSql(actor: Pick<Actor, "id" | "kind">): SQL<readonly ReportRow[] | null> {
  if (actor.kind !== "human") return sql<null>`NULL`;
  const isReport = sql`(${messages.kind} = 'projection' AND ${messages.metadata}->>'task_status' IN ('done', 'canceled', 'waiting')
    AND NOT ${actor.id} = ANY(${messages.mentions}))`;
  return sql<readonly ReportRow[] | null>`(CASE WHEN ${conversations.kind} = 'thread' THEN (
    SELECT CASE WHEN bool_and(report.is_report) THEN json_agg(report.line ORDER BY report.seq) FILTER (WHERE report.place <= ${MAX_INBOX_TASK_REPORTS}) END FROM (
      SELECT ${messages.convSeq} AS seq, ${isReport} IS TRUE AS is_report, row_number() OVER (ORDER BY ${messages.convSeq}) AS place, json_build_object(
          'seq', ${messages.convSeq},
          'task_ref', ${messages.metadata}->>'task_ref',
          'task_status', ${messages.metadata}->>'task_status',
          'content', left(${messages.content}, ${REPORT_SOURCE_CHARS})
        ) AS line
        FROM ${messages} WHERE ${isInboxMessageUnreadSql(actor)}
    ) AS report) END)`;
}

/** The conversations the actor's inbox lists what is new in: open, seen by it, and joined, followed or pinned. */
export function inboxConversationSql(actorId: string): SQL {
  const isMember = sql`EXISTS (
    SELECT 1 FROM ${conversationMembers}
     WHERE ${conversationMembers.conversationId} = ${conversations.id} AND ${conversationMembers.actorId} = ${actorId}
  )`;
  return and(
    isNull(conversations.archivedAt),
    or(sql`${conversations.kind} <> 'thread'`, isNull(root.archivedAt)),
    or(
      isMember,
      and(inArray(conversations.kind, ["thread", "task"]), eq(readStates.following, true)),
      // A thread it has a cursor in without following: only a mention of it there is news (isNewsWhereFollowedSql).
      and(eq(conversations.kind, "thread"), isNotNull(readStates.actorId)),
      and(
        eq(conversations.kind, "doc"),
        or(eq(readStates.following, true), and(isNotNull(readStates.pinnedAt), ne(docs.status, "archived"))),
      ),
    ),
    visibleTo(actorId),
  )!;
}

/** True when `conversations` is the workroom of a Task that is done or canceled. */
const isClosedTaskWorkroomSql = sql`EXISTS (
  SELECT 1 FROM ${closedTaskFrom}
   WHERE ${closedTask.workroomConversationId} = ${conversations.id} AND ${closedTask.status} IN ('done', 'canceled')
)`;

/**
 * True for an unread message that needs the actor, which the inbox shows under "Waiting on you" and Web Push sends: one
 * a person owes a look, by the row stored with the message (obligations/owedBy.ts says which messages those are,
 * T-1254); for an agent, one said to it or naming it (`saidToAgentSql`). What changes afterwards is looked at here, as
 * it is read: that the message is unread; in a Doc's conversation, that the actor follows it; in a Task's workroom,
 * that it follows it and the Task is open, since once it is done or canceled the work is over and a mention there stays
 * only unread (T-585), until it is reopened.
 *
 * What asks the actor a question needs it too, read or not, and is counted as itself, never as a message here, so that
 * the badge counts it once and an answer clears it (T-1186): a Task's (`taskAsksSql`), a request's (`requestAsksSql`).
 * Use it in a conversation `inboxConversationSql` admits, with `messages` in scope as for `isInboxMessageUnreadSql`.
 */
export function needsMeMessageSql(actor: Pick<Actor, "id" | "kind">): SQL {
  return sql`(${isInboxMessageUnreadSql(actor)}
    AND ${
      actor.kind === "human"
        ? sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id} AND ${owes(actor.id, "turn")})`
        : saidToAgentSql(actor.id)
    }
    AND CASE ${conversations.kind}
      WHEN 'doc' THEN coalesce(${readStates.following}, false)
      WHEN 'task' THEN coalesce(${readStates.following}, false) AND NOT ${isClosedTaskWorkroomSql}
      ELSE true
    END)`;
}

/**
 * True for a message said to the agent, or naming it: what `needs_me` marks in an agent's inbox. Not its rows, by which
 * it is woken: they tell of more, such as what a person says in a channel it watches, and are settled once a turn was
 * given the message, read or not. Same scope as `needsMeMessageSql`.
 */
function saidToAgentSql(agentId: string): SQL {
  const mentioned = sql`${agentId} = ANY(${messages.mentions})`;
  return sql`(CASE
      WHEN ${conversations.kind} = 'dm' THEN ${messages.kind} = 'chat' OR (${messages.kind} = 'event' AND ${mentioned})
      WHEN ${conversations.kind} = 'thread' AND ${root.kind} = 'dm' THEN ${mentioned} OR (${messages.kind} = 'chat' AND coalesce(${readStates.following}, false))
      WHEN ${conversations.kind} = 'doc' AND ${messages.metadata} ? 'doc_review' THEN ${messages.metadata} @> ${JSON.stringify({ [DOC_REVIEW_DIRECT_FOR_KEY]: [agentId] })}::jsonb
      ELSE ${mentioned}
    END)`;
}

/** True for a row in scope as `obligations` by which the actor still owes a turn, or an answer. */
const owes = (actorId: string, kind: ObligationKind): SQL =>
  sql`${obligations.debtorId} = ${actorId} AND ${obligations.kind} = ${kind} AND ${obligations.settledAt} IS NULL`;

/**
 * True while the Task whose workroom is `conversationId` waits on the actor's answer or approval, as the Task itself
 * says. For whoever cannot count on the rows yet: a message stored before this server made people's rows agree with the
 * Tasks (obligations/peopleAtStart.ts) must not wait for that (push/queue.ts).
 */
export const taskWaitsOnSql = (actorId: string, conversationId: string | AnyPgColumn = conversations.id, also: SQL = sql`true`): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${askingTaskFrom} WHERE ${askingTask.workroomConversationId} = ${conversationId} AND ${asksSql(askingTask, { whom: actorId })} AND ${also}
)`;

/**
 * The same, by what is on record: the actor still owes the Task an answer. A Task that names no event that asked, as one
 * that has waited since before those were kept, can have no such row, and is asked itself.
 */
export const taskAsksSql = (actorId: string, conversationId: string | AnyPgColumn = conversations.id): SQL<boolean> => sql<boolean>`(EXISTS (
  SELECT 1 FROM ${obligations} WHERE ${obligations.conversationId} = ${conversationId} AND ${owes(actorId, "answer")} AND ${obligations.taskId} IS NOT NULL
) OR ${taskWaitsOnSql(actorId, conversationId, isNull(askingTask.waitingEventId))})`;

/**
 * How many things need the actor in a Task that does, whose workroom is in scope as `conversations`: each question or
 * request it asks them on its own (tasks/asks.ts), one card of several questions being one. What was said there adds
 * nothing to these, and is one thing when it is all there is.
 */
export const taskNeedsSql = (actorId: string): SQL<number> => sql<number>`greatest(1, (
  SELECT count(*)::int FROM ${obligations} WHERE ${obligations.conversationId} = ${conversations.id} AND ${owes(actorId, "answer")} AND ${obligations.taskId} IS NOT NULL
))`;

/**
 * True for a conversation where something may need the person: one with an open row of theirs, or the workroom of a Task
 * that waits and names no event that asked (`taskAsksSql`). Wherever `needsMeMessageSql` finds a message or `taskAsksSql`
 * is true, so is this, and it is read from their few open rows, so what counts those starts here instead of going
 * through every Task and Doc. An agent's `needsMeMessageSql` does not go by rows: true everywhere.
 */
export function mayNeedMeSql(actor: Pick<Actor, "id" | "kind">): SQL {
  if (actor.kind !== "human") return sql`true`;
  return sql`${conversations.id} IN (
    SELECT ${messages.conversationId} FROM ${obligations} JOIN ${messages} ON ${messages.id} = ${obligations.causeId} WHERE ${owes(actor.id, "turn")}
    UNION ALL
    SELECT ${obligations.conversationId} FROM ${obligations} WHERE ${owes(actor.id, "answer")} AND ${obligations.taskId} IS NOT NULL
    UNION ALL
    SELECT ${askingTask.workroomConversationId} FROM ${askingTaskFrom} WHERE ${askingTask.status} = 'waiting' AND ${askingTask.waitingEventId} IS NULL
  )`;
}

/** True for a request in a message, in scope as `messages` (messages/ownerRequests.ts), that waits for the actor's decision. */
export const requestAsksSql = (actorId: string): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id} AND ${owes(actorId, "answer")} AND ${obligations.taskId} IS NULL
)`;

/** How many characters of the needing message `needingMessageSql` returns, before the inbox shortens it to a line. */
const NEEDING_MESSAGE_CHARS = 400;

/** The row `needingMessageSql` gives, as Postgres sends a `json_build_object`. */
export interface NeedingMessageRow {
  readonly seq: number;
  readonly sender_handle: string;
  readonly kind: string;
  readonly content: string;
  readonly at: string;
  readonly by_server: boolean;
  readonly review: string | null;
}

/**
 * The newest unread message that needs the actor in `conversations` (`needsMeMessageSql`) as one JSON object, or null:
 * the inbox marks the conversation `needs_me` by it and shows it, as Web Push tells of the same one
 * (`newestNeedingMessage`). Same scope as `needsMeMessageSql`. `which` names that message when it is known already.
 */
export function needingMessageSql(
  actor: Pick<Actor, "id" | "kind" | "webSession">,
  which: SQL = needsMeMessageSql(actor),
): SQL<NeedingMessageRow | null> {
  // The web preview drops the generated footer before shortening. A partial footer might be the author's words.
  const review = actor.webSession ? sql`${messages.metadata} ->> 'doc_review'` : sql`NULL::text`;
  return sql<NeedingMessageRow | null>`(SELECT json_build_object(
      'seq', ${messages.convSeq},
      'sender_handle', ${needingSender.handle},
      'kind', ${messages.kind},
      'review', ${review},
      'content', CASE WHEN ${review} IS NOT NULL THEN ${messages.content} ELSE left(${messages.content}, ${NEEDING_MESSAGE_CHARS}) END,
      'at', to_char(${messages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'by_server', coalesce(${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb, false)
    )
    FROM ${messages} JOIN ${needingSenderFrom} ON ${needingSender.id} = ${messages.senderId}
    WHERE ${which}
    ORDER BY ${messages.convSeq} DESC LIMIT 1)`;
}

/** The row `docForMeSql` gives. */
export interface DocForMeRow {
  readonly number: number;
  readonly author: string;
  readonly body: string;
  readonly count: number;
}

/**
 * Among a Doc's unread comments that need the actor (`needsMeMessageSql`), the first published and how many there are, one
 * for each review; null when there are none, or no review says which comment it is. Same scope as `needsMeMessageSql`.
 */
export function docForMeSql(actor: Pick<Actor, "id" | "kind">): SQL<DocForMeRow | null> {
  const number = commentForSql(actor.id);
  return sql<DocForMeRow | null>`(SELECT json_build_object(
      'number', ${docComments.commentNumber}, 'author', ${needingSender.handle}, 'body', left(${docComments.body}, ${NEEDING_MESSAGE_CHARS}), 'count', for_me.count)
    FROM (
      SELECT (array_agg(${number} ORDER BY ${messages.convSeq}))[1] AS first, count(*)::int AS count
        FROM ${messages} WHERE ${needsMeMessageSql(actor)} AND ${messages.metadata} ? 'doc_review' AND ${number} IS NOT NULL
    ) AS for_me
    JOIN ${docComments} ON ${docComments.docId} = ${docs.id} AND ${docComments.commentNumber} = for_me.first
    JOIN ${needingSenderFrom} ON ${needingSender.id} = ${docComments.authorId})`;
}

/** The newest message of the conversation that needs the actor now, if any (Web Push, at enqueueing and sending). */
export async function newestNeedingMessage(
  db: DbPool | DbTx,
  actor: Pick<Actor, "id" | "kind">,
  conversationId: string,
): Promise<{ readonly id: string; readonly convSeq: number } | undefined> {
  const [row] = await db
    .select({ id: messages.id, convSeq: messages.convSeq })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)),
    )
    .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
    .leftJoin(
      docRead,
      and(eq(conversations.kind, "doc"), eq(docRead.actorId, actor.id), eq(docRead.targetKind, "doc"), eq(docRead.targetId, docs.id)),
    )
    .where(and(eq(conversations.id, conversationId), inboxConversationSql(actor.id), needsMeMessageSql(actor)))
    .orderBy(sql`${messages.convSeq} DESC`)
    .limit(1);
  return row;
}

/**
 * True while the reader's `readStates` row (in scope) puts off what waits on them in the conversation ("Later",
 * inbox/later.ts): the item belongs under "Later", out of the counts of what waits on them, and rings no push.
 */
export const laterInEffectSql = sql<boolean>`coalesce(${readStates.laterUntil} > now(), false)`;

/** The same for a given person and conversation, without their row in scope. */
export const putOffSql = (actorId: SQL | string, conversationId: SQL | AnyPgColumn | string): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${readStates}
   WHERE ${readStates.actorId} = ${actorId} AND ${readStates.targetKind} = 'conv'
     AND ${readStates.targetId} = ${conversationId} AND ${readStates.laterUntil} > now()
)`;

/**
 * Something new in the conversation needs the person: what they put off there comes back now (inbox/later.ts), and
 * the new thing rings for itself. Called where a push is queued (push/queue.ts), whether or not they have a device.
 */
export async function bringBackForNews(db: DbPool | DbTx, actorId: string, conversationId: SQL | string): Promise<void> {
  await db.update(readStates).set({ laterUntil: null, laterSeq: null }).where(and(
    eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"),
    sql`${readStates.targetId} = ${conversationId}`, isNotNull(readStates.laterUntil),
  ));
}
