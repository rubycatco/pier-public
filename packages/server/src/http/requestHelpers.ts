/** What the routes of the API share in reading a request: `createApp` (app.ts) and each `serveX` beside it. */

import type { MiddlewareHandler } from "hono";

import {
  MAX_SEEN_MESSAGE_IDS,
  READ_AT_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_PARENT_FROM_SEQ_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type ApiErrorCode,
  type ApiErrorResponse,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import type { SeenCursor } from "../messages/sendMessage.ts";
import { noteErrorCode } from "../slowOperations.ts";

export type Env = { Variables: { actor: Actor } };

/** Preserve the authorization response before reading or validating a request body or query. */
export const beforeParsing = (check: (actor: Actor) => void): MiddlewareHandler<Env> => async (c, next) => {
  check(c.var.actor);
  await next();
};

export function jsonBody(request: { json(): Promise<unknown> }): Promise<unknown> {
  return request.json().catch(() => {
    throw new InvalidRequestError("The request body is not valid JSON.");
  });
}

export function valid<T>(parsed: { ok: true; value: T } | { ok: false; message: string }): T {
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  return parsed.value;
}

/** Every error body the app builds names its code to the request's log line here. */
export function errorBody(code: ApiErrorCode, message: string): ApiErrorResponse {
  noteErrorCode(code);
  return { error: { code, message } };
}

/** Reads the freshness cursor headers. Neither header present means the sender states no cursor. */
export function parseSeenCursor(upToSeq: string | undefined, messageIds: string | undefined): SeenCursor | undefined {
  if (upToSeq === undefined && messageIds === undefined) return undefined;
  if (upToSeq === undefined || !/^\d{1,15}$/.test(upToSeq)) {
    throw new InvalidRequestError(`${SEEN_UP_TO_SEQ_HEADER} must be a non-negative integer.`);
  }

  const ids = messageIds === undefined || messageIds.trim() === "" ? [] : messageIds.split(",").map((id) => id.trim());
  if (ids.length > MAX_SEEN_MESSAGE_IDS || !ids.every(isUuid)) {
    throw new InvalidRequestError(
      `${SEEN_MESSAGE_IDS_HEADER} must be at most ${MAX_SEEN_MESSAGE_IDS} comma-separated message ids.`,
    );
  }
  return { upToSeq: Number(upToSeq), messageIds: ids };
}

/** Reads when the daemon passed a read on, by its own clock (`READ_AT_HEADER`). Absent: the server's clock dates the read. */
export function parseReadAt(at: string | undefined): Date | undefined {
  if (at === undefined) return undefined;
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(at) ? new Date(at) : undefined;
  if (instant === undefined || Number.isNaN(instant.getTime())) throw new InvalidRequestError(`${READ_AT_HEADER} must be an ISO instant in UTC.`);
  return instant;
}

/** Reads from which message on the sender has seen the conversation its thread is under. Absent: it states nothing. */
export function parseSeenParentFrom(fromSeq: string | undefined): number | undefined {
  if (fromSeq === undefined) return undefined;
  if (!/^\d{1,15}$/.test(fromSeq)) throw new InvalidRequestError(`${SEEN_PARENT_FROM_SEQ_HEADER} must be a non-negative integer.`);
  return Number(fromSeq);
}
