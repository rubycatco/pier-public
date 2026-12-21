import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  INBOX_NEEDING_OVERFLOW_LIMIT,
  INBOX_UNREAD_LIMIT,
  summarizeThreadTopic,
  UUID_PATTERN,
  type ConversationKind,
  type InboxEntry,
  type InboxGroupSummary,
  type InboxLastMessage,
  type InboxNeedsMeMessage,
  type InboxResponse,
  type InboxThreadsSummary,
  type MessageKind,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, docComments, docs, messages, readStates, tasks } from "../db/schema.ts";
import { reviewForWeb } from "../docs/review.ts";
import { isByServer, notWrittenBy } from "../messages/byServer.ts";
import { waitingRequests } from "./requests.ts";
import {
  convLastReadSql,
  discussionUnreadSql,
  docRead,
  inboxConversationSql,
  isInboxMessageUnreadSql,
  isNewsOfTaskSql,
  isNewsWhereFollowedSql,
  laterInEffectSql,
  needingMessageSql,
  needsMeMessageSql,
  unreadTaskReportsSql,
  type NeedingMessageRow,
} from "./needsMe.ts";
import { taskReportOf, type ReportRow } from "../tasks/taskReports.ts";

/** Unread counts are shown as "99+" beyond this, so counting stops one past it. */
const UNREAD_DISPLAY_CAP = 99;
const MAX_ENTRIES = INBOX_UNREAD_LIMIT;
const MAX_PINNED_OVERFLOW_ENTRIES = 1_000;
/** Past `MAX_ENTRIES`, how many more conversations that need the reader are listed, so none of them is left out (T-1186). */
const MAX_NEEDING_OVERFLOW_ENTRIES = INBOX_NEEDING_OVERFLOW_LIMIT;
const MAX_LAST_MESSAGE_CHARS = 100;

const ISO_MICROSECOND_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

const parentMessage = alias(messages, "parent_message");
const latestMessage = alias(messages, "latest_message");
const latestSender = alias(actors, "latest_sender");
const taskAssignee = alias(actors, "task_assignee");
const taskWaitingFor = alias(actors, "task_waiting_for");

export interface ActivityCursor {
  readonly at: string;
  readonly id: string;
}

/** The kinds `include_read=true` lists: all of them, or the one `kind` names (the route takes only `thread`). */
const ACTIVITY_KINDS = ["thread", "task", "doc"] as const satisfies readonly ConversationKind[];

export interface GetInboxOptions {
  readonly kind?: ConversationKind | undefined;
  readonly includeRead?: boolean | undefined;
  readonly before?: ActivityCursor | undefined;
  readonly limit?: number | undefined;
  /** Narrows the unread conversations listed, not the summaries: for an agent, to those it owes a response in (T-1262). */
  readonly only?: SQL | undefined;
}

/** Parses a `next_before` keyset cursor from `GET /api/inbox?include_read=true`, preserving microsecond precision. */
export function parseActivityCursor(text: string): ActivityCursor | undefined {
  const separator = text.lastIndexOf("_");
  if (separator <= 0) return undefined;
  const at = text.slice(0, separator);
  const id = text.slice(separator + 1);
  if (!ISO_MICROSECOND_UTC_PATTERN.test(at) || Number.isNaN(Date.parse(at)) || !UUID_PATTERN.test(id)) {
    return undefined;
  }
  return { at, id: id.toLowerCase() };
}

function buildInboxLastMessage(web: boolean | undefined, row: {
  readonly latestSenderHandle: string | null;
  readonly latestMessageKind: MessageKind | null;
  readonly latestMessageContent: string | null;
  readonly latestMessageMetadata: Record<string, unknown> | null;
}): InboxLastMessage | undefined {
  const review = web && row.latestMessageKind === "chat" && row.latestMessageContent !== null
    ? reviewForWeb(row.latestMessageContent, row.latestMessageMetadata?.doc_review) : undefined;
  const previewText =
    row.latestMessageContent !== null
      ? summarizeThreadTopic(row.latestMessageContent.slice(0, review?.end), MAX_LAST_MESSAGE_CHARS)
      : undefined;
  if (previewText === undefined || row.latestSenderHandle === null || row.latestMessageKind === null) {
    return undefined;
  }
  return {
    sender_handle: row.latestSenderHandle,
    kind: row.latestMessageKind,
    text: previewText,
    ...(row.latestMessageMetadata !== null && isByServer(row.latestMessageMetadata)
      ? { by_server: true as const }
      : {}),
  };
}

