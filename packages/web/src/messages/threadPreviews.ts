/**
 * Reply previews under the messages of a channel or a direct conversation (T-655). `/threads` itself stays light (counts,
 * last reply time, repliers) and is fetched again on any new message anywhere; the previews come from
 * `/threads?previews=<seq>,…` only for the threads under messages that are loaded, at most 50 at a time, and only
 * again for a thread whose count or last reply time has changed since. A message elsewhere costs no preview.
 */

import type { MessageDto, ThreadReplyPreview, ThreadsResponse } from "@pier/shared/protocol";

/** `?previews=` takes at most this many message numbers. */
export const MAX_PREVIEW_BATCH = 50;

export type ListedThread = Pick<ThreadsResponse["threads"][number], "replies" | "chat_replies" | "last_reply_at">;
type LoadedParent = Pick<MessageDto, "conv_seq" | "thread_replies" | "thread_chat_replies">;

/** `/threads` lists at most this many threads, those under the newest messages (`MAX_THREADS_LISTED` on the server). */
export const THREADS_LISTED_CAP = 500;

/**
 * The threads under the loaded messages, by message number, as `/threads` lists them. A thread under a message older
 * than the oldest one a full list reaches is taken from the message's own reply counts (as its reply bar shows them),
 * so it gets a preview too; any other thread waits for `/threads`, so it is not fetched once per source.
 */
export function loadedThreads(
  listed: ReadonlyMap<number, ListedThread>,
  loaded: readonly LoadedParent[],
): ReadonlyMap<number, ListedThread> {
  const threads = new Map<number, ListedThread>();
  const listedFrom = listed.size >= THREADS_LISTED_CAP ? Math.min(...listed.keys()) : 0;
  for (const message of loaded) {
    const unlisted = message.conv_seq < listedFrom && (message.thread_replies ?? 0) > 0;
    const thread = listed.get(message.conv_seq) ?? (unlisted
      ? { replies: message.thread_replies ?? 0, chat_replies: message.thread_chat_replies, last_reply_at: null }
      : undefined);
    if (thread !== undefined) threads.set(message.conv_seq, thread);
  }
  return threads;
}

/** What a thread's preview was fetched against: when it changes, the preview is fetched again. */
export function previewStamp(listed: ListedThread): string {
  return `${listed.chat_replies ?? listed.replies}|${listed.last_reply_at ?? ""}`;
}

export interface CachedPreview {
  readonly stamp: string;
  readonly replies: readonly ThreadReplyPreview[];
}

/**
 * The message numbers whose previews to fetch, newest first, in batches of at most `MAX_PREVIEW_BATCH`: of the threads
 * under loaded messages (`loadedThreads`), those that have `chat` replies and whose preview is missing or was fetched against another stamp. `pending`
 * holds `seq|stamp` keys already being fetched.
 */
export function previewBatches(
  threads: ReadonlyMap<number, ListedThread>,
  cache: ReadonlyMap<number, CachedPreview>,
  pending: ReadonlySet<string> = new Set(),
): readonly (readonly number[])[] {
  const wanted = new Set<number>();
  for (const [seq, thread] of threads) {
    if ((thread.chat_replies ?? 0) <= 0) continue;
    const stamp = previewStamp(thread);
    if (cache.get(seq)?.stamp === stamp || pending.has(`${seq}|${stamp}`)) continue;
    wanted.add(seq);
  }
  const ordered = [...wanted].toSorted((a, b) => b - a);
  const batches: number[][] = [];
  for (let at = 0; at < ordered.length; at += MAX_PREVIEW_BATCH) batches.push(ordered.slice(at, at + MAX_PREVIEW_BATCH));
  return batches;
}

export interface PreviewLines {
  readonly lines: readonly ThreadReplyPreview[];
  /** Replies not shown, for `N more replies` under an unread thread's lines; 0 under a read one. */
  readonly more: number;
}

/**
 * What a reply bar shows under itself: the last reply alone when the thread is read, the last three (oldest first)
 * when it has unread replies, then how many more there are.
 */
export function previewLines(
  preview: CachedPreview | undefined,
  options: { readonly unread: boolean; readonly chatReplies: number },
): PreviewLines {
  const replies = preview?.replies.filter((reply) => reply.text !== "") ?? [];
  if (replies.length === 0) return { lines: [], more: 0 };
  if (!options.unread) return { lines: replies.slice(-1), more: 0 };
  const lines = replies.slice(-3);
  return { lines, more: Math.max(0, options.chatReplies - lines.length) };
}
