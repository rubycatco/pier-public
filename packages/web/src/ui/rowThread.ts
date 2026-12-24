/**
 * What one message's row shows of the thread under it.
 *
 * `ThreadControls` answers for every thread of a conversation, and is made again whenever anything happens in one of
 * them, an agent starts or stops, or the inbox is read: on a busy server, many times a minute. A row is given only what
 * it shows of its own thread, and is drawn again when that says something else (`sameRow`).
 */

import { createContext } from "react";

import type { InboxEntry, MessageDto, TaskDto } from "@pier/shared/protocol";

import { withoutReopened } from "../messages/threadPreviews.ts";
import type { ThreadReplyCounts, ThreadWorkingSummary } from "../messages/threadSignals.ts";
import type { ThreadSummary } from "./ReplyBar.tsx";
import { sameValue } from "./sameValue.ts";

/** Threads under the messages of a channel: reply counts, unread signals, active Runs, and how to open one. */
export interface ThreadControls {
  readonly reportRefs: readonly string[];
  /** An open channel or DM may also have drafts saved under its name by the offline page. */
  readonly draftParent?: string | undefined;
  counts(message: MessageDto): ThreadReplyCounts;
  inbox?(seq: number): InboxEntry | undefined;
  working?(seq: number): ThreadWorkingSummary | undefined;
  /** The thread's newest repliers and last reply time, when `/threads` says. */
  summary?(seq: number): ThreadSummary | undefined;
  /** The `conv_seq` of the message whose thread is open beside the list, if any. */
  readonly open: number | undefined;
  /** When true (archived channel), existing threads remain readable while starting new threads is suppressed. */
  readonly readOnly?: boolean | undefined;
  /** The fragment URL that opens the thread under `seq`, or undefined when none exists in read-only history. */
  href(seq: number): string | undefined;
  /** Optional shareable fragment URL for "Copy thread link" (immutable `<dmId>:<seq>` for DMs); defaults to `href(seq)`. */
  copyHref?(seq: number): string | undefined;
}

/** The answers of `ThreadControls` for one message. */
export interface RowThread {
  readonly counts: ThreadReplyCounts;
  readonly inbox: InboxEntry | undefined;
  readonly working: ThreadWorkingSummary | undefined;
  /** Without the end of a Task that has been reopened since. */
  readonly summary: ThreadSummary | undefined;
  readonly open: boolean;
  readonly readOnly: boolean;
  readonly href: string | undefined;
  readonly copyHref: string | undefined;
}

type TimelineTasks = ReadonlyMap<string, TaskDto>;

/** Every Task the conversation knows, by reference: for a row's reply bar, which looks up the Tasks that report in it. */
export const TimelineTasksContext = createContext<TimelineTasks>(new Map());

export function rowThread(threads: ThreadControls | undefined, message: MessageDto, tasks: TimelineTasks): RowThread | undefined {
  if (threads === undefined) return undefined;
  const seq = message.conv_seq;
  const summary = threads.summary?.(seq);
  const href = threads.href(seq);
  return {
    counts: threads.counts(message),
    inbox: threads.inbox?.(seq),
    working: threads.working?.(seq),
    summary: summary && { ...summary, preview: withoutReopened(summary.preview, tasks) },
    open: threads.open === seq,
    readOnly: threads.readOnly === true,
    href,
    copyHref: threads.copyHref === undefined ? href : threads.copyHref(seq),
  };
}

/** The props of a row that are made anew for each drawing of the list, and so are compared by what they say. */
interface MadeForRow {
  readonly thread?: RowThread | undefined;
  readonly originTasks?: readonly TaskDto[] | undefined;
}

/** For `memo`: whether a row would show the same again. */
export function sameRow<Props extends MadeForRow>(before: Props, after: Props): boolean {
  const { thread, originTasks, ...rest } = before;
  const { thread: nextThread, originTasks: nextTasks, ...nextRest } = after;
  const keys = Object.keys(rest) as (keyof typeof rest)[];
  return keys.length === Object.keys(nextRest).length &&
    keys.every((key) => Object.is(rest[key], nextRest[key as keyof typeof nextRest])) &&
    sameValue(thread, nextThread) &&
    sameValue(originTasks, nextTasks);
}
