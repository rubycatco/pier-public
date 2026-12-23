/**
 * A channel page brings its own reply previews. Live changes and the channel details pane still use the
 * lighter list of threads. Fetch just the changed previews from `/threads?previews=…`, in groups of 50.
 */

import type { MessageDto, TaskDto, TaskReportDto, ThreadReplyPreview, ThreadsResponse } from "@pier/shared/protocol";

import { stillEnded, type KnownTasks } from "./taskReports.ts";

/** A page can arrive after a live refresh or before it. The larger entry count wins either way. */
export function pageThreads(summaries: ThreadsResponse["threads"] | undefined, live?: ThreadsResponse | null) {
  const listed = new Map(live?.threads.map((thread) => [thread.seq, thread]));
  const previews = new Map<number, CachedPreview>();
  for (const summary of summaries ?? []) {
    const { seq } = summary;
    const current = listed.get(seq);
    if (!current || current.replies < summary.replies) listed.set(seq, summary);
    previews.set(seq, { stamp: previewStamp(summary), replies: summary.latest_replies ?? [], report: summary.latest_report });
  }
  return { listed, previews };
}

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
  return `${listed.replies}|${listed.last_reply_at ?? ""}`;
}

export interface CachedPreview {
  readonly stamp: string;
  readonly replies: readonly ThreadReplyPreview[];
  /** The Task that ended after the last of `replies`, if one did. */
  readonly report?: TaskReportDto | undefined;
}

/**
 * The message numbers whose previews to fetch, newest first, in batches of at most `MAX_PREVIEW_BATCH`: of the threads
 * under loaded messages (`loadedThreads`), those that hold anything and whose preview is missing or was fetched against another stamp. `pending`
 * holds `seq|stamp` keys already being fetched.
 */
export function previewBatches(
  threads: ReadonlyMap<number, ListedThread>,
  cache: ReadonlyMap<number, CachedPreview>,
  pending: ReadonlySet<string> = new Set(),
): readonly (readonly number[])[] {
  const wanted = new Set<number>();
  for (const [seq, thread] of threads) {
    if (thread.replies <= 0) continue;
    const stamp = previewStamp(thread);
    if (cache.get(seq)?.stamp === stamp || pending.has(`${seq}|${stamp}`)) continue;
    wanted.add(seq);
  }
  const ordered = [...wanted].toSorted((a, b) => b - a);
  const batches: number[][] = [];
  for (let at = 0; at < ordered.length; at += MAX_PREVIEW_BATCH) batches.push(ordered.slice(at, at + MAX_PREVIEW_BATCH));
  return batches;
}

/** `preview` without the Task it says ended last, when that Task is at work again (`stillEnded`). */
export function withoutReopened(preview: CachedPreview | undefined, tasks: KnownTasks): CachedPreview | undefined {
  return preview?.report === undefined || stillEnded(preview.report, tasks) ? preview : { ...preview, report: undefined };
}

export interface PreviewLines {
  readonly lines: readonly ThreadReplyPreview[];
  /** Replies not shown, for `N more replies` under an unread thread's lines; 0 under a read one. */
  readonly more: number;
  /** What Tasks reported, under the replies. */
  readonly reports: readonly TaskReportDto[];
}

/**
 * What a reply bar shows under itself. With `reports` to tell (`reportsToShow`), those alone. Otherwise, of a read
 * thread its last word, a reply or the Task that ended after it; of one with unread replies the last three (oldest
 * first), how many more there are, and that Task.
 */
export function previewLines(
  preview: CachedPreview | undefined,
  options: { readonly unread: boolean; readonly chatReplies: number; readonly reports?: readonly TaskReportDto[] | undefined },
): PreviewLines {
  if (options.reports !== undefined && options.reports.length > 0) return { lines: [], more: 0, reports: options.reports };
  const replies = preview?.replies.filter((reply) => reply.text !== "") ?? [];
  const reports = preview?.report === undefined ? [] : [preview.report];
  if (!options.unread) return { lines: reports.length > 0 ? [] : replies.slice(-1), more: 0, reports };
  const lines = replies.slice(-3);
  return { lines, more: replies.length === 0 ? 0 : Math.max(0, options.chatReplies - lines.length), reports };
}

/** Only a lone reply naming its author's one current Task can share that Task's branch. */
export function sharedBranch(
  task: Pick<TaskDto, "assignee" | "ref" | "status"> | undefined,
  preview: PreviewLines,
): "brief" | "preview" | undefined {
  if (!task || task.status !== "in_progress" || preview.reports.length || preview.more || preview.lines.length !== 1) return;
  const reply = preview.lines[0];
  if (!reply || reply.sender_handle !== task.assignee) return;
  const text = reply.text.trim();
  const refs = text.match(/\bT-\d+\b/g);
  if (refs?.length !== 1 || refs[0] !== task.ref) return;
  // A clipped preview ends in an ellipsis. Keep it and anything beyond a simple acknowledgement visible.
  return /^(?:On it in T-\d+\.?|接了，见\s*T-\d+。?)$/.test(text) ? "brief" : "preview";
}