/** `needs_me` and the message it stands for, from the newest unread message that needs the reader (`needingMessageSql`). */
function needsMeOf(row: NeedingMessageRow | null): Pick<InboxEntry, "needs_me" | "needs_me_message"> {
  if (row === null) return { needs_me: false };
  const message = buildInboxLastMessage(row.review != null, {
    latestSenderHandle: row.sender_handle,
    latestMessageKind: row.kind as MessageKind,
    latestMessageContent: row.content,
    latestMessageMetadata: { by_server: row.by_server, doc_review: row.review },
  });
  const needsMeMessage: InboxNeedsMeMessage | undefined =
    message === undefined ? undefined : { ...message, seq: row.seq, created_at: row.at };
  return { needs_me: true, ...(needsMeMessage === undefined ? {} : { needs_me_message: needsMeMessage }) };
}

/** `task_reports`, from the unread Task reports of a thread where nothing else is unread (`unreadTaskReportsSql`). */
function taskReportsOf(rows: readonly ReportRow[] | null): Pick<InboxEntry, "task_reports"> {
  const reports = (rows ?? []).flatMap((row) => taskReportOf(row) ?? []);
  return reports.length === 0 ? {} : { task_reports: reports };
}

/** Until when the reader put off what waits on them here, while that holds (inbox/later.ts); `readStates` in scope. */
const laterUntilSql = sql<Date | null>`CASE WHEN ${laterInEffectSql} THEN ${readStates.laterUntil} END`.mapWith(readStates.laterUntil);

function toSummary(needsCount: number, hasUnread: boolean): InboxGroupSummary {
  return {
    needs_me: Math.min(needsCount, UNREAD_DISPLAY_CAP),
    needs_me_capped: needsCount > UNREAD_DISPLAY_CAP,
    has_unread: hasUnread,
  };
}

/**
 * True when any visible, followed (or, for Docs, unarchived pinned) conversation of `kind` has unread messages for `actor`.
 * Uses `entries` directly when `entries` came from an unsaturated default unread-only slice.
 */
async function hasUnreadOfKind(
  db: DbPool,
  actor: Pick<Actor, "id" | "kind">,
  kind: "task" | "doc",
  entries: readonly { readonly kind: string; readonly unread: number }[],
  completeUnreadSlice: boolean,
): Promise<boolean> {
  if (entries.some((entry) => entry.kind === kind && entry.unread > 0)) return true;
  if (completeUnreadSlice) return false;

  if (kind === "task") {
    const isUnread = sql`${messages.conversationId} = ${conversations.id} AND ${messages.convSeq} > ${convLastReadSql} AND ${messages.countsUnread} AND ${notWrittenBy(actor.id)}`;
    const found = await db
      .select({ id: conversations.id })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .innerJoin(
        readStates,
        and(
          eq(readStates.actorId, actor.id),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, conversations.id),
          eq(readStates.following, true),
        ),
      )
      .where(
        and(
          eq(conversations.kind, "task"),
          isNull(conversations.archivedAt),
          gt(conversations.lastChatSeq, convLastReadSql),
          visibleTo(actor.id),
          sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread})`,
        ),
      )
      .limit(1);
    return found.length > 0;
  }

  const isDocUnread = isInboxMessageUnreadSql(actor);
  const found = await db
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .innerJoin(docs, eq(docs.conversationId, conversations.id))
    .innerJoin(
      readStates,
      and(
        eq(readStates.actorId, actor.id),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, conversations.id),
        or(eq(readStates.following, true), and(isNotNull(readStates.pinnedAt), ne(docs.status, "archived"))),
      ),
    )
    .leftJoin(
      docRead,
      and(
        eq(docRead.actorId, actor.id),
        eq(docRead.targetKind, "doc"),
        eq(docRead.targetId, docs.id),
      ),
    )
    .where(
      and(
        eq(conversations.kind, "doc"),
        isNull(conversations.archivedAt),
        gt(conversations.lastChatSeq, convLastReadSql),
        visibleTo(actor.id),
        sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isDocUnread})`,
      ),
    )
    .limit(1);
  return found.length > 0;
}

