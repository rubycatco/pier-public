import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  INBOX_UNREAD_LIMIT,
  summarizeThreadTopic,
  UUID_PATTERN,
  type ConversationKind,
  type InboxDocSummary,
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
import { actors, conversations, docComments, docs, messages, readStates, tasks } from "../db/schema.ts";
import { reviewForWeb } from "../docs/review.ts";
import { isByServer, notWrittenBy } from "../messages/byServer.ts";
import { waitingRequests } from "./requests.ts";
import {
  convLastReadSql,
  docRead,
  isInboxMessageUnreadSql,
  isNewsOfTaskSql,
  isNewsWhereFollowedSql,
  laterInEffectSql,
  mayNeedMeSql,
  needingMessageSql,
  needsMeMessageSql,
  ownReadStatesSql,
  taskAsksSql,
  taskNeedsSql,
  unreadTaskReportsSql,
  type DocForMeRow,
  type NeedingMessageRow,
} from "./needsMe.ts";
import { laterUntilSql, MAX_OF_ONE_KIND, newsOf, selectUnreadRows, UNREAD_DISPLAY_CAP } from "./unreadRows.ts";
import { taskReportOf, type ReportRow } from "../tasks/taskReports.ts";

const MAX_ENTRIES = INBOX_UNREAD_LIMIT;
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
export function needsMeOf(row: NeedingMessageRow | null): Pick<InboxEntry, "needs_me" | "needs_me_message"> {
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

/** `for_me`, from the first unread comment for the reader (`docForMeSql`). */
function docForMeOf(row: DocForMeRow | null): Pick<InboxDocSummary, "for_me"> {
  if (row === null) return {};
  const { number, author, body, count } = row;
  return { for_me: { number, author, text: summarizeThreadTopic(body, MAX_LAST_MESSAGE_CHARS) ?? "", count } };
}

/** `task_reports`, from the unread Task reports of a thread where nothing else is unread (`unreadTaskReportsSql`). */
function taskReportsOf(rows: readonly ReportRow[] | null): Pick<InboxEntry, "task_reports"> {
  const reports = (rows ?? []).flatMap((row) => taskReportOf(row) ?? []);
  return reports.length === 0 ? {} : { task_reports: reports };
}

function toSummary(needsCount: number, hasUnread: boolean): InboxGroupSummary {
  return {
    needs_me: Math.min(needsCount, UNREAD_DISPLAY_CAP),
    needs_me_capped: needsCount > UNREAD_DISPLAY_CAP,
    has_unread: hasUnread,
  };
}

/** What needs the reader among Tasks, each question it is asked on its own, or among Docs, each Doc once. */
const needsOf = (rows: readonly { readonly kind: string; readonly needs: number }[], kind: "task" | "doc"): number =>
  rows.reduce((sum, row) => (row.kind !== kind ? sum : sum + (kind === "task" ? row.needs : 1)), 0);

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

const toThreadsSummary = (unread: number, mentioned: boolean): InboxThreadsSummary => ({
  unread: Math.min(unread, UNREAD_DISPLAY_CAP),
  unread_capped: unread > UNREAD_DISPLAY_CAP,
  mentioned,
});

/**
 * Uncapped unread count and `@mention` presence across all visible, unarchived threads the actor follows, and the
 * unread mentions of it in those it has a cursor in without following (`isNewsWhereFollowedSql`), independent of the
 * `entries` page size or cursor offset.
 */
async function getThreadsSummary(db: DbPool, actor: Pick<Actor, "id" | "kind">): Promise<InboxThreadsSummary> {
  const isUnread = sql`${messages.conversationId} = ${conversations.id} AND ${messages.convSeq} > ${convLastReadSql} AND ${isNewsWhereFollowedSql(actor.id)} AND ${messages.countsUnread} AND ${notWrittenBy(actor.id)} AND ${isNewsOfTaskSql(actor)}`;
  const news = newsOf(db, actor.id, isUnread).as("news");
  const [all] = await db
    .select({ unread: sql<number>`coalesce(sum(${news.unread}), 0)::int`, mentioned: sql<boolean>`coalesce(bool_or(${news.mentioned}), false)` })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .innerJoin(ownReadStatesSql(actor.id), eq(readStates.targetId, conversations.id))
    .crossJoinLateral(news)
    .where(
      and(
        eq(conversations.kind, "thread"),
        isNull(conversations.archivedAt),
        isNull(root.archivedAt),
        gt(conversations.lastChatSeq, convLastReadSql),
        visibleTo(actor.id),
      ),
    );
  return toThreadsSummary(all?.unread ?? 0, all?.mentioned ?? false);
}

/**
 * The Tasks and Docs that need the actor (needsMe.ts, docs/DESIGN.md §4.7: the same as Web Push sends), each once, and
 * how many things of a Task do. What the reader put off waits under "Later" and is not counted (inbox/later.ts).
 */
function selectNeeds(db: DbPool, actor: Pick<Actor, "id" | "kind">) {
  return db
    .select({ kind: conversations.kind, needs: taskNeedsSql(actor.id) })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)),
    )
    .leftJoin(docs, and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id)))
    .leftJoin(docRead, and(eq(docRead.actorId, actor.id), eq(docRead.targetKind, "doc"), eq(docRead.targetId, docs.id)))
    .where(
      and(
        mayNeedMeSql(actor),
        inArray(conversations.kind, ["task", "doc"]),
        isNull(conversations.archivedAt),
        visibleTo(actor.id),
        sql`NOT ${laterInEffectSql}`,
        or(
          and(eq(conversations.kind, "task"), taskAsksSql(actor.id)),
          and(gt(conversations.lastChatSeq, convLastReadSql), sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMeMessageSql(actor)})`),
        ),
      ),
    );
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
          taskAsksSql(actor.id),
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
  const needsPromise = selectNeeds(db, actor);
  // Requests in messages that wait for the actor's decision (requests.ts): listed whether read or not.
  const requestsPromise = waitingRequests(db, actor);

  if (includeRead) {
    const [activityPage, needs, threads, requests] = await Promise.all([
      getActivityPage(db, actor, { kind: options.kind, before: options.before, limit: options.limit }),
      needsPromise,
      getThreadsSummary(db, actor),
      requestsPromise,
    ]);
    const [boardHasUnread, docsHasUnread] = await Promise.all([
      hasUnreadOfKind(db, actor, "task", activityPage.rawKinds, false),
      hasUnreadOfKind(db, actor, "doc", activityPage.rawKinds, false),
    ]);
    return {
      entries: activityPage.entries,
      board: toSummary(needsOf(needs, "task"), boardHasUnread),
      docs: toSummary(needsOf(needs, "doc"), docsHasUnread),
      threads,
      next_before: activityPage.nextBefore,
      requests,
    };
  }

  // Every unread thread is on the list of threads alone, unless it was narrowed or cut.
  const threadsListed = options.kind === "thread" && options.only === undefined;
  const [allRows, needs, threadsElsewhere, requests] = await Promise.all([
    selectUnreadRows(db, actor, options),
    needsPromise,
    threadsListed ? undefined : getThreadsSummary(db, actor),
    requestsPromise,
  ]);

  const rawKinds = allRows.map((row) => ({ kind: row.kind, unread: row.unread }));
  // Narrowed, the rows say nothing of what else is unread.
  const listsAll = options.only === undefined && allRows.length < (options.kind === undefined ? MAX_ENTRIES : MAX_OF_ONE_KIND);
  const completeUnreadSlice = listsAll && options.kind === undefined;
  const completeDocUnreadSlice = listsAll && (options.kind === undefined || options.kind === "doc");
  const threads = threadsElsewhere ?? (listsAll
    ? toThreadsSummary(allRows.reduce((sum, row) => sum + row.unread, 0), allRows.some((row) => row.mentioned))
    : await getThreadsSummary(db, actor));
  const [boardHasUnread, docsHasUnread] = await Promise.all([
    hasUnreadOfKind(db, actor, "task", rawKinds, completeUnreadSlice),
    hasUnreadOfKind(db, actor, "doc", rawKinds, completeDocUnreadSlice),
  ]);

  return {
    entries: allRows.map((row) => {
      const topic = row.kind === "thread" && row.parentContent !== null ? summarizeThreadTopic(row.parentContent) : undefined;
      const lastMessage = buildInboxLastMessage(actor.webSession, row);
      const doc =
        options.kind === "doc" &&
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
              ...docForMeOf(row.docForMe),
              ...(row.discussion !== null && row.discussion.unread > 0 ? { discussion: {
                unread: Math.min(row.discussion.unread, UNREAD_DISPLAY_CAP),
                unread_capped: row.discussion.unread > UNREAD_DISPLAY_CAP,
                mentioned: row.discussion.mentioned,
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
    board: toSummary(needsOf(needs, "task"), boardHasUnread),
    docs: toSummary(needsOf(needs, "doc"), docsHasUnread),
    threads,
    requests,
  };
}
