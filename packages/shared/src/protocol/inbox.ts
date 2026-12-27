/** `GET /api/inbox` and the requests that mark conversations read. */

import type { ConversationDto, TaskReportDto } from "./conversations.ts";
import type { DocStatus } from "./docs.ts";
import type { InboxRequest } from "./requests.ts";
import type { TaskStatus, TaskWaitingOn } from "./tasks.ts";
import type { ActorKind, MessageKind } from "./vocabulary.ts";

/** Short plain-text preview of a conversation's latest message on `GET /api/inbox`. */
export interface InboxLastMessage {
  readonly sender_handle: string;
  readonly kind: MessageKind;
  readonly text: string;
  /** True when the server recorded this event on its own (`MessageDto.by_server`). */
  readonly by_server?: true | undefined;
}

/**
 * The newest unread message that needs the caller in an inbox entry (`InboxEntry.needs_me`): what a push tells of,
 * so a row can say who wants them and open at it.
 */
export interface InboxNeedsMeMessage extends InboxLastMessage {
  /** Its `conv_seq` in the entry's conversation. */
  readonly seq: number;
  readonly created_at: string;
}

/** Task metadata attached to a `task` entry on `GET /api/inbox?include_read=true`. */
export interface InboxTaskSummary {
  readonly title: string;
  readonly status: TaskStatus;
  readonly assignee: string | null;
  readonly waiting_on: TaskWaitingOn | null;
  readonly waiting_for: string | null;
  readonly waiting_for_kind: ActorKind | null;
  readonly waiting_note: string | null;
}

/** What is for the caller among a Doc's comments they have not seen: the first of them, to show and to open the Doc at. */
export interface InboxDocForMe {
  /** The comment's number, for `#/d/D-n?comment=<number>`. */
  readonly number: number;
  readonly author: string;
  /** Short single-line plain-text preview of it. */
  readonly text: string;
  /** How many there are, one for each time comments were published; `DocCommentsResponse.for_me` numbers them all. */
  readonly count: number;
}

/** Doc metadata attached to a `doc` entry on `GET /api/inbox?include_read=true`. */
export interface InboxDocSummary {
  /** Discussion activity alone, on the web app's list of unread Docs. */
  readonly discussion?: Pick<InboxEntry, "unread" | "unread_capped" | "mentioned"> | undefined;
  readonly title: string;
  readonly status: DocStatus;
  readonly version: number;
  readonly open_comments: number;
  /** A comment for the caller is unseen; a Discussion mention of them sets only the entry's `needs_me`. */
  readonly needs_me: boolean;
  /** With `needs_me`, on the web app's list of unread Docs. Absent when all of them are from before their numbers were kept. */
  readonly for_me?: InboxDocForMe | undefined;
}

/** Uncapped unread summary across all visible, followed threads. */
export interface InboxThreadsSummary {
  /** Unread messages across all visible, followed threads (at most 99; `unread_capped` says there are more). */
  readonly unread: number;
  readonly unread_capped: boolean;
  /** True when any visible, followed thread has an unread message mentioning the caller. */
  readonly mentioned: boolean;
}

/** How many unread Task reports an inbox entry holds (`InboxEntry.task_reports`); the next follow once these are read. */
export const MAX_INBOX_TASK_REPORTS = 3;