/**
 * Uncapped unread count and `@mention` presence across all visible, unarchived threads the actor follows, and the
 * unread mentions of it in those it has a cursor in without following (`isNewsWhereFollowedSql`), independent of the
 * `entries` page size or cursor offset.
 */
async function getThreadsSummary(db: DbPool, actor: Pick<Actor, "id" | "kind">): Promise<InboxThreadsSummary> {
  const actorId = actor.id;
  const lastRead = sql`coalesce(${readStates.lastReadSeq}, 0)`;
  const isUnread = sql`${messages.conversationId} = ${conversations.id} AND ${messages.convSeq} > ${lastRead} AND ${isNewsWhereFollowedSql(actorId)} AND ${messages.countsUnread} AND ${notWrittenBy(actorId)} AND ${isNewsOfTaskSql(actor)}`;
  const unreadRows = await db
    .select({
      unread: sql<number>`(SELECT count(*)::int FROM (SELECT 1 FROM ${messages} WHERE ${isUnread} LIMIT ${UNREAD_DISPLAY_CAP + 1}) AS counted)`,
      mentioned: sql<boolean>`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread} AND ${actorId} = ANY(${messages.mentions}))`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .innerJoin(
      readStates,
      and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)),
    )
    .where(
      and(
        eq(conversations.kind, "thread"),
        isNull(conversations.archivedAt),
        isNull(root.archivedAt),
        gt(conversations.lastChatSeq, lastRead),
        visibleTo(actorId),
        sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread})`,
      ),
    )
    .limit(UNREAD_DISPLAY_CAP + 1);

  let total = 0;
  let capped = false;
  let mentioned = false;
  for (const row of unreadRows) {
    total += row.unread;
    if (row.unread > UNREAD_DISPLAY_CAP) capped = true;
    if (row.mentioned) mentioned = true;
  }
  if (total > UNREAD_DISPLAY_CAP) capped = true;

  if (!mentioned && unreadRows.length > UNREAD_DISPLAY_CAP) {
    const [foundMention] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .innerJoin(
        readStates,
        and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)),
      )
      .where(
        and(
          eq(conversations.kind, "thread"),
          isNull(conversations.archivedAt),
          isNull(root.archivedAt),
          gt(conversations.lastChatSeq, lastRead),
          visibleTo(actorId),
          sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread} AND ${actorId} = ANY(${messages.mentions}))`,
        ),
      )
      .limit(1);
    mentioned = foundMention !== undefined;
  }

  return {
    unread: Math.min(total, UNREAD_DISPLAY_CAP),
    unread_capped: capped,
    mentioned,
  };
}

interface ActivityPage {
  readonly entries: readonly InboxEntry[];
  readonly rawKinds: readonly { readonly kind: string; readonly unread: number }[];
  readonly nextBefore: string | null;
}

