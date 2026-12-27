/**
 * The Threads page (T-1213): every thread with unread replies, wherever it is, in the order to read them, and what
 * each row says about it at a glance (where it is, whether it mentions the reader, who is at work in it). The Docs with
 * something unread for the reader are listed among them, each opening at that comment or message (T-2172). The threads
 * come from the thread inbox (`threadInbox.ts`), as the sidebar's mark and a channel's unread threads do, so all three
 * agree on what is unread; a thread opened from the page offers the next one in the same order (`unreadThreadQueue.ts`).
 * Its All (T-1241) lists every thread the reader follows, read ones too, the latest first (`allThreadsPage`).
 */

import {
  isRunAtWork,
  MAX_ORIGIN_MESSAGES_QUERIED,
  type InboxEntry,
  type InboxResponse,
  type RunDto,
  type TaskDto,
  type TaskReportDto,
} from "@pier/shared/protocol";

import type { DocForMe } from "../docs/docsForMe.ts";
import { threadOf } from "../routes.ts";
import { joinReports, reportsNow, type ReadReports } from "./taskReports.ts";
import { oneLineTopic } from "./threadTopic.ts";
import { byReadingOrder, needsMeSeqOf, unreadThreadEntries, unreadThreadHref } from "./threadInbox.ts";

interface ListedItem {
  /** The conversation's id: the thread's, or the Doc's own. */
  readonly id: string;
  /** What the inbox said of it, for reading a thread's Task reports where it is listed (`useReadReports`). */
  readonly entry: InboxEntry;
  /** `#general:12`, `D-12`. */
  readonly target: string;
  /** Where its row opens it: at what needs the reader, if anything does. */
  readonly href: string;
  /** What the message a thread is under says, on one line, links shortened, or a Doc's title; undefined when there is no text. */
  readonly topic: string | undefined;
  /** The newest message in a thread, on one line, when it is something said (not a Task's report); for a Doc, what is for the reader. */
  readonly latest: { readonly sender: string; readonly text: string } | undefined;
  readonly unread: number;
  readonly capped: boolean;
  readonly mentioned: boolean;
  readonly lastChatAt: string | null;
  /** When everything unread in a thread is a Task's report: those reports (T-1051). */
  readonly reports: readonly TaskReportDto[] | undefined;
  /** Read during this visit: kept in its place, as read, until the page is opened again. */
  readonly readHere?: true | undefined;
}

/** A thread on the page as the thread inbox gave it, kept in its place during the visit (`threadsForVisit`). */
export interface ThreadItem extends ListedItem {
  readonly kind: "thread";
  /** The conversation the thread is under: `#general`, `@keel` for one kept from a direct conversation, or an id. */
  readonly parent: string;
  /** The `conv_seq` of the message the thread is under. */
  readonly seq: number;
}

/** A Doc with something unread for the reader (`docsForMe`). */
export interface DocItem extends ListedItem {
  readonly kind: "doc";
  readonly about: DocForMe["about"];
}

export type ThreadsPageItem = ThreadItem | DocItem;

/**
 * Where a thread is: a channel (`general`), a private one, or a direct conversation it was kept from before those
 * lost their threads (T-669), named by the other participant (`@keel`) or, read by the owner, by both of them. What is
 * for the reader in a Doc is in the Doc (`D-12`).
 */
export interface ThreadPlace {
  readonly kind: "channel" | "private" | "direct" | "doc";
  readonly name: string;
}

/** A row of the page: the item with what changes without the thread inbox saying so. */
export type ThreadsPageRow = ThreadsPageItem & {
  readonly place: ThreadPlace;
  /** Handles of the agents at work in it now. */
  readonly working: readonly string[];
};

const oneLine = (text: string | undefined): string | undefined => {
  const line = text?.replace(/\s+/g, " ").trim();
  return line === undefined || line === "" ? undefined : line;
};

/** Agents at work in each conversation, by its id. */
function workingByConversation(runs: readonly RunDto[] | undefined): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  for (const run of runs ?? []) {
    if (!isRunAtWork(run.status) || run.conversation === null) continue;
    const list = result.get(run.conversation.id) ?? [];
    if (!list.includes(run.agent_handle)) list.push(run.agent_handle);
    result.set(run.conversation.id, list);
  }
  return result;
}

