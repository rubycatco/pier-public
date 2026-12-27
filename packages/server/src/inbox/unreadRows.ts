import { and, eq, gt, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { INBOX_NEEDING_OVERFLOW_LIMIT, INBOX_UNREAD_LIMIT, type ConversationKind } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, docComments, docs, messages, readStates } from "../db/schema.ts";
import {
  convLastReadSql,
  discussionUnreadSql,
  docForMeSql,
  docRead,
  inboxConversationSql,
  isInboxMessageUnreadSql,
  laterInEffectSql,
  mayNeedMeSql,
  needingMessageSql,
  needsMeMessageSql,
  ownReadStatesSql,
  unreadTaskReportsSql,
  type DocForMeRow,
  type NeedingMessageRow,
} from "./needsMe.ts";

/** Unread counts are shown as "99+" beyond this, so counting stops one past it. */
export const UNREAD_DISPLAY_CAP = 99;
/** The most unread conversations of one `kind` listed, and of pinned ones past `INBOX_UNREAD_LIMIT`. */
export const MAX_OF_ONE_KIND = 1_000;
const MAX_PINNED_OVERFLOW = 1_000;

const parentMessage = alias(messages, "parent_message");
const latestMessage = alias(messages, "latest_message");
const latestSender = alias(actors, "latest_sender");

/** Until when the reader put off what waits on them here, while that holds (inbox/later.ts); `readStates` in scope. */
export const laterUntilSql = sql<Date | null>`CASE WHEN ${laterInEffectSql} THEN ${readStates.laterUntil} END`.mapWith(readStates.laterUntil);

/**
 * How much is unread in the conversation in scope, counted no further than the inbox shows, and whether any of it mentions
 * the reader. The messages counted answer both, unless there are more of them.
 */
export const newsOf = (db: DbPool, actorId: string, isUnread: SQL) => {
  const counted = db.select({ mentions: messages.mentions }).from(messages).where(isUnread).limit(UNREAD_DISPLAY_CAP + 1).as("counted");
  return db
    .select({
      unread: sql<number>`count(*)::int`.as("unread"),
      mentioned: sql<boolean>`(coalesce(bool_or(${actorId} = ANY(${counted.mentions})), false) OR (count(*) > ${UNREAD_DISPLAY_CAP}
        AND EXISTS (SELECT 1 FROM ${messages} WHERE (${isUnread}) AND ${actorId} = ANY(${messages.mentions}))))`.as("mentioned"),
    })
    .from(counted);
};

/**
 * The conversations with something new for the actor, as the inbox lists them: the newest `INBOX_UNREAD_LIMIT`; then,
 * past those, the pinned ones; then those with a message that needs the reader, unless put off, since what waits on them
 * is counted from the entries (`inboxAttention`, Activity's "Waiting on you"; Tasks and Docs have `board` and `docs`).
 * With `kind`, the newest `MAX_OF_ONE_KIND` of that kind. `only` narrows them further.
 *
 * One statement: `unread` finds every such conversation, `listed` takes the ones to show, and what to show of a
 * conversation is read for those alone. So all of them are of one moment, and they are looked for once.
 */
