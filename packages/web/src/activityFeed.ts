/**
 * Pure presentation, filtering, temporal day-grouping, and keyboard-stepping logic
 * for the `Activity` screen (`#/activity` / `#/inbox`), formatting participated
 * threads, Tasks, and Docs in reverse-chronological order while grading unread
 * updates and items waiting on the signed-in person.
 */

import {
  isRunAtWork,
  summarizeThreadTopic,
  type InboxEntry,
  type InboxLastMessage,
  type InboxNeedsMeMessage,
  type InboxResponse,
  type InboxTaskSummary,
  type RunDto,
  type TaskDto,
  type TaskReportDto,
} from "@pier/shared/protocol";

import type { ActivityRequest } from "./activityRequests.ts";
import { soonestBackFirst, type LaterTarget } from "./later.ts";
import { hasActivityAttention } from "./messages/inboxSummary.ts";
import { reportsToShow, type ReadReports } from "./messages/taskReports.ts";
import { unreadThreadEntries } from "./messages/threadInbox.ts";
import { withMessage } from "./routeHash.ts";
import { hashForConversation, hashForDoc, hashForTarget } from "./routes.ts";
import { statusLabel, waitsOnMe as waitsForViewer } from "./tasks/board.ts";
import { waitLabel } from "./tasks/liveLabels.ts";
import { calendarDayKey, formatDayDivider, formatHourMinute } from "./time.ts";

export const ACTIVITY_PAGE_SIZE = 100;
const MAX_WAITING_PREVIEW_CHARS = 100;

export type ActivityKind = "thread" | "task" | "doc" | "chat";
export type ActivityKindFilter = "all" | Exclude<ActivityKind, "chat">;
export type ActivityChipTone = "signal" | "neutral" | "sea" | "amber" | "emerald";

export interface ActivityChip {
  readonly label: string;
  readonly tone: ActivityChipTone;
  readonly title?: string | undefined;
}

export interface ActivityFilter {
  readonly kind: ActivityKindFilter;
  /** On by default: Activity lists what is new or waits on the reader; turning it off brings back what was read. */
  readonly onlyAttention: boolean;
  /** Only what waits on the reader. */
  readonly onlyRequests?: boolean | undefined;
}

export const DEFAULT_ACTIVITY_FILTER: ActivityFilter = {
  kind: "all",
  onlyAttention: true,
};

/** The message a mention or message row waits on the reader for (`InboxEntry.needs_me_message`, T-585). */
export interface ActivityNeeding {
  /** `@handle`, or `Pier server`. */
  readonly sender: string;
  /** The sender's handle, for the avatar; absent for the server. */
  readonly senderHandle?: string | undefined;
  readonly text: string;
  readonly seq: number;
  readonly at: string;
  /** In a direct conversation or a thread under one: a message to the reader rather than a mention. */
  readonly direct: boolean;
  /** A request in a message, which waits for the reader's decision however read (`InboxResponse.requests`, T-1186). */
  readonly approval?: true | undefined;
  /** How long it has waited, such as `37m` (`buildActivityRows`). */
  readonly age?: string | undefined;
}

