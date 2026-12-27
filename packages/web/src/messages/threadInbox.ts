/**
 * Threads with unread replies, as `GET /api/inbox?kind=thread` lists them (T-655). The reply bars in a channel, the
 * thread marks beside channels and direct conversations in the sidebar, and the sidebar's Threads entry all read
 * this one list, so the three agree on what is unread and clear together once a thread is read. Which threads count
 * (followed ones, and a mention of the reader in one they have a read cursor for) is the server's to decide.
 */

import type { InboxEntry, InboxGroupSummary } from "@pier/shared/protocol";

import { withMessage } from "../routeHash.ts";
import { hashForTarget, threadOf } from "../routes.ts";

/** The newest unread message in a thread that needs the reader (a mention of them), if one does. */
export const needsMeSeqOf = (entry: Pick<InboxEntry, "needs_me" | "needs_me_message">): number | undefined =>
  entry.needs_me === true ? entry.needs_me_message?.seq : undefined;

/**
 * Where an unread thread opens from the Threads page, by its row or by the foot of the one read before it (T-1213): at
 * the message that needs the reader when one does (`needsMeSeqOf`), else as a thread opens.
 */
export const unreadThreadHref = (target: string, needsMeSeq: number | undefined): string => withMessage(hashForTarget(target), needsMeSeq);

const isUnread = (entry: Pick<InboxEntry, "unread" | "unread_capped">): boolean => entry.unread > 0 || entry.unread_capped;

const timeOf = (iso: string | null | undefined): number => {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
};

/** The order to read them in (T-1193): those that mention the reader first, then the one with the latest reply. */
export function byReadingOrder<Item extends { readonly mentioned: boolean; readonly lastChatAt: string | null; readonly target: string }>(a: Item, b: Item): number {
  return Number(b.mentioned) - Number(a.mentioned) || timeOf(b.lastChatAt) - timeOf(a.lastChatAt) || a.target.localeCompare(b.target);
}

/** The threads with unread replies, each once (by conversation id), the one with the latest reply first. */
export function unreadThreadEntries(entries: readonly InboxEntry[] | undefined): readonly InboxEntry[] {
  if (entries === undefined) return [];
  const byId = new Map<string, InboxEntry>();
  for (const entry of entries) {
    if (entry.conversation.kind !== "thread" || !isUnread(entry)) continue;
    const seen = byId.get(entry.conversation.id);
    if (seen === undefined || timeOf(entry.last_chat_at) > timeOf(seen.last_chat_at)) byId.set(entry.conversation.id, entry);
  }
  return [...byId.values()].toSorted(
    (a, b) => timeOf(b.last_chat_at) - timeOf(a.last_chat_at) || a.conversation.target.localeCompare(b.conversation.target),
  );
}

/** How many threads have unread replies, and whether one of them mentions the reader. */
export interface ThreadUnreadMark {
  readonly threads: number;
  readonly mentioned: boolean;
}

const addTo = (mark: ThreadUnreadMark | undefined, entry: InboxEntry): ThreadUnreadMark => ({
  threads: (mark?.threads ?? 0) + 1,
  mentioned: (mark?.mentioned ?? false) || entry.mentioned,
});

/**
 * For each channel or direct conversation (`#general`, `@keel`), its threads with unread replies, leaving out the thread
 * open now (`openTarget`, such as `#general:12`) so the mark does not flash while that thread is marked read.
 * Threads of an archived channel, addressed by id, belong to no sidebar row and are left out.
 */
export function threadUnreadByParent(
  entries: readonly InboxEntry[] | undefined,
  openTarget?: string | undefined,
): ReadonlyMap<string, ThreadUnreadMark> {
  const result = new Map<string, ThreadUnreadMark>();
  for (const entry of unreadThreadEntries(entries)) {
    if (entry.conversation.target === openTarget) continue;
    const parent = threadOf(entry.conversation.target)?.channel;
    if (parent === undefined) continue;
    result.set(parent, addTo(result.get(parent), entry));
  }
  return result;
}

/** What the Threads entry counts: threads with unread replies, and Docs with something for the reader (T-2172). */
export interface ThreadsEntryMark extends ThreadUnreadMark {
  readonly docs: number;
  /** The server stopped counting the Docs. */
  readonly capped: boolean;
}

/**
 * The sidebar's Threads entry: every thread with unread replies, the open one left out, and the Docs with something for
 * the reader, each once, as the inbox's summary counts them (`docs.needs_me`: none put off); undefined when none.
 */
export function threadsEntryMark(
  entries: readonly InboxEntry[] | undefined,
  openTarget?: string | undefined,
  docs?: Pick<InboxGroupSummary, "needs_me" | "needs_me_capped"> | undefined,
): ThreadsEntryMark | undefined {
  const forMe = docs?.needs_me ?? 0;
  let mark: ThreadUnreadMark | undefined = forMe === 0 ? undefined : { threads: 0, mentioned: false };
  for (const entry of unreadThreadEntries(entries)) {
    if (entry.conversation.target !== openTarget) mark = addTo(mark, entry);
  }
  return mark && { ...mark, docs: forMe, capped: docs?.needs_me_capped === true };
}

/** The Threads entry's number: red when a thread mentions the reader, and for any Doc, which is there for being for them. */
export const threadsEntryUnread = ({ threads, docs, capped, mentioned }: ThreadsEntryMark) => ({
  count: threads + docs,
  capped,
  mentioned: mentioned || docs > 0,
});

/** The unread threads under one channel or direct conversation (`parent`), by the `conv_seq` of the message each is under. */
export function threadInboxBySeq(
  entries: readonly InboxEntry[] | undefined,
  parent: string | undefined,
): ReadonlyMap<number, InboxEntry> {
  const result = new Map<number, InboxEntry>();
  if (parent === undefined) return result;
  for (const entry of unreadThreadEntries(entries)) {
    const parsed = threadOf(entry.conversation.target);
    if (parsed?.channel === parent) result.set(parsed.seq, entry);
  }
  return result;
}

/** What the Threads entry says to a screen reader: `2 threads have new replies, 1 Doc has something for you`. */
export function describeThreadsEntryMark(mark: ThreadsEntryMark): string {
  const docs = `${mark.docs}${mark.capped ? " or more" : ""} ${mark.docs === 1 && !mark.capped ? "Doc has" : "Docs have"} something for you`;
  return [...(mark.threads === 0 ? [] : [describeThreadUnreadMark(mark)]), ...(mark.docs === 0 ? [] : [docs])].join(", ");
}

/** A sentence for a thread mark's tooltip and screen readers. */
export function describeThreadUnreadMark(mark: ThreadUnreadMark): string {
  const threads = mark.threads === 1 ? "1 thread has" : `${mark.threads} threads have`;
  return `${threads} new replies${mark.mentioned ? ", one mentions you" : ""}`;
}