/** A thread as the thread inbox or the list of every thread followed gives it; undefined when it is not a thread's. */
function itemOf(entry: InboxEntry): ThreadItem | undefined {
  const where = threadOf(entry.conversation.target);
  if (entry.conversation.kind !== "thread" || where === undefined) return undefined;
  const latest = entry.last_message;
  // A Task's report is said by its row's report line, or by nothing once it no longer holds (`liveThreadsPage`).
  const latestText = latest?.kind === "projection" ? undefined : oneLine(latest?.text);
  return {
    kind: "thread",
    id: entry.conversation.id,
    entry,
    target: entry.conversation.target,
    href: unreadThreadHref(entry.conversation.target, needsMeSeqOf(entry)),
    parent: where.channel,
    seq: where.seq,
    topic: oneLineTopic(entry.topic),
    latest: latest === undefined || latestText === undefined ? undefined : { sender: latest.sender_handle, text: latestText },
    unread: entry.unread,
    capped: entry.unread_capped,
    mentioned: entry.mentioned,
    lastChatAt: entry.last_chat_at,
    reports: entry.task_reports,
  };
}

const docItemOf = ({ kind, id, entry, target, about, href, topic, latest, unread, capped, mentioned, lastChatAt }: DocForMe): DocItem => ({
  kind, id, entry, target, about, href, topic: oneLineTopic(topic), latest, unread, capped, mentioned, lastChatAt, reports: undefined,
});

/**
 * Every thread with unread replies and every Doc with something for the reader, in the order to read them, as a channel's
 * unread threads are ordered (`byReadingOrder`).
 */
export function threadsPageQueue(entries: readonly InboxEntry[] | undefined, docs: readonly DocForMe[] = []): readonly ThreadsPageItem[] {
  const items: readonly ThreadsPageItem[] = [...unreadThreadEntries(entries).flatMap((entry) => itemOf(entry) ?? []), ...docs.map(docItemOf)];
  return items.toSorted(byReadingOrder);
}

/**
 * The page's All (T-1241): every thread the reader follows, read or not, from the pages loaded so far
 * (`GET /api/inbox?include_read=true&kind=thread`), the latest activity first as the server orders them, and no thread
 * put ahead for mentioning the reader. A thread that moved to an earlier page while later ones loaded is listed once,
 * where it is now (the earliest page).
 */
export function allThreadsPage(pages: readonly InboxResponse[] | undefined): readonly ThreadsPageItem[] {
  const seen = new Set<string>();
  const items: ThreadsPageItem[] = [];
  for (const entry of (pages ?? []).flatMap((page) => page.entries)) {
    if (seen.has(entry.conversation.id)) continue;
    const item = itemOf(entry);
    if (item === undefined) continue;
    seen.add(item.id);
    items.push(item);
  }
  return items;
}

/**
 * The threads to show during one visit of the page. What was shown keeps its place: a thread read here stays, as
 * read (`readHere`), so that nothing moves under the reader, and one that turns unread after the page opened is put
 * on top. `shown` is what the previous call returned (empty on opening). When `returnedTarget` is set (returning on a
 * phone from opening that thread on its own page), it is dropped rather than frozen as `readHere` if its read refresh
 * settles just after the list remounts.
 */
export function threadsForVisit(
  shown: readonly ThreadsPageItem[],
  queue: readonly ThreadsPageItem[],
  returnedTarget?: string | undefined,
): readonly ThreadsPageItem[] {
  const unread = new Map(queue.map((item) => [item.id, item]));
  const kept: ThreadsPageItem[] = [];
  for (const item of shown) {
    const now = unread.get(item.id);
    unread.delete(item.id);
    if (now !== undefined) {
      kept.push(now);
      continue;
    }
    if (item.target === returnedTarget && !item.readHere) continue;
    // Read, a thread opens as a thread does; a Doc still at the comment it was about.
    const href = item.kind === "thread" ? unreadThreadHref(item.target, undefined) : item.href;
    kept.push(item.readHere ? item : { ...item, href, readHere: true, unread: 0, capped: false, mentioned: false });
  }
  return [...unread.values(), ...kept];
}

/** What the page knows besides the thread inbox, to show each thread as it stands now. */
export interface ThreadsPageNow {
  readonly runs: readonly RunDto[] | undefined;
  /** The private channels' targets (`#ops`), from the channel list: the thread inbox does not say. */
  readonly privateChannels: ReadonlySet<string>;
  /** The Tasks the page knows of, by `T-n`, to tell a report that no longer holds (`reportsNow`). */
  readonly tasks: Parameters<typeof reportsNow>[1];
  /** The reports read where they are listed during this visit, by thread id (`useReadReports`). */
  readonly read?: ReadonlyMap<string, ReadReports> | undefined;
}