export interface ActivityRowView {
  readonly request?: ActivityRequest | undefined;
  /** For a mention or message waiting on the reader: the newest such message, which the row shows and opens at. */
  readonly needing?: ActivityNeeding | undefined;
  /**
   * Waits on the reader's answer, approval or review: pinned above the timeline, read or not, until answered. Put off
   * by the reader (T-687): under Later until `later`, out of what waits on them.
   */
  readonly group?: "requests" | "later" | undefined;
  /** Until when the reader put it off, on a row under Later. */
  readonly later?: string | undefined;
  /** What a Later on this row puts off, as the reader sees it (`later.ts`); on rows that wait on the reader. */
  readonly laterTarget?: LaterTarget | undefined;
  /** A Doc waiting on the reader for a mention in its Discussion, not a comment: the row opens the Discussion. */
  readonly discussion?: true | undefined;
  readonly id: string;
  readonly kind: ActivityKind;
  readonly target: string;
  readonly href: string;
  readonly ref?: string | undefined;
  readonly title: string;
  readonly fullTitle: string;
  readonly locator?: string | undefined;
  readonly isPrivate: boolean;
  readonly chips: readonly ActivityChip[];
  readonly versionLabel?: string | undefined;
  readonly preview?: string | undefined;
  /** Optional speaker prefix (such as `@pick:` or `Pier server`) for typographic contrast in `preview`. */
  readonly previewSender?: string | undefined;
  /** The body for the list. The original inbox text, including the sender, stays in `preview`. */
  readonly previewBody?: string | undefined;
  /** On a thread where only what Tasks reported is new: those lines, shown instead of `preview` (T-1051). */
  readonly reports?: readonly TaskReportDto[] | undefined;
  /** The inbox entry `reports` are unread in, for reading them by their being seen. */
  readonly reportsIn?: InboxEntry | undefined;
  /** Its reports were read here during this visit: the row stays among the unread ones, as read, until it ends. */
  readonly readHere?: true | undefined;
  readonly timestamp: string | null;
  /** Concise `HH:mm` clock time shown inside a dated calendar-day section. */
  readonly timeLabel?: string | undefined;
  readonly workingLabel?: string | undefined;
  readonly unread?:
    | {
        readonly count: number;
        readonly capped: boolean;
        readonly mentioned: boolean;
      }
    | undefined;
  readonly waitsOnMe: boolean;
  readonly needsMyAction: boolean;
  readonly highlighted: boolean;
  readonly selected: boolean;
}

export interface ActivityDayGroup {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly ActivityRowView[];
}

export interface ActivitySummaryCounts {
  readonly total: number;
  readonly attention: number;
  readonly actionable: number;
}

/**
 * Concatenates paginated `GET /api/inbox?include_read=true` responses while keeping
 * only `thread`, `task`, and `doc` entries and deduplicating across page boundaries
 * by immutable `conversation.id`.
 */
export function flattenActivityPages(pages: readonly InboxResponse[]): readonly InboxEntry[] {
  const seen = new Set<string>();
  const result: InboxEntry[] = [];
  for (const page of pages) {
    for (const entry of page.entries) {
      const kind = entry.conversation.kind;
      if (kind !== "thread" && kind !== "task" && kind !== "doc") continue;
      if (seen.has(entry.conversation.id)) continue;
      seen.add(entry.conversation.id);
      result.push(entry);
    }
  }
  return result;
}

/**
 * A request can be older than every loaded page. Only fill gaps, so a loaded workroom keeps its real
 * unread counts, mention and latest message, even if a refresh of the waiting list is still in flight.
 */
export function activityWithRequests(
  entries: readonly InboxEntry[],
  waiting: readonly (InboxTaskSummary & Pick<TaskDto, "ref" | "workroom_conversation_id" | "waiting_since" | "updated_at" | "home" | "waiting_later_until">)[],
  myHandle: string,
  inbox: readonly InboxEntry[] = [],
  unreadDocs: readonly InboxEntry[] = [],
): readonly InboxEntry[] {
  const unread = new Map(inbox.map((entry) => [entry.conversation.id, entry]));
  const seen = new Set(entries.map((entry) => entry.conversation.id));
  const extra: InboxEntry[] = [];
  for (const task of waiting) {
    const id = task.workroom_conversation_id;
    if (seen.has(id) || !waitsForViewer(task, myHandle)) continue;
    seen.add(id);
    const badge = unread.get(id);
    extra.push({
      conversation: { id, kind: "task", name: null, target: task.ref },
      task,
      home: task.home?.target,
      private: task.home?.kind === "private",
      last_activity_at: task.waiting_since ?? task.updated_at,
      last_chat_at: null,
      // The Task query has no read state. Only show a badge when the inbox reports one.
      unread: badge?.unread ?? 0,
      unread_capped: badge?.unread_capped ?? false,
      mentioned: badge?.mentioned ?? false,
      ...(task.waiting_later_until == null ? {} : { later_until: task.waiting_later_until }),
    });
  }
  for (const doc of unreadDocs) {
    if (!doc.doc?.needs_me || seen.has(doc.conversation.id)) continue;
    seen.add(doc.conversation.id);
    extra.push(doc);
  }
  // The history pages hold no channels or direct conversations: a mention or a direct message waiting on the reader
  // comes from the unread inbox, once per conversation.
  for (const entry of inbox) {
    if (entry.needs_me !== true || seen.has(entry.conversation.id)) continue;
    seen.add(entry.conversation.id);
    extra.push(entry);
  }
  return [...entries, ...extra];
}