async function getActivityPage(
  db: DbPool,
  actor: Actor,
  options: {
    readonly kind?: ConversationKind | undefined;
    readonly before?: ActivityCursor | undefined;
    readonly limit?: number | undefined;
  },
): Promise<ActivityPage> {
  const pageLimit = Math.min(MAX_ENTRIES, Math.max(1, options.limit ?? MAX_ENTRIES));
  const lastRead = convLastReadSql;
  const isUnread = isInboxMessageUnreadSql(actor);
  const isTaskWaitingOnMe = and(
    eq(conversations.kind, "task"),
    eq(tasks.status, "waiting"),
    inArray(tasks.waitingOn, ["answer", "approval"]),
    eq(tasks.waitingForId, actor.id),
  );
  const needsMe = needsMeMessageSql(actor);

  const activityAt = sql<Date>`GREATEST(
    coalesce(${conversations.lastChatAt}, ${conversations.createdAt}),
    coalesce(${tasks.updatedAt}, ${conversations.createdAt}),
    coalesce(${docs.updatedAt}, ${conversations.createdAt})
  )`;
  const activityAtIso = sql<string>`to_char(${activityAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

  const rows = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      target: targetFor(actor.id),
      lastChatAt: conversations.lastChatAt,
      activityAtIso,
      isPrivate: sql<boolean>`${root.kind} = 'private'`,
      homeTarget: sql<string | null>`CASE
        WHEN ${conversations.kind} NOT IN ('task', 'doc') OR ${conversations.parentConversationId} IS NULL THEN NULL
        WHEN ${root.kind} IN ('channel', 'private') THEN '#' || ${root.name}
        WHEN ${root.kind} = 'dm' THEN '@' || (
          SELECT "actors"."handle" FROM "conversation_members"
            JOIN "actors" ON "actors"."id" = "conversation_members"."actor_id"
           WHERE "conversation_members"."conversation_id" = ${root.id}
             AND "conversation_members"."actor_id" <> ${actor.id}
           LIMIT 1
        )
        ELSE NULL
      END`,
      parentContent: parentMessage.content,
      latestSenderHandle: latestSender.handle,
      latestMessageKind: latestMessage.kind,
      latestMessageContent: latestMessage.content,
      latestMessageMetadata: latestMessage.metadata,
      unread: sql<number>`CASE WHEN ${conversations.lastChatSeq} > ${lastRead}
        THEN (SELECT count(*)::int FROM (SELECT 1 FROM ${messages} WHERE ${isUnread} LIMIT ${UNREAD_DISPLAY_CAP + 1}) AS counted)
        ELSE 0 END`,
      mentioned: sql<boolean>`CASE WHEN ${conversations.lastChatSeq} > ${lastRead}
        THEN EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread} AND ${actor.id} = ANY(${messages.mentions}))
        ELSE false END`,
      taskTitle: tasks.title,
      taskStatus: tasks.status,
      taskAssigneeHandle: taskAssignee.handle,
      taskWaitingOn: tasks.waitingOn,
      taskWaitingForHandle: taskWaitingFor.handle,
      taskWaitingForKind: taskWaitingFor.kind,
      taskWaitingNote: tasks.waitingNote,
      docTitle: docs.title,
      docStatus: docs.status,
      docVersion: docs.currentVersion,
      docOpenComments: sql<number>`CASE WHEN ${docs.id} IS NOT NULL THEN (
        SELECT count(*)::int FROM ${docComments}
         WHERE ${docComments.docId} = ${docs.id}
           AND ${docComments.state} = 'published'
           AND ${docComments.replyToId} IS NULL
           AND ${docComments.resolvedAt} IS NULL
      ) ELSE 0 END`,
      needingMessage: sql<NeedingMessageRow | null>`CASE WHEN ${conversations.lastChatSeq} > ${lastRead}
        THEN ${needingMessageSql(actor)}
        ELSE NULL END`,
      taskReports: sql<readonly ReportRow[] | null>`CASE WHEN ${conversations.lastChatSeq} > ${lastRead}
        THEN ${unreadTaskReportsSql(actor)}
        ELSE NULL END`,
      docCommentForMe: sql<boolean>`CASE WHEN ${conversations.kind} = 'doc' AND ${conversations.lastChatSeq} > ${lastRead}
        THEN EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMe} AND ${messages.metadata} ? 'doc_review')
        ELSE false END`,
      laterUntil: laterUntilSql,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, actor.id),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, conversations.id),
      ),
    )
    .leftJoin(tasks, and(eq(conversations.kind, "task"), eq(tasks.workroomConversationId, conversations.id)))
    .leftJoin(taskAssignee, eq(taskAssignee.id, tasks.assigneeId))
    .leftJoin(taskWaitingFor, eq(taskWaitingFor.id, tasks.waitingForId))
    .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
    .leftJoin(
      docRead,
      and(
        eq(conversations.kind, "doc"),
        eq(docRead.actorId, actor.id),
        eq(docRead.targetKind, "doc"),
        eq(docRead.targetId, docs.id),
      ),
    )
    .leftJoin(
      parentMessage,
      and(
        eq(conversations.kind, "thread"),
        eq(parentMessage.id, conversations.parentMessageId),
        eq(parentMessage.conversationId, conversations.parentConversationId),
      ),
    )
    .leftJoin(
      latestMessage,
      and(
        gt(conversations.lastChatSeq, 0),
        eq(latestMessage.conversationId, conversations.id),
        eq(latestMessage.convSeq, conversations.lastChatSeq),
      ),
    )
    .leftJoin(latestSender, eq(latestSender.id, latestMessage.senderId))
    .where(
      and(
        isNull(conversations.archivedAt),
        inArray(conversations.kind, options.kind === undefined ? [...ACTIVITY_KINDS] : [options.kind]),
        or(sql`${conversations.kind} <> 'thread'`, isNull(root.archivedAt)),
        or(
          eq(readStates.following, true),
          isTaskWaitingOnMe,
          // A thread it does not follow, while a mention of it there is unread (isNewsWhereFollowedSql).
          and(eq(conversations.kind, "thread"), isNotNull(readStates.actorId), sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread})`),
        ),
        visibleTo(actor.id),
        options.before === undefined
          ? undefined
          : or(
              sql`${activityAt} < ${options.before.at}::timestamptz`,
              and(
                sql`${activityAt} = ${options.before.at}::timestamptz`,
                sql`${conversations.id} < ${options.before.id}::uuid`,
              ),
            ),
      ),
    )
    .orderBy(desc(activityAt), desc(conversations.id))
    .limit(pageLimit + 1);

  const pageRows = rows.slice(0, pageLimit);
  const lastRow = pageRows.at(-1);
  const nextBefore =
    rows.length > pageLimit && lastRow !== undefined ? `${lastRow.activityAtIso}_${lastRow.id}` : null;

  const entries: InboxEntry[] = pageRows.map((row) => {
    const topic =
      row.kind === "thread" && row.parentContent !== null ? summarizeThreadTopic(row.parentContent) : undefined;
    const lastMessage = buildInboxLastMessage(actor.webSession, row);
    const task =
      row.kind === "task" && row.taskTitle !== null && row.taskStatus !== null
        ? {
            title: row.taskTitle,
            status: row.taskStatus,
            assignee: row.taskAssigneeHandle ?? null,
            waiting_on: row.taskWaitingOn ?? null,
            waiting_for: row.taskWaitingForHandle ?? null,
            waiting_for_kind: row.taskWaitingForKind ?? null,
            waiting_note: row.taskWaitingNote ?? null,
          }
        : undefined;
    const doc =
      row.kind === "doc" && row.docTitle !== null && row.docStatus !== null && row.docVersion !== null
        ? {
            title: row.docTitle,
            status: row.docStatus,
            version: row.docVersion,
            open_comments: row.docOpenComments,
            needs_me: row.docCommentForMe,
          }
        : undefined;

    return {
      conversation: { id: row.id, kind: row.kind, name: row.name, target: row.target },
      unread: Math.min(row.unread, UNREAD_DISPLAY_CAP),
      unread_capped: row.unread > UNREAD_DISPLAY_CAP,
      mentioned: row.mentioned,
      ...needsMeOf(row.needingMessage),
      ...taskReportsOf(row.taskReports),
      ...(row.laterUntil === null ? {} : { later_until: row.laterUntil.toISOString() }),
      last_chat_at: row.lastChatAt?.toISOString() ?? null,
      last_activity_at: row.activityAtIso,
      private: row.isPrivate,
      ...(row.kind === "task" || row.kind === "doc" ? { home: row.homeTarget } : {}),
      ...(topic === undefined ? {} : { topic }),
      ...(lastMessage === undefined ? {} : { last_message: lastMessage }),
      ...(task === undefined ? {} : { task }),
      ...(doc === undefined ? {} : { doc }),
    };
  });

  return {
    entries,
    rawKinds: pageRows.map((row) => ({ kind: row.kind, unread: row.unread })),
    nextBefore,
  };
}