function placeOf(item: ThreadsPageItem, privateChannels: ReadonlySet<string>): ThreadPlace {
  if (item.kind === "doc") return { kind: "doc", name: item.target };
  const { parent } = item;
  if (parent.startsWith("#")) return { kind: privateChannels.has(parent) ? "private" : "channel", name: parent.slice(1) };
  if (parent.startsWith("@")) return { kind: "direct", name: parent };
  const between = item.entry.conversation.between;
  return between === undefined ? { kind: "channel", name: parent } : { kind: "direct", name: between.map((handle) => `@${handle}`).join(" and ") };
}

/**
 * `items` as they stand now: where each is and who is at work in it. Its reports are those read here during the visit
 * (`now.read`), which the thread inbox no longer gives, then the unread ones, as Activity shows them (`reportsToShow`),
 * so a row does not lose a report while it is read. Those read, and all in a row read during the visit, are told as
 * their Tasks stand now (`reportsNow`): a Task at work again, or a question answered or approval given elsewhere,
 * posts nothing in the thread, so the row would otherwise go on saying it is done or asking.
 */
export function liveThreadsPage(items: readonly ThreadsPageItem[], now: ThreadsPageNow): readonly ThreadsPageRow[] {
  const working = workingByConversation(now.runs);
  return items.map((item) => {
    const readHere = reportsNow(now.read?.get(item.id)?.reports ?? [], now.tasks);
    // A reply unread with them: the row shows it as any unread thread, and the reports wait for the thread to be opened.
    const replyFirst = !item.readHere && item.unread > 0 && item.reports === undefined;
    const unread = item.reports === undefined ? [] : item.readHere ? reportsNow(item.reports, now.tasks) : item.reports;
    const reports = replyFirst ? [] : joinReports(readHere, unread);
    return {
      ...item,
      reports: reports.length === 0 ? undefined : reports,
      place: placeOf(item, now.privateChannels),
      working: working.get(item.id) ?? [],
    };
  });
}

/**
 * The ids of the messages threads are under, in as few requests for the Tasks made from them as the server takes, the
 * same ids in the same requests however the rows were loaded, so that a change to any Task asks again once per request
 * rather than once per row.
 */
export function originRequests(rootIds: readonly string[]): readonly (readonly string[])[] {
  const ids = [...new Set(rootIds)].toSorted();
  const requests: string[][] = [];
  for (let at = 0; at < ids.length; at += MAX_ORIGIN_MESSAGES_QUERIED) requests.push(ids.slice(at, at + MAX_ORIGIN_MESSAGES_QUERIED));
  return requests;
}

/** The Tasks a thread led to: those made from the message it is under (`rootId`), then those reporting in it, each once. */
export function tasksOfThread(
  rootId: string | undefined,
  reports: readonly TaskReportDto[] | undefined,
  tasks: { readonly byOrigin: ReadonlyMap<string, readonly TaskDto[]>; readonly byRef: ReadonlyMap<string, TaskDto> },
): readonly TaskDto[] {
  const result = new Map<string, TaskDto>();
  for (const task of rootId === undefined ? [] : tasks.byOrigin.get(rootId) ?? []) result.set(task.ref.toUpperCase(), task);
  for (const report of reports ?? []) {
    const ref = report.task_ref.toUpperCase();
    const task = tasks.byRef.get(ref);
    if (task !== undefined && !result.has(ref)) result.set(ref, task);
  }
  return [...result.values()];
}

/** What the page's header says: `3 unread · 1 mentions you`, with a comment among them `· 2 for you`; undefined when nothing is unread. */
export function describeThreadsPage(items: readonly ThreadsPageItem[]): string | undefined {
  const unread = items.filter((item) => !item.readHere);
  if (unread.length === 0) return undefined;
  const mentions = unread.filter((item) => item.mentioned).length;
  // A comment for the reader need not mention them: it may only answer theirs.
  const comments = unread.some((item) => item.kind === "doc" && item.about === "comment");
  const what = comments ? "for" : mentions === 1 ? "mentions" : "mention";
  return `${unread.length} unread${mentions === 0 ? "" : ` · ${mentions} ${what} you`}`;
}