/**
 * True for a row waiting on the reader for a mention or a message, shown apart from the questions and the Doc
 * comments for them (T-585). A Task waiting on their answer is a question even when a mention of them is unread in it;
 * a Doc with a comment for them is the comment's row even when its Discussion mentions them too.
 */
export function isMentionRequest(row: ActivityRowView): boolean {
  return row.group === "requests" && !isQuestion(row) && !(row.kind === "doc" && row.discussion !== true);
}

const isQuestion = (row: ActivityRowView): boolean => row.request !== undefined || row.waitsOnMe;

/** Questions first, then Doc comments, then mentions and messages: a question holds up an agent. */
function requestRank(row: ActivityRowView): number {
  return isQuestion(row) ? 0 : isMentionRequest(row) ? 2 : 1;
}

/** True for a request its agent asked as urgent (T-699). */
export const isUrgentRequest = (row: Pick<ActivityRowView, "request">): boolean => (row.request?.urgent ?? null) !== null;

/** Oldest first within a rank, undated last. An edit time is not the age of a review. */
function requestStart(row: ActivityRowView): number {
  const at = Date.parse((row.request !== undefined ? row.request.since : row.needing?.at ?? (row.kind === "doc" ? null : row.timestamp)) ?? "");
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

/** Undated rows go last. */
function rowTime(row: ActivityRowView): number {
  const at = Date.parse(row.timestamp ?? "");
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

/**
 * What waits on the reader comes first: what its agent asked as urgent (T-699), then questions before Doc comments
 * before mentions and messages, each the oldest on top; then what they put off (Later), the soonest back first;
 * everything else follows newest first, by day.
 * A Task's status does not place it: the Board answers where each Task stands (T-547). This order also drives
 * keyboard navigation.
 */
export function groupActivityRows(rows: readonly ActivityRowView[], now: Date, timeZone?: string): readonly ActivityDayGroup[] {
  const requests = rows
    .filter((row) => row.group === "requests")
    .toSorted((a, b) => Number(isUrgentRequest(b)) - Number(isUrgentRequest(a)) || requestRank(a) - requestRank(b) || requestStart(a) - requestStart(b));
  const later = soonestBackFirst(rows.filter((row) => row.group === "later"), (row) => row.later);
  const timeline = rows.filter((row) => row.group === undefined).toSorted((a, b) => rowTime(b) - rowTime(a));
  return [
    ...(requests.length > 0 ? [{ key: "requests", label: "Waiting on you", rows: requests }] : []),
    ...(later.length > 0 ? [{ key: "later", label: "Later", rows: later }] : []),
    ...groupActivityRowsByDay(timeline, now, timeZone),
  ];
}

/**
 * Maps `conversation.id` to an accessible live-work description for `starting` / `running` Runs.
 */
export function activeRunsByConversationId(runs: readonly RunDto[]): ReadonlyMap<string, string> {
  const handlesById = new Map<string, string[]>();
  for (const run of runs) {
    if (!isRunAtWork(run.status) || run.conversation === null) continue;
    const list = handlesById.get(run.conversation.id) ?? [];
    if (!list.includes(run.agent_handle)) list.push(run.agent_handle);
    handlesById.set(run.conversation.id, list);
  }
  const result = new Map<string, string>();
  for (const [id, handles] of handlesById) {
    result.set(id, `${handles.map((handle) => `@${handle}`).join(", ")} ${handles.length === 1 ? "is" : "are"} working`);
  }
  return result;
}

interface FormattedPreview {
  readonly preview: string;
  readonly previewSender?: string | undefined;
  readonly previewBody: string;
}

/** Inbox previews can end mid-path. Only report a cleanup outcome when the event actually says it. */
function taskEventPreview(text: string, task: InboxTaskSummary): string {
  if (/^the worktree at .+ was removed; its branch /.test(text)) return "Worktree removed.";
  const kept = /^the worktree at .+ was left in place(?: because (.+)|…)$/.exec(text);
  if (kept) return kept[1] ? `Worktree kept · ${kept[1]}` : "Worktree kept…";
  if (task.status === "done") {
    // The status already says Done. Keep the PR or result that follows, including any warning.
    return text.replace(/^(?:in progress|waiting) → done; (merged|result): (?=.)/, (_, field) => field === "merged" ? "Merged " : "");
  }
  return text;
}

function formatLastMessage(lastMessage: InboxLastMessage | undefined, task?: InboxTaskSummary): FormattedPreview | undefined {
  if (lastMessage === undefined) return undefined;
  const text = lastMessage.text.trim();
  if (text === "") return undefined;
  if (lastMessage.kind === "projection") return { preview: text, previewBody: text };
  const sender = lastMessage.by_server === true ? "Pier server" : `@${lastMessage.sender_handle}`;
  const event = lastMessage.kind === "event";
  const previewSender = event ? sender : `${sender}:`;
  const previewBody = event
    ? task ? taskEventPreview(text, task) : text
    : text.replace(/^TL;DR:\s+(?=.)/i, "");
  return { preview: `${previewSender} ${text}`, previewSender, previewBody };
}

/** A single worker can also be the last speaker. Keep the byline if anyone else could have written the preview. */
export function activityByline(row: ActivityRowView): string | undefined {
  const by = row.previewSender?.replace(/:$/, "");
  return by?.startsWith("@") && row.workingLabel === `${by} is working` ? undefined : by;
}

function needingOf(message: InboxNeedsMeMessage | undefined, target: string): ActivityNeeding | undefined {
  if (message === undefined) return undefined;
  const text = message.text.trim();
  if (text === "") return undefined;
  return {
    sender: message.by_server === true ? "Pier server" : `@${message.sender_handle}`,
    senderHandle: message.by_server === true ? undefined : message.sender_handle,
    text,
    seq: message.seq,
    at: message.created_at,
    direct: target.startsWith("@"),
  };
}

/** The row's own fields for a message waiting on the reader: it shows that message and opens at it. */
function needingFields(needing: ActivityNeeding | undefined, base: string): Partial<ActivityRowView> {
  if (needing === undefined) return {};
  return {
    needing,
    href: withMessage(base, needing.seq),
    preview: `${needing.sender}: ${needing.text}`,
    previewSender: `${needing.sender}:`,
    previewBody: needing.text,
  };
}

function formatRowTimeLabel(timestamp: string | null, timeZone?: string): string | undefined {
  if (timestamp === null) return undefined;
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return formatHourMinute(timestamp, timeZone);
}

export interface DescribeActivityRowOptions {
  readonly myHandle: string;
  readonly workingByConversationId: ReadonlyMap<string, string>;
  readonly openTaskRef?: string | undefined;
  readonly timeZone?: string | undefined;
}

/**
 * Formats one `InboxEntry` (`thread`, `task`, or `doc`) for the `Activity` list. What waits on the reader can be put
 * off (T-687): while it is, the row is under Later, not what waits on them, and it is listed whether read or not.
 */
export function describeActivityRow(entry: InboxEntry, options: DescribeActivityRowOptions): ActivityRowView {
  const row = describeEntry(entry, options);
  if (row.group !== "requests") return row;
  const task = entry.task;
  const laterTarget: LaterTarget = {
    conversationId: entry.conversation.id,
    waitingEventId: task !== undefined && "waiting_event_id" in task ? (task as Pick<TaskDto, "waiting_event_id">).waiting_event_id : undefined,
    seq: entry.needs_me_message?.seq,
  };
  return entry.later_until === undefined ? { ...row, laterTarget } : putOff(row, entry.later_until, laterTarget);
}

/** The row of an item the reader put off until `until`: under Later, highlighted only for what is unread in it. */
export function putOff(row: ActivityRowView, until: string, laterTarget: LaterTarget): ActivityRowView {
  return { ...row, group: "later", later: until, laterTarget, needsMyAction: false, highlighted: row.unread !== undefined };
}

function describeEntry(entry: InboxEntry, options: DescribeActivityRowOptions): ActivityRowView {
  const { conversation } = entry;
  const kind: ActivityKind =
    conversation.kind === "task" || conversation.kind === "doc" || conversation.kind === "thread" ? conversation.kind : "chat";
  const target = conversation.target;
  const selected =
    kind === "task" && options.openTaskRef !== undefined && target.toUpperCase() === options.openTaskRef.toUpperCase();
  const unread =
    selected || entry.unread <= 0
      ? undefined
      : {
          count: entry.unread,
          capped: entry.unread_capped,
          mentioned: entry.mentioned,
        };
  const workingLabel = options.workingByConversationId.get(conversation.id);
  const timestamp = entry.last_activity_at ?? entry.last_chat_at;
  const timeLabel = formatRowTimeLabel(timestamp, options.timeZone);
  const isPrivate = entry.private === true;

  if (kind === "thread" || kind === "chat") {
    const topic = entry.topic?.trim();
    const hasTopic = topic !== undefined && topic !== "";
    const shortTarget = target.startsWith("#") ? target.slice(1) : target;
    const title = hasTopic ? topic : shortTarget;
    const fullTitle = hasTopic ? `${target} — ${topic}` : target;
    const formatted = formatLastMessage(entry.last_message);
    // A mention of the reader, or a direct message to them (docs/DESIGN.md §4.7): what a push rings for.
    const needsMyAction = entry.needs_me === true;
    const highlighted = unread !== undefined || needsMyAction;
    return {
      id: conversation.id,
      kind,
      group: needsMyAction ? "requests" : undefined,
      target,
      href: hashForTarget(target),
      title,
      fullTitle,
      locator: hasTopic ? target : undefined,
      isPrivate,
      chips: [],
      ...formatted,
      timestamp,
      timeLabel,
      workingLabel,
      unread,
      waitsOnMe: false,
      needsMyAction,
      highlighted,
      selected: false,
      ...(entry.task_reports === undefined ? {} : { reports: entry.task_reports, reportsIn: entry }),
      ...(needsMyAction ? needingFields(needingOf(entry.needs_me_message, target), hashForTarget(target)) : {}),
    };
  }

  if (kind === "task") {
    const task = entry.task;
    const title = task?.title ?? target;
    const waitsOnMe = task !== undefined && waitsForViewer(task, options.myHandle);
    const chips: ActivityChip[] = [];
    if (task?.status === "waiting") chips.push({ label: waitLabel(task, waitsOnMe), tone: waitsOnMe ? "signal" : "sea" });
    else if (task && task.status !== "in_progress") chips.push({ label: statusLabel(task), tone: task.status === "done" ? "emerald" : "neutral" });
    const waitingPreview =
      task?.status === "waiting" && task.waiting_note !== null
        ? summarizeThreadTopic(task.waiting_note, MAX_WAITING_PREVIEW_CHARS)
        : undefined;
    const formatted =
      waitingPreview !== undefined && waitingPreview !== ""
        ? { preview: waitingPreview, previewSender: undefined, previewBody: waitingPreview }
        : formatLastMessage(entry.last_message, task);
    // Waiting on the reader, or an unread mention of them in its workroom.
    const needsMyAction = waitsOnMe || entry.needs_me === true;
    const highlighted = unread !== undefined || needsMyAction;
    // A question it waits on outranks a mention in it: the row stays the question's (T-585).
    const mention = !waitsOnMe && entry.needs_me === true ? needingOf(entry.needs_me_message, target) : undefined;
    return {
      id: conversation.id,
      kind: "task",
      group: needsMyAction ? "requests" : undefined,
      target,
      href: hashForConversation(conversation),
      ref: target,
      title,
      fullTitle: `${target} — ${title}`,
      locator: entry.home ?? undefined,
      isPrivate,
      chips,
      ...formatted,
      timestamp,
      timeLabel,
      workingLabel,
      unread,
      waitsOnMe,
      needsMyAction,
      highlighted,
      selected,
      ...needingFields(mention, hashForConversation(conversation)),
    };
  }

  const doc = entry.doc;
  const title = doc?.title ?? target;
  const chips: ActivityChip[] = [];
  if (doc !== undefined) {
    if (doc.status !== "working" || (!doc.needs_me && !workingLabel)) {
      const statusTone: ActivityChipTone =
        doc.status === "working" ? "sea" : doc.status === "settled" ? "emerald" : "neutral";
      chips.push({ label: doc.status, tone: statusTone });
    }
    if (doc.needs_me) {
      chips.push({ label: "Comment for you", tone: "signal" });
    }
  }
  const formatted = formatLastMessage(entry.last_message);
  // A comment for the reader opens the Doc's comments; a mention of them in its Discussion, the Discussion.
  const discussion = doc?.needs_me !== true && entry.needs_me === true;
  const needsMyAction = doc?.needs_me === true || discussion;
  const highlighted = unread !== undefined || needsMyAction;
  return {
    id: conversation.id,
    kind: "doc",
    group: needsMyAction ? "requests" : undefined,
    ...(discussion ? { discussion } : {}),
    target,
    href: discussion ? hashForTarget(target) : hashForDoc(target),
    ref: target,
    title,
    fullTitle: `${target} — ${title}`,
    locator: entry.home ?? undefined,
    isPrivate,
    chips,
    versionLabel: doc === undefined ? undefined : `v${doc.version}`,
    ...formatted,
    timestamp,
    timeLabel,
    workingLabel,
    unread,
    waitsOnMe: false,
    needsMyAction,
    highlighted,
    selected: false,
    ...(discussion ? needingFields(needingOf(entry.needs_me_message, target), hashForTarget(target)) : {}),
  };
}

/**
 * True when `row` passes `filter`. A Task currently open in `TaskPane` (`row.selected`)
 * stays visible under `onlyAttention` so reading it, or answering it, never yanks the active
 * row out from under the reader's focus; it goes once the pane moves on or closes. So does a thread whose Task reports
 * were read by being seen in this list (`withReadReports`), until the reader leaves Activity.
 */
export function matchesActivityFilter(row: ActivityRowView, filter: ActivityFilter): boolean {
  if (filter.kind !== "all" && row.kind !== filter.kind) return false;
  if (filter.onlyRequests === true && row.group !== "requests" && row.group !== "later") return false;
  if (filter.onlyAttention && !row.highlighted && !row.selected && row.readHere !== true && row.group !== "later") return false;
  return true;
}

export function filterActivityRows(
  rows: readonly ActivityRowView[],
  filter: ActivityFilter,
): readonly ActivityRowView[] {
  return rows.filter((row) => matchesActivityFilter(row, filter));
}

/** Count unread and actionable conversations once each within the selected type. */
export function summarizeActivityRows(
  rows: readonly ActivityRowView[],
  kindFilter: ActivityKindFilter = "all",
): ActivitySummaryCounts {
  let total = 0;
  let attention = 0;
  let actionable = 0;
  for (const row of rows) {
    if (kindFilter !== "all" && row.kind !== kindFilter) continue;
    total += 1;
    if (row.highlighted) attention += 1;
    if (row.needsMyAction) actionable += 1;
  }
  return { total, attention, actionable };
}

export interface ActivityHeaderSummaryOptions {
  /** The view passes its latest page; `entries` are read only when the server sent no `threads` summary. */
  readonly inboxSummary?: (Pick<InboxResponse, "board" | "docs" | "threads"> & Partial<Pick<InboxResponse, "entries">>) | undefined;
  readonly hasNextPage?: boolean | undefined;
}

/**
 * True when the signed-in reader has zero unread items and zero items waiting on their
 * action across loaded rows, and (when older pages exist) the server's uncapped inbox
 * summaries confirm nothing unread or actionable remains in older activity.
 */
export function isActivityCaughtUp(
  rows: readonly ActivityRowView[],
  options: ActivityHeaderSummaryOptions = {},
): boolean {
  const { attention } = summarizeActivityRows(rows, "all");
  if (attention > 0) return false;
  if (options.hasNextPage === true) {
    const summary = options.inboxSummary;
    const hasServerSummary =
      summary !== undefined &&
      (summary.board !== undefined || summary.docs !== undefined || summary.threads !== undefined);
    if (!hasServerSummary || hasActivityAttention(summary)) {
      return false;
    }
  }
  return true;
}

/**
 * Concise status line shown beside the `Activity` heading once entries have loaded.
 * When older pages remain unloaded (`hasNextPage`), consults the server's page-independent
 * `board` / `docs` / `threads` summaries before declaring the reader caught up.
 */
export function describeActivityHeaderSummary(
  rows: readonly ActivityRowView[],
  options: ActivityHeaderSummaryOptions = {},
): string | undefined {
  if (rows.length === 0) return undefined;
  const { attention, actionable } = summarizeActivityRows(rows, "all");
  if (attention > 0) {
    const unreadOnly = attention - actionable;
    // The pinned section already counts requests, even ones that are also unread.
    if (actionable > 0) {
      return unreadOnly ? `${unreadOnly} other unread ${unreadOnly === 1 ? "item" : "items"}` : undefined;
    }
    return `${unreadOnly} unread`;
  }
  if (!isActivityCaughtUp(rows, options)) {
    const summary = options.inboxSummary;
    const hasServerSummary =
      summary !== undefined &&
      (summary.board !== undefined || summary.docs !== undefined || summary.threads !== undefined);
    return hasServerSummary ? "Unread or waiting in older activity" : "Caught up in loaded activity";
  }
  return "All caught up";
}

/** Only the dated list is empty. Requests and Later can still contain unread messages. */
export function describeEmptyActivityFilter(filter: ActivityFilter, hasPinned = false): string {
  if (hasPinned) return filter.onlyAttention ? "No other unread items in loaded activity." : "No other items in loaded activity.";
  if (filter.onlyAttention) {
    switch (filter.kind) {
      case "thread":
        return "No unread threads in loaded activity.";
      case "task":
        return "No unread Tasks in loaded activity.";
      case "doc":
        return "No unread Docs in loaded activity.";
      case "all":
        return "Nothing unread in loaded activity.";
    }
  }
  switch (filter.kind) {
    case "thread":
      return "No threads in loaded activity yet.";
    case "task":
      return "No Tasks in loaded activity yet.";
    case "doc":
      return "No Docs in loaded activity yet.";
    case "all":
      return "No activity yet.";
  }
}

function localDayKey(
  iso: string | null,
  timeZone?: string,
): { readonly dayKey: string; readonly validIso: string | null } {
  const key = calendarDayKey(iso, timeZone);
  if (key === null || iso === null) return { dayKey: "earlier", validIso: null };
  return { dayKey: key, validIso: iso };
}

/**
 * Partitions ordered `ActivityRowView` items into consecutive calendar-day sections
 * (`Today`, `Yesterday`, `Dec 6`, `Dec 6, 2025`, or `Earlier` when undated) in the
 * active display time zone without altering the server's reverse-chronological ordering.
 */
export function groupActivityRowsByDay(
  rows: readonly ActivityRowView[],
  now: Date = new Date(),
  timeZone?: string,
): readonly ActivityDayGroup[] {
  const groups: { dayKey: string; key: string; label: string; rows: ActivityRowView[] }[] = [];
  const keyOccurrences = new Map<string, number>();

  for (const row of rows) {
    const { dayKey, validIso } = localDayKey(row.timestamp, timeZone);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.dayKey === dayKey) {
      last.rows.push(row);
      continue;
    }
    const occurrence = (keyOccurrences.get(dayKey) ?? 0) + 1;
    keyOccurrences.set(dayKey, occurrence);
    const key = occurrence === 1 ? dayKey : `${dayKey}#${occurrence}`;
    const label = validIso === null ? "Earlier" : formatDayDivider(validIso, now, timeZone);
    groups.push({ dayKey, key, label, rows: [row] });
  }

  return groups;
}

/** Maps vertical list navigation keys (`j` / `k` / `ArrowDown` / `ArrowUp`) to a row step delta. */
export function activityStepForKey(key: string): 1 | -1 | undefined {
  if (key === "ArrowDown" || key === "j" || key === "J") return 1;
  if (key === "ArrowUp" || key === "k" || key === "K") return -1;
  return undefined;
}

/**
 * Returns the next `target` to focus when stepping `delta` (`1` down, `-1` up)
 * through `targets`, clamping at the first and last visible rows.
 */
export function stepActivityTarget(
  targets: readonly string[],
  currentTarget: string | undefined,
  delta: 1 | -1,
): string | undefined {
  if (targets.length === 0) return undefined;
  if (currentTarget === undefined) {
    return delta === 1 ? targets[0] : targets[targets.length - 1];
  }
  const index = targets.indexOf(currentTarget);
  if (index === -1) {
    return delta === 1 ? targets[0] : targets[targets.length - 1];
  }
  const nextIndex = Math.max(0, Math.min(targets.length - 1, index + delta));
  return targets[nextIndex];
}

/** Activity as the sidebar's Threads entry opens it: threads, unread only. */
export const UNREAD_THREADS_FILTER: ActivityFilter = { kind: "thread", onlyAttention: true };

/** True when Activity lists the unread threads from this module rather than its own pages (`unreadThreadRows`). */
export const listsUnreadThreads = (filter: ActivityFilter): boolean =>
  filter.kind === "thread" && filter.onlyAttention && filter.onlyRequests !== true;

/**
 * Activity's rows for the unread threads: every one, however far back (Activity's own pages may not reach it), the
 * latest reply first. A mention or a message to the reader still opens at that message but is not pinned above the
 * rest, and a thread leaves the list as soon as it is read, even while it is open.
 */
export function unreadThreadRows(
  entries: readonly InboxEntry[] | undefined,
  options: { readonly myHandle: string; readonly runs?: readonly RunDto[] | undefined; readonly timeZone?: string | undefined },
): readonly ActivityRowView[] {
  const working = activeRunsByConversationId(options.runs ?? []);
  return unreadThreadEntries(entries).map((entry) => ({
    ...describeActivityRow(entry, { myHandle: options.myHandle, workingByConversationId: working, timeZone: options.timeZone }),
    group: undefined,
  }));
}

/**
 * `rows` with the threads whose Task reports were read here during this visit (`useReadReports`): they keep their
 * lines and their place, as read, so that nothing goes away while it is being looked at. One that is unread for
 * something else since shows that, as any row does.
 */
export function withReadReports(
  rows: readonly ActivityRowView[],
  read: ReadonlyMap<string, ReadReports>,
  options: DescribeActivityRowOptions,
): readonly ActivityRowView[] {
  if (read.size === 0) return rows;
  const left = new Map(read);
  const shown = rows.map((row): ActivityRowView => {
    const here = read.get(row.id);
    left.delete(row.id);
    if (here === undefined || (row.unread !== undefined && row.reports === undefined)) return row;
    return { ...row, reports: reportsToShow(row.reportsIn, here), readHere: true };
  });
  // A list of unread threads no longer has them.
  for (const { entry, reports } of left.values()) {
    shown.push({ ...describeActivityRow({ ...entry, unread: 0, unread_capped: false, task_reports: undefined }, options), reports, readHere: true });
  }
  return shown;
}