/** `GET /api/inbox` */
export interface InboxEntry {
  readonly conversation: ConversationDto;
  /** At most 99; `unread_capped` says there are more. `0` on already-read items when `include_read=true`. */
  readonly unread: number;
  readonly unread_capped: boolean;
  /** An unread message mentions the caller. */
  readonly mentioned: boolean;
  /**
   * An unread message in it needs the caller, as Web Push sends it (docs/DESIGN.md §4.7): a mention of them, a direct
   * message to them, a comment for them on a Doc. A Task waiting on their answer or approval says so in `task` instead.
   * Absent from older servers.
   */
  readonly needs_me?: boolean | undefined;
  /** With `needs_me`: the newest unread message that needs the caller (absent from older servers). */
  readonly needs_me_message?: InboxNeedsMeMessage | undefined;
  /**
   * On a thread whose unread messages are all reports of Tasks, for a person: the oldest of them, at most
   * `MAX_INBOX_TASK_REPORTS`, oldest first (T-1051). Shown where the thread is listed, one that says a Task is done or
   * canceled is read by being seen there (`MarkReadBody` up to its `seq`); one that waits stays unread until it is
   * answered or the thread is opened. Absent when anything else is unread there, and from older servers.
   */
  readonly task_reports?: readonly TaskReportDto[] | undefined;
  /** The reminder time or SOMEDAY while put off (later.ts). Unread stays. */
  readonly later_until?: string | undefined;
  readonly last_chat_at: string | null;
  /**
   * On a `thread`: a short single-line plain-text summary of the parent message
   * the thread is under, for telling threads apart in an inbox or sidebar. Absent
   * on other conversations, when the parent message has no text, or from an older server.
   */
  readonly topic?: string | undefined;
  /**
   * When the item last saw activity (`GREATEST(last_chat_at, task.updated_at, doc.updated_at, created_at)`),
   * present on `include_read=true` even for newly created Tasks and Docs where nobody has spoken yet.
   */
  readonly last_activity_at?: string | undefined;
  /** True when the item's root or Home conversation is a private channel. */
  readonly private?: boolean | undefined;
  /** Home conversation target (`#dev`, `@handle`, or `null` when visible to everyone) on a Task or Doc entry. */
  readonly home?: string | null | undefined;
  /** Short single-line plain-text preview of the latest message in the conversation, when displayable. */
  readonly last_message?: InboxLastMessage | undefined;
  /** Task summary when `conversation.kind === "task"` and `include_read=true`. */
  readonly task?: InboxTaskSummary | undefined;
  /** Doc summary when `conversation.kind === "doc"` and `include_read=true`. */
  readonly doc?: InboxDocSummary | undefined;
}

/**
 * Uncapped summary for a group of items (`Board` for Tasks, `Docs` for Docs), deduplicated by item
 * across all visible objects rather than limited to the 200 newest `entries`.
 */
export interface InboxGroupSummary {
  /**
   * What needs the caller's action, less what is put off (at most 99; `needs_me_capped` says there are more): each
   * question or request a Task asks them, one for a Task where only something said needs them, and one for each Doc.
   */
  readonly needs_me: number;
  readonly needs_me_capped: boolean;
  /** True when any visible, followed conversation in this group has unread activity for the caller. */
  readonly has_unread: boolean;
}

export interface InboxResponse {
  readonly entries: readonly InboxEntry[];
  /** Present on servers that compute uncapped Board and Docs summaries; absent from older servers. */
  readonly board?: InboxGroupSummary | undefined;
  readonly docs?: InboxGroupSummary | undefined;
  /** Uncapped unread summary across all visible, followed threads; absent from older servers. */
  readonly threads?: InboxThreadsSummary | undefined;
  /** Keyset cursor (`?include_read=true&before=<cursor>`) when older participated items remain; `null` at the end. */
  readonly next_before?: string | null | undefined;
  /** Requests in messages that wait for the caller's decision, oldest first (requests.ts); absent from older servers. */
  readonly requests?: readonly InboxRequest[] | undefined;
  /** With `needs_me=true` alone (`InboxNeeds`). */
  readonly attention?: InboxAttention | undefined;
  readonly asks?: readonly InboxAsk[] | undefined;
}

/**
 * `GET /api/inbox?needs_me=true`, for a person alone: only what waits on them, for a page that shows no more of the inbox
 * than how much that is, as a hidden tab does (T-2118). An older server refuses `needs_me`.
 */
export interface InboxNeeds extends InboxResponse {
  /**
   * The conversations with an unread message that needs the caller (`needs_me`), those put off last, else newest first:
   * as on the full list, without `topic`, `last_message` and `task_reports`.
   */
  readonly entries: readonly InboxEntry[];
  /** What `inboxAttention` counts on the full list. */
  readonly attention: InboxAttention;
  /** Each thing a Task asks the caller. */
  readonly asks: readonly InboxAsk[];
}

