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

/** Doc metadata attached to a `doc` entry on `GET /api/inbox?include_read=true`. */
export interface InboxDocSummary {
  readonly title: string;
  readonly status: DocStatus;
  readonly version: number;
  readonly open_comments: number;
  /** A comment for the caller is unseen; a Discussion mention of them sets only the entry's `needs_me`. */
  readonly needs_me: boolean;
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
  /** While the caller has put off what waits here (`later.ts`): until when. It then goes under "Later"; unread stays. */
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
  /** Distinct items needing the caller's action, less those put off (at most 99; `needs_me_capped` says there are more). */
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
}

/** The page title and device badge count conversation unreads, distinct actionable Tasks and Docs, and requests in messages. */
export function inboxAttentionCount(inbox: InboxResponse | undefined): number {
  if (inbox === undefined) return 0;
  const conversationUnreads = inbox.entries.reduce(
    (sum, entry) =>
      entry.conversation.kind === "task" ||
      entry.conversation.kind === "doc" ||
      (inbox.threads !== undefined && entry.conversation.kind === "thread")
        ? sum
        : sum + entry.unread,
    0,
  );
  // A request already counted as unread where it was asked is not counted again; one put off is not counted.
  const requests = (inbox.requests ?? []).filter((request) => !request.counted_unread && request.later_until === undefined).length;
  return conversationUnreads + (inbox.threads?.unread ?? 0) + (inbox.board?.needs_me ?? 0) + (inbox.docs?.needs_me ?? 0) + requests;
}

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