/**
 * Conversations with something new for the actor (`includeRead` omitted or false), or all visible
 * threads, Tasks and Docs the actor participates in ordered by latest activity (`includeRead: true`; only
 * threads with `kind: "thread"`, for the Threads page's All, T-1241), along with uncapped `board`,
 * `docs` and `threads` summaries.
 */
export async function getInbox(db: DbPool, actor: Actor, options: GetInboxOptions = {}): Promise<InboxResponse> {
  const includeRead = options.includeRead === true;
  const lastRead = convLastReadSql;
  const isUnread = isInboxMessageUnreadSql(actor);
  const isMember = sql`EXISTS (
    SELECT 1 FROM ${conversationMembers}
     WHERE ${conversationMembers.conversationId} = ${conversations.id} AND ${conversationMembers.actorId} = ${actor.id}
  )`;

  const isTaskWaitingOnMe = and(
    eq(tasks.status, "waiting"),
    inArray(tasks.waitingOn, ["answer", "approval"]),
    eq(tasks.waitingForId, actor.id),
  );
  // What needs the actor in a Task, a Doc or anywhere else (needsMe.ts, docs/DESIGN.md §4.7): the same as Web Push sends.
  const needsMe = needsMeMessageSql(actor);
  const hasNeedingMessage = and(
    gt(conversations.lastChatSeq, lastRead),
    sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMe})`,
  );

  const boardNeedsPromise = db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, actor.id),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, conversations.id),
      ),
    )
    // Null for a workroom, but `needsMe` names them.
    .leftJoin(docs, sql`false`)
    .leftJoin(docRead, sql`false`)
    // What the reader put off waits under "Later" and is not counted (inbox/later.ts).
    .where(and(isNull(conversations.archivedAt), visibleTo(actor.id), or(isTaskWaitingOnMe, hasNeedingMessage), sql`NOT ${laterInEffectSql}`))
    .limit(UNREAD_DISPLAY_CAP + 1);

  const docsNeedsPromise = db
    .select({ id: docs.id, conversationId: docs.conversationId })
    .from(docs)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(
        eq(readStates.actorId, actor.id),
        eq(readStates.targetKind, "conv"),
        eq(readStates.targetId, conversations.id),
      ),
    )
    .leftJoin(
      docRead,
      and(
        eq(docRead.actorId, actor.id),
        eq(docRead.targetKind, "doc"),
        eq(docRead.targetId, docs.id),
      ),
    )
    .where(
      and(
        isNull(conversations.archivedAt),
        eq(readStates.following, true),
        visibleTo(actor.id),
        hasNeedingMessage,
        sql`NOT ${laterInEffectSql}`,
      ),
    )
    .limit(UNREAD_DISPLAY_CAP + 1);

  const threadsSummaryPromise = getThreadsSummary(db, actor);
  // Requests in messages that wait for the actor's decision (requests.ts): listed whether read or not.
  const requestsPromise = waitingRequests(db, actor);

  if (includeRead) {
    const [activityPage, boardNeedsRows, docsNeedsRows, threadsSummary, requests] = await Promise.all([
      getActivityPage(db, actor, { kind: options.kind, before: options.before, limit: options.limit }),
      boardNeedsPromise,
      docsNeedsPromise,
      threadsSummaryPromise,
      requestsPromise,
    ]);
    const [boardHasUnread, docsHasUnread] = await Promise.all([
      hasUnreadOfKind(db, actor, "task", activityPage.rawKinds, false),
      hasUnreadOfKind(db, actor, "doc", activityPage.rawKinds, false),
    ]);
    return {
      entries: activityPage.entries,
      board: toSummary(boardNeedsRows.length, boardHasUnread),
      docs: toSummary(docsNeedsRows.length, docsHasUnread),
      threads: threadsSummary,
      next_before: activityPage.nextBefore,
      requests,
    };
  }

  const includeDocSummary = options.kind === "doc";
  const discussion = includeDocSummary && actor.webSession ? discussionUnreadSql(isUnread) : undefined;
  const selectUnreadRows = (extraWhere: SQL | undefined, rowLimit: number) =>
    db
      .select({
        id: conversations.id,
        kind: conversations.kind,
        name: conversations.name,
        target: targetFor(actor.id),
        lastChatAt: conversations.lastChatAt,
        parentContent: parentMessage.content,
        latestSenderHandle: latestSender.handle,
        latestMessageKind: latestMessage.kind,
        latestMessageContent: latestMessage.content,
        latestMessageMetadata: latestMessage.metadata,
        unread: sql<number>`(SELECT count(*)::int FROM (SELECT 1 FROM ${messages} WHERE ${isUnread} LIMIT ${UNREAD_DISPLAY_CAP + 1}) AS counted)`,
        mentioned: sql<boolean>`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread} AND ${actor.id} = ANY(${messages.mentions}))`,
        needingMessage: needingMessageSql(actor),
        taskReports: unreadTaskReportsSql(actor),
        discussionUnread: discussion
          ? sql<number>`(SELECT count(*)::int FROM (SELECT 1 FROM ${messages} WHERE ${discussion} LIMIT ${UNREAD_DISPLAY_CAP + 1}) AS counted)`
          : sql<number>`0`,
        discussionMentioned: discussion
          ? sql<boolean>`EXISTS (SELECT 1 FROM ${messages} WHERE ${discussion} AND ${actor.id} = ANY(${messages.mentions}))`
          : sql<boolean>`false`,
        docCommentForMe: includeDocSummary
          ? sql<boolean>`EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMe} AND ${messages.metadata} ? 'doc_review')`
          : sql<boolean>`false`,
        docTitle: docs.title,
        docStatus: docs.status,
        docVersion: docs.currentVersion,
        docOpenComments: includeDocSummary
          ? sql<number>`(SELECT count(*)::int FROM ${docComments}
              WHERE ${docComments.docId} = ${docs.id} AND ${docComments.state} = 'published'
                AND ${docComments.replyToId} IS NULL AND ${docComments.resolvedAt} IS NULL)`
          : sql<number>`0`,
        laterUntil: laterUntilSql,
      })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .leftJoin(
        parentMessage,
        and(
          eq(conversations.kind, "thread"),
          eq(parentMessage.id, conversations.parentMessageId),
          eq(parentMessage.conversationId, conversations.parentConversationId),
        ),
      )
      .leftJoin(
        readStates,
        and(
          eq(readStates.actorId, actor.id),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, conversations.id),
        ),
      )
      .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
      .leftJoin(
        docRead,
        and(
          eq(conversations.kind, "doc"),
          eq(docRead.actorId, actor.id),
          eq(docRead.targetKind, "doc"),
          eq(docRead.targetId, docs.id),
        ),
      )
      .leftJoin(
        latestMessage,
        and(
          gt(conversations.lastChatSeq, 0),
          eq(latestMessage.conversationId, conversations.id),
          eq(latestMessage.convSeq, conversations.lastChatSeq),
        ),
      )
      .leftJoin(latestSender, eq(latestSender.id, latestMessage.senderId))
      .where(
        and(
          // Cheap test first: most conversations have nothing after the cursor.
          gt(conversations.lastChatSeq, lastRead),
          inboxConversationSql(actor.id),
          extraWhere,
          options.only,
          // Before the limit: conversations where only the actor wrote since it last read must not use it up.
          sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread})`,
        ),
      )
      .orderBy(desc(conversations.lastChatAt))
      .limit(rowLimit);

  const kindFilter = options.kind === undefined ? undefined : eq(conversations.kind, options.kind);
  const primaryLimit = options.kind === undefined ? MAX_ENTRIES : MAX_PINNED_OVERFLOW_ENTRIES;

  const [rows, boardNeedsRows, docsNeedsRows, threadsSummary, requests] = await Promise.all([
    selectUnreadRows(kindFilter, primaryLimit),
    boardNeedsPromise,
    docsNeedsPromise,
    threadsSummaryPromise,
    requestsPromise,
  ]);

  const pinnedOverflowRows =
    options.kind !== undefined || rows.length < MAX_ENTRIES
      ? []
      : await selectUnreadRows(
          and(
            isNotNull(readStates.pinnedAt),
            notInArray(
              conversations.id,
              rows.map((row) => row.id),
            ),
            or(
              and(inArray(conversations.kind, ["channel", "private", "dm"]), isMember),
              and(eq(conversations.kind, "doc"), ne(docs.status, "archived")),
            ),
          ),
          MAX_PINNED_OVERFLOW_ENTRIES,
        );
  // What waits on the reader is counted from the entries (`inboxAttention`, Activity's "Waiting on you"): a direct
  // message or a mention older than the newest `MAX_ENTRIES` is listed too, unless put off, which is not counted.
  // Tasks and Docs have `board` and `docs`.
  const needingOverflowRows =
    options.kind !== undefined || rows.length < MAX_ENTRIES
      ? []
      : await selectUnreadRows(
          and(
            notInArray(conversations.id, [...rows, ...pinnedOverflowRows].map((row) => row.id)),
            inArray(conversations.kind, ["channel", "private", "dm", "thread"]),
            sql`NOT ${laterInEffectSql}`,
            sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMe})`,
          ),
          MAX_NEEDING_OVERFLOW_ENTRIES,
        );
  const allRows = [...rows, ...pinnedOverflowRows, ...needingOverflowRows];

  const rawKinds = allRows.map((row) => ({ kind: row.kind, unread: row.unread }));
  // Narrowed, the rows say nothing of what else is unread.
  const completeUnreadSlice = options.only === undefined && options.kind === undefined && rows.length < MAX_ENTRIES;
  const completeDocUnreadSlice = completeUnreadSlice || (options.only === undefined && options.kind === "doc" && rows.length < primaryLimit);
  const [boardHasUnread, docsHasUnread] = await Promise.all([
    hasUnreadOfKind(db, actor, "task", rawKinds, completeUnreadSlice),
    hasUnreadOfKind(db, actor, "doc", rawKinds, completeDocUnreadSlice),
  ]);

  return {
    entries: allRows.map((row) => {
      const topic = row.kind === "thread" && row.parentContent !== null ? summarizeThreadTopic(row.parentContent) : undefined;
      const lastMessage = buildInboxLastMessage(actor.webSession, row);
      const doc =
        includeDocSummary &&
        row.kind === "doc" &&
        row.docTitle !== null &&
        row.docStatus !== null &&
        row.docVersion !== null
          ? {
              title: row.docTitle,
              status: row.docStatus,
              version: row.docVersion,
              open_comments: row.docOpenComments,
              needs_me: row.docCommentForMe,
              ...(row.discussionUnread > 0 ? { discussion: {
                unread: Math.min(row.discussionUnread, UNREAD_DISPLAY_CAP),
                unread_capped: row.discussionUnread > UNREAD_DISPLAY_CAP,
                mentioned: row.discussionMentioned,
              } } : {}),
            }
          : undefined;
      return {
        conversation: { id: row.id, kind: row.kind, name: row.name, target: row.target },
        unread: Math.min(row.unread, UNREAD_DISPLAY_CAP),
        unread_capped: row.unread > UNREAD_DISPLAY_CAP,
        mentioned: row.mentioned,
        ...needsMeOf(row.needingMessage),
        ...taskReportsOf(row.taskReports),
        ...(row.laterUntil === null ? {} : { later_until: row.laterUntil.toISOString() }),
        last_chat_at: row.lastChatAt?.toISOString() ?? null,
        ...(topic === undefined ? {} : { topic }),
        ...(lastMessage === undefined ? {} : { last_message: lastMessage }),
        ...(doc === undefined ? {} : { doc }),
      };
    }),
    board: toSummary(boardNeedsRows.length, boardHasUnread),
    docs: toSummary(docsNeedsRows.length, docsHasUnread),
    threads: threadsSummary,
    requests,
  };
}