/** One thing a Task asks the caller (`InboxNeeds.asks`), as one of `TaskDto.asks`: a Task may ask them several. */
export interface InboxAsk {
  readonly task_id: string;
  readonly workroom_conversation_id: string;
  /** The workroom event that asked it: null, as `waiting_since`, for a Task that waits since before those were kept. */
  readonly waiting_event_id: string | null;
  readonly waiting_since: string | null;
  /** The reminder time or SOMEDAY while put off (later.ts). */
  readonly later_until?: string | undefined;
}

/** The most unread conversations `GET /api/inbox` lists, newest first; pinned ones and those below come on top. */
export const INBOX_UNREAD_LIMIT = 200;
/** Past `INBOX_UNREAD_LIMIT`, how many more conversations that need the reader it lists (T-1186). */
export const INBOX_NEEDING_OVERFLOW_LIMIT = 100;
/** The most requests in messages it lists, those waiting now first (`InboxResponse.requests`). */
export const INBOX_REQUESTS_LIMIT = 100;

/** How many things wait on the reader (`inboxAttention`); `capped` when a summary stopped counting at 99. */
export interface InboxAttention {
  readonly count: number;
  readonly capped: boolean;
}

/**
 * What waits on the reader, each thing once, none of what they put off ("Later"), as Activity's "Waiting on you" lists it
 * and Web Push rings for it (docs/DESIGN.md §4.7): each answer or approval a Task waits for from them, and Tasks with only
 * an unread mention of them (`board`), Docs with a review or mention for them (`docs`), requests in messages, read or not, and every other
 * conversation with a message that needs them, such as a direct message or a mention. Unread messages that need nobody
 * are not counted, however many (T-1186). The page title, the device badge, the favicon, the harbour chime and the
 * Activity badge read this, and so does the server for a push's badge. `GET /api/inbox?needs_me=true` comes counted.
 */
export function inboxAttention(inbox: InboxResponse | undefined): InboxAttention {
  if (inbox === undefined) return { count: 0, capped: false };
  if (inbox.attention !== undefined) return inbox.attention;
  const listed = inbox.requests ?? [];
  const conversations = inbox.entries.filter(
    (entry) =>
      entry.needs_me === true &&
      entry.later_until === undefined &&
      entry.conversation.kind !== "task" &&
      entry.conversation.kind !== "doc",
  ).length;
  const requests = listed.filter((request) => request.later_until === undefined).length;
  // A list cut at its limit may leave more out: the count is then at least this (`N+`). Requests are listed waiting
  // first, so one put off among them means none waiting was cut; conversations past the newest unread fill the overflow.
  const requestsCut = listed.length >= INBOX_REQUESTS_LIMIT && requests === listed.length;
  const conversationsCut =
    inbox.entries.length >= INBOX_UNREAD_LIMIT + INBOX_NEEDING_OVERFLOW_LIMIT && conversations >= INBOX_NEEDING_OVERFLOW_LIMIT;
  return {
    count: (inbox.board?.needs_me ?? 0) + (inbox.docs?.needs_me ?? 0) + requests + conversations,
    capped: inbox.board?.needs_me_capped === true || inbox.docs?.needs_me_capped === true || requestsCut || conversationsCut,
  };
}

/** `inboxAttention`'s count. */
export const inboxAttentionCount = (inbox: InboxResponse | undefined): number => inboxAttention(inbox).count;

/**
 * `POST /api/conversations/:target/read`: the caller has seen the conversation
 * up to here, however it got to see it. For people only; an agent's cursor moves
 * by reading.
 */
export interface MarkReadBody {
  readonly up_to_seq: number;
}

export interface MarkReadResponse {
  /** The caller's read cursor after this request. It never moves back. */
  readonly last_read_seq: number;
}

export const INBOX_READ_KINDS = ["task", "doc"] as const;
export type InboxReadKind = (typeof INBOX_READ_KINDS)[number];

/**
 * `POST /api/inbox/read`: advances a person's read cursor across all visible, followed conversations
 * of `kind` up to a sequence snapshot taken at the start of the request, leaving waiting state untouched.
 */
export interface MarkAllReadBody {
  readonly kind: InboxReadKind;
}

export interface MarkAllReadResponse {
  /** How many conversations had unread messages cleared by the snapshot. */
  readonly marked: number;
}
