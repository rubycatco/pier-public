import { createHash } from "node:crypto";

/**
 * The mark on the event left where a deleted thread's message was (conversations/threadDelete.ts, T-1493): nothing is
 * said under it again (`ensureThreadForMessage`, `threadRootMessage`), and clients offer no reply
 * (`MessageDto.thread_deleted`).
 */

/** What the event says, after its writer's name. */
export const THREAD_DELETED_TEXT = "deleted a thread";

export const THREAD_DELETED_KEY = "thread_deleted";

export const isThreadDeletedMark = (metadata: Record<string, unknown>): boolean => metadata[THREAD_DELETED_KEY] === true;

/** Why nothing can be said under `target`, a message whose thread the owner deleted. */
export const threadDeletedText = (target: string): string =>
  `The thread under ${target} was deleted, and nothing can be said under that message again. Write in its conversation instead.`;

/**
 * The idempotency key the event keeps for the send that wrote the message it replaces, when that send had one: a retry
 * of it, its answer lost, is told the message was deleted instead of saying it again (`sendMessage`). Only a digest:
 * the event names neither the message's writer nor their key.
 */
export const deletedAttemptKey = (senderId: string, idempotencyKey: string): string =>
  `deleted:${createHash("sha256").update(`${senderId}\n${idempotencyKey}`).digest("hex")}`;

/** Why a retry of a send whose message was deleted with its thread sends nothing. */
export const deletedAttemptText = (target: string): string =>
  `The message this send repeats was deleted with its thread in ${target}, so nothing was sent. To say it again, send it as a new message. Its files may be gone too: attach them again.`;
