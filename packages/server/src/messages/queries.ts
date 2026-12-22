import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { MessageDto, MessageKind } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { reviewForWeb } from "../docs/review.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages } from "../db/schema.ts";
import { isByServer } from "./byServer.ts";
import { mentionAllOf } from "./mentionAll.ts";
import { panelConclusionOf } from "../panels/materials.ts";
import { requestDecisionOf, requestDtoOf, requestStandingSql, type RequestStanding } from "./requestStanding.ts";
import { isThreadDeletedMark } from "../conversations/threadDeletedMark.ts";

/** A message as the API returns it, before its field names are put on the wire. */
export interface MessageRow {
  readonly id: string;
  readonly conversationId: string;
  readonly convSeq: number;
  readonly senderId: string;
  readonly senderHandle: string;
  readonly kind: MessageKind;
  readonly content: string;
  readonly mentions: readonly string[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  /** How many entries the thread under this message has; null or absent when it has none. */
  readonly threadReplies?: number | null;
  /** How many `chat` replies the thread under this message has; null or absent when it has no thread. */
  readonly threadChatReplies?: number | null;
  /** On a request to the owner (ownerRequests.ts): whether it was decided or asked again; null or absent otherwise. */
  readonly requestStanding?: RequestStanding | null;
}

/** The thread under a message, if it has one. */
const thread = alias(conversations, "thread");

/** Starts a query for messages with their sender's handle; add `where`, `orderBy` and `limit`. */
export function selectMessages(db: DbPool) {
  return db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      convSeq: messages.convSeq,
      senderId: messages.senderId,
      senderHandle: actors.handle,
      kind: messages.kind,
      content: messages.content,
      mentions: messages.mentions,
      metadata: messages.metadata,
      createdAt: messages.createdAt,
      threadReplies: thread.lastSeq,
      threadChatReplies: sql<number | null>`CASE WHEN ${thread.id} IS NULL THEN NULL ELSE (SELECT count(*)::int FROM ${messages} AS "thread_reply" WHERE "thread_reply"."conversation_id" = ${thread.id} AND "thread_reply"."kind" = 'chat') END`,
      requestStanding: requestStandingSql,
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .leftJoin(thread, and(eq(thread.parentMessageId, messages.id), eq(thread.kind, "thread")));
}

/** The number of the wake whose return the event records (wakes/wakes.ts writes `{ wake, self_wake }`); else undefined. */
export function wakeReturnOf(row: Pick<MessageRow, "kind" | "metadata">): number | undefined {
  const { wake, self_wake: selfWake } = row.metadata;
  return row.kind === "event" && selfWake === true && typeof wake === "number" && Number.isSafeInteger(wake) && wake > 0 ? wake : undefined;
}

/** The web page can link a review and omit its generated instructions without changing the message itself. */
export function messageForReader(row: MessageRow, reader: Actor, comments?: readonly number[]): MessageDto {
  const message = toMessageDto(row);
  if (!reader.webSession || row.kind !== "chat") return message;
  const review = reviewForWeb(row.content, row.metadata.doc_review);
  return review === undefined ? message : { ...message, doc_review: { ...review, comments } };
}

export function toMessageDto(row: MessageRow): MessageDto {
  const hasThread = row.threadReplies !== undefined && row.threadReplies !== null && row.threadReplies > 0;
  // How many a person's `@all` reached (mentionAll.ts).
  const mentionAll = row.kind === "chat" ? mentionAllOf(row.metadata) : undefined;
  const wakeReturn = wakeReturnOf(row);
  const request = requestDtoOf(row);
  const requestDecision = requestDecisionOf(row);
  const panel = row.kind === "event" ? panelConclusionOf(row.metadata) : undefined;
  return {
    id: row.id,
    conversation_id: row.conversationId,
    conv_seq: row.convSeq,
    sender_id: row.senderId,
    sender_handle: row.senderHandle,
    kind: row.kind,
    content: row.content,
    mentions: row.mentions,
    ...(mentionAll === undefined ? {} : { mentions_all: mentionAll.count }),
    // What a Task reported where it came from names the Task and, when waiting, the question event (tasks/projection.ts).
    ...(row.kind === "projection" && typeof row.metadata.task_ref === "string" ? { task_ref: row.metadata.task_ref } : {}),
    ...(row.kind === "projection" && typeof row.metadata.waiting_event_id === "string"
      ? { waiting_event_id: row.metadata.waiting_event_id }
      : {}),
    ...(isByServer(row.metadata) ? { by_server: true as const } : {}),
    ...(wakeReturn === undefined ? {} : { wake_return: wakeReturn }),
    // The event left where a deleted thread's message was (conversations/threadDelete.ts): nothing is said under it.
    ...(isThreadDeletedMark(row.metadata) ? { thread_deleted: true as const } : {}),
    ...(request === undefined ? {} : { request }),
    ...(requestDecision === undefined ? {} : { request_decision: requestDecision }),
    ...(panel === undefined ? {} : { panel }),
    created_at: row.createdAt.toISOString(),
    ...(!hasThread
      ? {}
      : {
          thread_replies: row.threadReplies,
          ...(row.threadChatReplies === undefined || row.threadChatReplies === null
            ? {}
            : { thread_chat_replies: row.threadChatReplies }),
        }),
  };
}