export async function selectUnreadRows(
  db: DbPool,
  actor: Actor,
  { kind, only }: { readonly kind?: ConversationKind | undefined; readonly only?: SQL | undefined },
) {
  const isUnread = isInboxMessageUnreadSql(actor);
  const needsMe = needsMeMessageSql(actor);
  const isDocOfConversation = and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id));
  const isDocRead = and(
    eq(conversations.kind, "doc"),
    eq(docRead.actorId, actor.id),
    eq(docRead.targetKind, "doc"),
    eq(docRead.targetId, docs.id),
  );
  const isMember = sql`EXISTS (
    SELECT 1 FROM ${conversationMembers}
     WHERE ${conversationMembers.conversationId} = ${conversations.id} AND ${conversationMembers.actorId} = ${actor.id}
  )`;
  const isPinned = and(
    isNotNull(readStates.pinnedAt),
    or(and(inArray(conversations.kind, ["channel", "private", "dm"]), isMember), and(eq(conversations.kind, "doc"), ne(docs.status, "archived"))),
  );

  const unread = db.$with("unread").as(
    db
      .select({
        id: sql<string>`${conversations.id}`.as("unread_id"),
        // The newest first; of two of the same moment, always the same one.
        place: sql<number>`row_number() OVER (ORDER BY ${conversations.lastChatAt} DESC, ${conversations.id})`.as("place"),
        needingSeq: sql<number | null>`CASE WHEN ${mayNeedMeSql(actor)} THEN (SELECT max(${messages.convSeq}) FROM ${messages} WHERE ${needsMe}) END`.as("needing_seq"),
        pinned: sql<boolean>`coalesce(${isPinned}, false)`.as("pinned"),
        waits: sql<boolean>`(${inArray(conversations.kind, ["channel", "private", "dm", "thread"])} AND NOT ${laterInEffectSql})`.as("waits"),
      })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .leftJoin(ownReadStatesSql(actor.id), eq(readStates.targetId, conversations.id))
      .leftJoin(docs, isDocOfConversation)
      .leftJoin(docRead, isDocRead)
      .where(
        and(
          // Cheap test first: most conversations have nothing after the cursor.
          gt(conversations.lastChatSeq, convLastReadSql),
          inboxConversationSql(actor.id),
          kind === undefined ? undefined : eq(conversations.kind, kind),
          only,
          // Those where only the actor wrote since it last read are not among them, and take no place. `OFFSET 0` keeps this
          // a look at each conversation, for which a Doc's versions are read once; joined, they are for each message.
          sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${isUnread} OFFSET 0)`,
        ),
      ),
  );
  const newest = sql`SELECT unread.*, 0 AS part FROM unread WHERE place <= ${kind === undefined ? INBOX_UNREAD_LIMIT : MAX_OF_ONE_KIND}`;
  const pinned = sql`SELECT unread.*, 1 AS part FROM unread WHERE place > ${INBOX_UNREAD_LIMIT} AND pinned ORDER BY place LIMIT ${MAX_PINNED_OVERFLOW}`;
  const needing = sql`SELECT unread.*, 2 AS part FROM unread WHERE place > ${INBOX_UNREAD_LIMIT} AND waits AND needing_seq IS NOT NULL
    AND unread_id NOT IN (SELECT unread_id FROM pinned_overflow) ORDER BY place LIMIT ${INBOX_NEEDING_OVERFLOW_LIMIT}`;
  const listedColumns = {
    id: sql<string>`listed.unread_id`,
    part: sql<number>`listed.part`,
    place: sql<number>`listed.place`,
    needingSeq: sql<number | null>`listed.needing_seq`,
  };
  const listed = kind === undefined
    ? sql`(WITH pinned_overflow AS (${pinned}) (${newest}) UNION ALL SELECT * FROM pinned_overflow UNION ALL (${needing})) AS listed`
    : sql`(${newest}) AS listed`;

  const news = newsOf(db, actor.id, isUnread).as("news");
  const withDoc = kind === "doc";
  const discussion = withDoc && actor.webSession ? discussionUnreadSql(isUnread) : undefined;
  return db
    .with(unread)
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
      unread: news.unread,
      mentioned: news.mentioned,
      needingMessage: sql<NeedingMessageRow | null>`CASE WHEN ${listedColumns.needingSeq} IS NOT NULL
        THEN ${needingMessageSql(actor, sql`${messages.conversationId} = ${conversations.id} AND ${messages.convSeq} = ${listedColumns.needingSeq}`)} END`,
      taskReports: unreadTaskReportsSql(actor),
      discussion: discussion
        ? sql<{ readonly unread: number; readonly mentioned: boolean } | null>`(SELECT to_json(d) FROM ${newsOf(db, actor.id, discussion).as("d")})`
        : sql<null>`NULL`,
      docCommentForMe: withDoc
        ? sql<boolean>`EXISTS (SELECT 1 FROM ${messages} WHERE ${needsMe} AND ${messages.metadata} ? 'doc_review')`
        : sql<boolean>`false`,
      docForMe: withDoc && actor.webSession ? docForMeSql(actor) : sql<DocForMeRow | null>`NULL`,
      docTitle: docs.title,
      docStatus: docs.status,
      docVersion: docs.currentVersion,
      docOpenComments: withDoc
        ? sql<number>`(SELECT count(*)::int FROM ${docComments}
            WHERE ${docComments.docId} = ${docs.id} AND ${docComments.state} = 'published'
              AND ${docComments.replyToId} IS NULL AND ${docComments.resolvedAt} IS NULL)`
        : sql<number>`0`,
      laterUntil: laterUntilSql,
    })
    .from(listed)
    .innerJoin(conversations, eq(conversations.id, listedColumns.id))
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
      and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)),
    )
    .leftJoin(docs, isDocOfConversation)
    .leftJoin(docRead, isDocRead)
    .leftJoin(
      latestMessage,
      and(
        gt(conversations.lastChatSeq, 0),
        eq(latestMessage.conversationId, conversations.id),
        eq(latestMessage.convSeq, conversations.lastChatSeq),
      ),
    )
    .leftJoin(latestSender, eq(latestSender.id, latestMessage.senderId))
    .crossJoinLateral(news)
    .orderBy(listedColumns.part, listedColumns.place);
}
