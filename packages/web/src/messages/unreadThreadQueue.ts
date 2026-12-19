/**
 * A channel's unread threads as one queue to read through (T-1193): the list the channel's top bar opens, the
 * "next unread thread" a thread offers at its foot, and what both say to a screen reader. The threads come from
 * the thread inbox (`threadInbox.ts`), so the queue empties as each thread is read, wherever it was read.
 */

import type { InboxEntry } from "@pier/shared/protocol";

import { threadOf } from "../routes.ts";
import { needsMeSeqOf, unreadThreadEntries } from "./threadInbox.ts";

export interface UnreadThread {
  /** The `conv_seq` of the message the thread is under. */
  readonly seq: number;
  /** `#general:12` or `@keel:4`. */
  readonly target: string;
  /** What the message it is under says, in one line; undefined when it has no text. */
  readonly topic: string | undefined;
  /** The newest message in the thread, in one line. */
  readonly latest: { readonly sender: string; readonly text: string } | undefined;
  readonly unread: number;
  readonly capped: boolean;
  readonly mentioned: boolean;
  /** The newest unread message that needs the reader, which the Threads page opens the thread at (`unreadThreadHref`). */
  readonly needsMeSeq: number | undefined;
  readonly lastChatAt: string | null;
}

const oneLine = (text: string | undefined): string | undefined => {
  const line = text?.replace(/\s+/g, " ").trim();
  return line === undefined || line === "" ? undefined : line;
};

function toUnreadThread(entry: InboxEntry, seq: number): UnreadThread {
  const latest = entry.last_message;
  const latestText = oneLine(latest?.text);
  return {
    seq,
    target: entry.conversation.target,
    topic: oneLine(entry.topic),
    latest: latest === undefined || latestText === undefined ? undefined : { sender: latest.sender_handle, text: latestText },
    unread: entry.unread,
    capped: entry.unread_capped,
    mentioned: entry.mentioned,
    needsMeSeq: needsMeSeqOf(entry),
    lastChatAt: entry.last_chat_at,
  };
}

/** Those that mention the reader first, then the one with the latest reply (the order `unreadThreadEntries` gives). */
const mentionsFirst = (queue: readonly UnreadThread[]): readonly UnreadThread[] =>
  // A stable sort keeps the latest reply first among the mentioned and among the rest.
  queue.toSorted((a, b) => Number(b.mentioned) - Number(a.mentioned));

/**
 * The unread threads under `parent` (`#general`, `@keel`) in the order to read them: those that mention the reader
 * first, then the one with the latest reply. `leaveOut` is the thread open now, which is being read.
 */
export function unreadThreadQueue(
  entries: readonly InboxEntry[] | undefined,
  parent: string | undefined,
  leaveOut?: number | undefined,
): readonly UnreadThread[] {
  if (parent === undefined) return [];
  const queue: UnreadThread[] = [];
  for (const entry of unreadThreadEntries(entries)) {
    const where = threadOf(entry.conversation.target);
    if (where?.channel === parent && where.seq !== leaveOut) queue.push(toUnreadThread(entry, where.seq));
  }
  return mentionsFirst(queue);
}

/**
 * Every unread thread, wherever it is, in the same order: what a thread opened from the Threads page offers next
 * (T-1213). `leaveOut` is the target of the thread open now.
 */
export function unreadThreadsEverywhere(
  entries: readonly InboxEntry[] | undefined,
  leaveOut?: string | undefined,
): readonly UnreadThread[] {
  const queue: UnreadThread[] = [];
  for (const entry of unreadThreadEntries(entries)) {
    const where = threadOf(entry.conversation.target);
    if (where !== undefined && entry.conversation.target !== leaveOut) queue.push(toUnreadThread(entry, where.seq));
  }
  return mentionsFirst(queue);
}

/** What the top bar's control says about the queue; undefined when nothing is unread. */
export interface UnreadThreadsSummary {
  readonly count: number;
  readonly mentioned: boolean;
  /** For screen readers and the tooltip: `3 unread threads in #general, 1 mentions you`. */
  readonly label: string;
}

export function summarizeUnreadThreads(queue: readonly UnreadThread[], parent: string): UnreadThreadsSummary | undefined {
  if (queue.length === 0) return undefined;
  const mentions = queue.filter((thread) => thread.mentioned).length;
  const threads = queue.length === 1 ? "1 unread thread" : `${queue.length} unread threads`;
  const mentioning = mentions === 0 ? "" : `, ${mentions} ${mentions === 1 ? "mentions" : "mention"} you`;
  return { count: queue.length, mentioned: mentions > 0, label: `${threads} in ${parent}${mentioning}` };
}

const describeUnread = (thread: Pick<UnreadThread, "unread" | "capped">): string => `${thread.unread}${thread.capped ? "+" : ""} new`;

/** A row of the list, for a screen reader: `#general:12, 2 new, mentions you: Why did the backup take 40 minutes?` */
export function describeUnreadThread(thread: UnreadThread): string {
  const about = thread.topic ?? thread.latest?.text;
  return `${thread.target}, ${describeUnread(thread)}${thread.mentioned ? ", mentions you" : ""}${about === undefined ? "" : `: ${about}`}`;
}

/**
 * What the foot of an open thread offers once it is read: the next unread thread of the same channel and how many
 * are left after this one, or that this was the last. Nothing while the open thread is still unread by the usual
 * rule (its newest messages not yet seen), so nothing says "done" over messages not read yet and reading on does not
 * skip back and forth between half-read threads (T-1193:10). Nothing either for a thread that was already read when
 * it was opened, which is looked up rather than read through.
 */
export type ReadThroughStep =
  | { readonly kind: "next"; readonly next: UnreadThread; readonly left: number }
  | { readonly kind: "done" };

export function readThroughStep(
  others: readonly UnreadThread[],
  open: { readonly wasUnread: boolean; readonly isUnread: boolean | undefined },
): ReadThroughStep | undefined {
  if (!open.wasUnread || open.isUnread !== false) return undefined;
  const next = others[0];
  return next === undefined ? { kind: "done" } : { kind: "next", next, left: others.length };
}

/**
 * Whether the thread whose conversation is `threadId` has unread messages for the reader; undefined while the thread
 * inbox or the thread's id is not known yet. By id, not by `#channel:seq`: a thread opened by its immutable
 * `<parent id>:<seq>` link knows its id before its channel's name (Codex on f643648).
 */
export function isUnreadThread(entries: readonly InboxEntry[] | undefined, threadId: string | undefined): boolean | undefined {
  if (entries === undefined || threadId === undefined) return undefined;
  return unreadThreadEntries(entries).some((entry) => entry.conversation.id === threadId);
}
