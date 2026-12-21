/**
 * How a request to the owner in a message stands (ownerRequests.ts), read when it is read: nothing about it is stored
 * but the request and the decision. Kept apart from ownerRequests.ts so that reading messages (queries.ts) needs
 * nothing of what asking and deciding do.
 */

import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { TASK_WAITING_ACTION_KINDS, type MessageDto, type MessageRequestDto, type TaskWaitingActionKind, type TaskWaitingOption } from "@pier/shared/protocol";

import { messages } from "../db/schema.ts";

/** Where a request keeps what it holds and its buttons: the keys of a Task's asking event (tasks/waitingAction.ts, waitingOptions.ts). */
const WAITING_ACTION_KEY = "waiting_action";
const WAITING_OPTIONS_KEY = "waiting_options";

/** A message's fields these read. */
interface Read {
  readonly kind: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly requestStanding?: RequestStanding | null | undefined;
}

export const REQUEST_FOR_KEY = "request_for";
export const REQUEST_DECISION_KEY = "request_decision";

/** True for a message, as stored, that is a request (`isRequest` for one in hand). */
export const isRequestMessage = (message: { readonly kind: string; readonly metadata: Readonly<Record<string, unknown>> }): boolean =>
  message.kind === "chat" && Object.hasOwn(message.metadata, WAITING_ACTION_KEY);

/** True for a request in scope as `messages` (the partial index `idx_messages_requests` has this predicate). */
export const isRequest: SQL = sql`(${messages.kind} = 'chat' AND ${messages.metadata} ? ${sql.raw(`'${WAITING_ACTION_KEY}'`)})`;

interface RequestColumns {
  readonly id: AnyPgColumn | SQL;
  readonly conversationId: AnyPgColumn | SQL;
  readonly convSeq: AnyPgColumn | SQL;
  readonly senderId: AnyPgColumn | SQL;
}

const ofMessages: RequestColumns = { id: messages.id, conversationId: messages.conversationId, convSeq: messages.convSeq, senderId: messages.senderId };

/** True for the request these columns name while nobody decided it and its asker did not ask again there. */
export function stillWaits(request: RequestColumns = ofMessages): SQL {
  return sql`(NOT EXISTS (SELECT 1 FROM "messages" AS "request_answer"
      WHERE "request_answer"."conversation_id" = ${request.conversationId} AND "request_answer"."conv_seq" > ${request.convSeq}
        AND "request_answer"."kind" = 'event'
        AND "request_answer"."metadata" -> ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} ->> 'request_id' = ${request.id}::text)
    AND NOT EXISTS (SELECT 1 FROM "messages" AS "request_again"
      WHERE "request_again"."conversation_id" = ${request.conversationId} AND "request_again"."conv_seq" > ${request.convSeq}
        AND "request_again"."kind" = 'chat' AND "request_again"."sender_id" = ${request.senderId}
        AND "request_again"."metadata" ? ${sql.raw(`'${WAITING_ACTION_KEY}'`)}))`;
}

/** How a request stands, as `selectMessages` reads it: null on any other message. */
export interface RequestStanding {
  readonly decided: { readonly decision: string; readonly done: boolean | null; readonly by: string; readonly seq: number } | null;
  readonly again: boolean;
}

export const requestStandingSql = sql<RequestStanding | null>`CASE WHEN ${isRequest} THEN json_build_object(
  'decided', (SELECT json_build_object(
      'decision', "request_answer"."metadata" -> ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} ->> 'decision',
      'done', "request_answer"."metadata" -> ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} -> 'done',
      'by', "request_decider"."handle", 'seq', "request_answer"."conv_seq")
    FROM "messages" AS "request_answer" JOIN "actors" AS "request_decider" ON "request_decider"."id" = "request_answer"."sender_id"
    WHERE "request_answer"."conversation_id" = ${messages.conversationId} AND "request_answer"."conv_seq" > ${messages.convSeq}
      AND "request_answer"."kind" = 'event'
      AND "request_answer"."metadata" -> ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} ->> 'request_id' = ${messages.id}::text
    ORDER BY "request_answer"."conv_seq" LIMIT 1),
  'again', EXISTS (SELECT 1 FROM "messages" AS "request_again"
    WHERE "request_again"."conversation_id" = ${messages.conversationId} AND "request_again"."conv_seq" > ${messages.convSeq}
      AND "request_again"."kind" = 'chat' AND "request_again"."sender_id" = ${messages.senderId}
      AND "request_again"."metadata" ? ${sql.raw(`'${WAITING_ACTION_KEY}'`)})
) END`;

/** The request a message is, as the API shows it; undefined for any other message. */
export function requestDtoOf(row: Read): MessageRequestDto | undefined {
  if (row.kind !== "chat" || row.requestStanding === undefined || row.requestStanding === null) return undefined;
  const held = row.metadata[WAITING_ACTION_KEY];
  const kind = typeof held === "object" && held !== null ? (held as { kind?: unknown }).kind : undefined;
  if (!(TASK_WAITING_ACTION_KINDS as readonly unknown[]).includes(kind)) return undefined;
  const options = Array.isArray(row.metadata[WAITING_OPTIONS_KEY]) ? (row.metadata[WAITING_OPTIONS_KEY] as TaskWaitingOption[]) : [];
  const { decided, again } = row.requestStanding;
  if (decided !== null) {
    const decision = decided.decision === "approved" ? "approved" : "declined";
    return {
      kind: kind as TaskWaitingActionKind,
      options,
      state: decision,
      ...(decision === "approved" ? { done: decided.done === true } : {}),
      decided_by: decided.by,
      decision_seq: decided.seq,
    };
  }
  return { kind: kind as TaskWaitingActionKind, options, state: again ? "superseded" : "open" };
}

/** What a decision event says it decides; undefined for any other message. */
export function requestDecisionOf(row: Read): MessageDto["request_decision"] {
  if (row.kind !== "event") return undefined;
  const said = row.metadata[REQUEST_DECISION_KEY];
  if (typeof said !== "object" || said === null) return undefined;
  const { request_id: requestId, decision, done } = said as Record<string, unknown>;
  if (typeof requestId !== "string" || (decision !== "approved" && decision !== "declined")) return undefined;
  return { request_id: requestId, decision, ...(typeof done === "boolean" ? { done } : {}) };
}

