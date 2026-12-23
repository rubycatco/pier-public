/** Conversations and their messages on the HTTP API: reading, sending, threads, receipts, search and the channel list. */

import type { ApiErrorResponse } from "./apiErrors.ts";
import type { DocDto } from "./docs.ts";
import type { ChannelGuideDto } from "./manage.ts";
import type { PanelConclusionDto } from "./panels.ts";
import type { RefsResponse } from "./refs.ts";
import type { MessageRequestDto, RequestDecisionDto } from "./requests.ts";
import type { ActorKind, ConversationKind, MessageKind } from "./vocabulary.ts";
import type { NotWoken } from "./wakes.ts";

export interface ConversationDto {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly name: string | null;
  /**
   * How the caller addresses this conversation: `#name` for an open channel, `@handle`
   * of the other participant for a DM, `T-42` for a Task's workroom, `#name:12`
   * for the thread under message 12 of an open channel, `@handle:12` (the other
   * participant again) for a thread kept read-only under message 12 of a DM (none are made
   * since T-669), the id for anything else
   * (including archived channels and threads under archived channels).
   */
  readonly target: string;
  /** When the conversation (or a thread's parent channel) was archived; absent when open. */
  readonly archived_at?: string | null | undefined;
  /**
   * The handles of the two of a direct conversation, or of the one a thread is under, sorted: present only when the
   * owner reads it in the web page without being one of them (T-235). Such a conversation is read-only to the owner,
   * and `target` is then its id, or `<direct conversation id>:<seq>` for a thread.
   */
  readonly between?: readonly [string, string] | undefined;
}

export interface MessageDto {
  readonly id: string;
  readonly conversation_id: string;
  readonly conv_seq: number;
  readonly sender_id: string;
  readonly sender_handle: string;
  readonly kind: MessageKind;
  readonly content: string;
  /** Actor ids of the handles mentioned in `content`, with everyone an `@all` in it reached. */
  readonly mentions: readonly string[];
  /** How many a person's `@all` reached (protocol/mentions.ts); absent on any other message. */
  readonly mentions_all?: number | undefined;
  /** A published review in the web app. The original message stays intact for the CLI.
   * `end` is the UTF-16 offset before the generated footer. A conversation page also names its published comments. */
  readonly doc_review?: {
    readonly ref: string;
    readonly end: number;
    readonly comments?: readonly number[] | undefined;
  } | undefined;
  /** On a `projection`: the Task it reports on, such as `T-42`, which is also the target of the Task's conversation. */
  readonly task_ref?: string | undefined;
  /**
   * On a `projection` written when a Task starts to wait for a person: the `waiting_event_id` of that
   * question, so the page tells a projection of what is asked now from an earlier one.
   */
  readonly waiting_event_id?: string | undefined;
  /**
   * Set on a message the server wrote on its own, such as a new build saying which Tasks' pull requests went
   * live with it. It is shown as Pier server's: `sender_id` is only the actor it is stored under (the owner),
   * and the message is news for that actor as well.
   */
  readonly by_server?: true | undefined;
  /**
   * On the event a wake its sender set for itself left when it came back (`pier wake`): the wake's number. Shown runs
   * of these fold into one line (`foldWakeReturns`). Absent on any other message, and from an older server.
   */
  readonly wake_return?: number | undefined;
  /**
   * On the event left where a thread's first message was, after the owner deleted the thread (T-1493): the message's
   * text and its thread are gone, and nothing can be said under it again, so no reply is offered. Absent on any other
   * message, and from an older server.
   */
  readonly thread_deleted?: true | undefined;
  readonly created_at: string;
  /**
   * How many replies the thread under this message has, when it has one. The
   * thread's target is the message's own conversation and `conv_seq`, such as `#general:12` or `@keel:12`.
   */
  readonly thread_replies?: number | undefined;
  /**
   * How many `chat` replies the thread under this message has, when it has a thread
   * (`0` when the thread holds only automatic Task projections or system events). Absent
   * when the message has no thread, or from an older server.
   */
  readonly thread_chat_replies?: number | undefined;
  /**
   * On a message a person wrote: how far each actor it was meant for has got with it. The actors are fixed
   * when it is sent: those it mentions, the other person in a direct conversation or a thread under one, and whoever had the Task
   * then, in a Task's conversation. Absent on any other message.
   */
  readonly receipts?: readonly ReceiptDto[] | undefined;
  /** On a message that asks the owner to approve (requests.ts): what it asks and how it stands. */
  readonly request?: MessageRequestDto | undefined;
  /** On the owner's decision of such a request: which one, and what came of it. */
  readonly request_decision?: RequestDecisionDto | undefined;
  /** On a `by_server` event card settled by a panel (`panels.ts`), including retired `pier discuss` ones: its provenance and model results. */
  readonly panel?: PanelConclusionDto | undefined;
}

/**
 * `DELETE /api/conversations/:id` (T-1493): the owner, signed in to the web page, deleted the thread `id` for good: its
 * replies, the text of the message it was under, and the attachments nothing else links to. In the message's place is
 * `event`, which has none of its text. What was kept, and why, is in the counts.
 */
export interface DeleteThreadResponse {
  /** The channel or direct conversation the thread was under. */
  readonly conversation_id: string;
  /** The `conv_seq` its message had, which `event` has now. */
  readonly root_seq: number;
  readonly event: MessageDto;
  /** The thread's messages deleted, its replies and the Tasks' reports in it. */
  readonly messages: number;
  /** Attachments deleted, rows and files. */
  readonly attachments: number;
  /** Attachments the thread's messages had that something else still links to: kept, in the conversation above. */
  readonly attachments_kept: number;
  /** Files of deleted attachments that could not be taken out of storage now; nothing refers to them any more. */
  readonly files_not_removed: number;
  /** Tasks made from its messages: they stay, without where they came from, and report only in their own conversations. */
  readonly tasks_unlinked: number;
  /** Runs that worked in it: they stay, with what they spent, and name no conversation now. */
  readonly runs_kept: number;
  /** Wakes set in it that had not come yet: called off. */
  readonly wakes_canceled: number;
}

/** `GET /api/conversations/:target/threads`: the threads under the messages of a channel or a DM, newest message first. */
export interface ThreadsResponse {
  readonly threads: readonly {
    /** The `conv_seq` of the message the thread is under. */
    readonly seq: number;
    /** `#general:12` for an open channel, `@keel:12` for a DM, or the thread's conversation id when its channel is archived. */
    readonly target: string;
    readonly replies: number;
    /** How many of the thread's entries are `chat` replies (`0` when all are Task projections or events). Absent from an older server. */
    readonly chat_replies?: number | undefined;
    /** When the newest `chat` reply was sent (`null`: none); with `repliers`, the 3 newest repliers, absent from an older server. */
    readonly last_reply_at?: string | null | undefined;
    readonly repliers?: readonly string[] | undefined;
    /**
     * Only with `?previews=<seq>,…` (≤ 50; lists just those) and in a page's `thread_summaries`: the last 3 `chat`
     * replies, oldest first. Reads nothing.
     */
    readonly latest_replies?: readonly ThreadReplyPreview[] | undefined;
    /** Only with these as well: the Task that was done or canceled after the last `chat` reply, the newest one; absent when none was. */
    readonly latest_report?: TaskReportDto | undefined;
    /** Only with these as well (T-1666): what the thread came to. Absent while nobody spoke in it and no Task in it tells anything. */
    readonly conclusion?: ThreadConclusionDto | undefined;
  }[];
}

/**
 * What a thread came to, to be read under its message without opening it (T-1666): the answers since a person last spoke
 * in it, or, while nothing answers that yet, those to what came before.
 */
export interface ThreadConclusionDto {
  /** The newest 3, oldest first: each agent's last reply and what each Task told last. Empty when nothing answered yet. */
  readonly answers: readonly ThreadAnswerDto[];
  /** What a person said last in the thread, as one line of plain text, at most 120 characters. Absent when none spoke there. */
  readonly asked?: { readonly seq: number; readonly line: string } | undefined;
  /** Nothing answers `asked` yet. */
  readonly pending: boolean;
}

/** An agent's reply, or a Task that ended or waits for a person now. */
export interface ThreadAnswerDto {
  /** Its `conv_seq` in the thread. */
  readonly seq: number;
  /** The handle of whoever sent it; of a Task's, whoever ended it or asked. */
  readonly by: string;
  readonly at: string;
  /** Its conclusion, as Markdown: what follows its `TL;DR:`, or the sentences it opens with, about 300 columns of them. */
  readonly line: string;
  /** Nothing it says is left out of `line`. */
  readonly whole: boolean;
  /** Which Task it is of, and how that stood then; absent on a reply. */
  readonly report?: Pick<TaskReportDto, "task_ref" | "status" | "waiting_on"> | undefined;
}

/** One thread under a message of a page, as `ReadMessagesResponse.thread_summaries` holds it. */
export type ThreadSummaryDto = ThreadsResponse["threads"][number];

/** One reply in a thread's preview under its message: its text on one line, at most 120 characters (T-655). */
export interface ThreadReplyPreview { readonly sender_handle: string; readonly text: string }

/** What a Task reported in the thread it came from, on one line, to be read without opening the thread (T-1051). */
export interface TaskReportDto {
  /** The report's `conv_seq` in the thread. */
  readonly seq: number;
  readonly task_ref: string;
  readonly status: "done" | "canceled" | "waiting";
  /** On `waiting`: what it asks of a person. */
  readonly waiting_on?: "answer" | "approval" | undefined;
  /** The opening of the result or the question, or the Task's title when there is none; at most 120 characters. */
  readonly text: string;
}

/**
 * `pending`: not yet given to the actor. `received`: its runtime took input that held the message in full.
 * `read`: the actor read it, or a turn that was given it in full ended well.
 */
export const RECEIPT_STATES = ["pending", "received", "read"] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

export interface ReceiptDto {
  readonly actor_id: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly state: ReceiptState;
  /** When the actor reached `state`; absent for `pending`, and for `read` known only from a read cursor. */
  readonly at?: string | undefined;
}

/** At most this many messages' receipts are asked for at once. */
export const MAX_RECEIPTS_SPAN = 1_000;

/** `GET /api/conversations/:target/receipts?from_seq=<n>&to_seq=<n>`: the receipts of the messages in that stretch. */
export interface ReceiptsResponse {
  /** By message id; a message without receipts is left out. */
  readonly receipts: Readonly<Record<string, readonly ReceiptDto[]>>;
}

/** `GET /api/conversations/:target/messages` */
export interface ReadMessagesResponse {
  readonly conversation: ConversationDto;
  /** Ascending by `conv_seq`. */
  readonly messages: readonly MessageDto[];
  readonly last_seq: number;
  /** The caller's read cursor after this request. */
  readonly last_read_seq: number;
  /** With `refs=all|new`: what refers to the Task, the Doc or the thread's message, among what the caller may see. */
  readonly refs?: RefsResponse | undefined;
  /**
   * With `include_previews=true`: the threads under the page's messages, newest message first, each as `/threads`
   * lists it with its `?previews=` (T-1133), so the page can be drawn at once. Empty when the page has no thread, and
   * always in a conversation that has none. Reads nothing. Absent without the parameter.
   */
  readonly thread_summaries?: readonly ThreadSummaryDto[] | undefined;
  /**
   * With `include_previews=true`: by attachment id, the size in pixels, as shown, of each picture the page's messages
   * link to that the caller may see, for those uploaded since sizes are kept (T-1133). Reads no file. Absent without
   * the parameter, and from an older server.
   */
  readonly image_sizes?: Readonly<Record<string, ImageSizeDto>> | undefined;
}

/** A picture's size in pixels as it is shown: turned upright, one frame of an animation. */
export interface ImageSizeDto {
  readonly width: number;
  readonly height: number;
}

/** `GET /api/search?q=<words>[&in=<target>][&limit=<n>][&sort=newest]`: messages that contain every word, the best match first. */
export interface SearchResult {
  readonly conversation: ConversationDto;
  readonly message: MessageDto;
}

/** A Doc whose title or latest text has every word. */
export interface SearchDocResult {
  readonly doc: DocDto;
  /** Up to `MAX_SEARCH_DOC_LINES` lines of its latest text that hold a word, in order, each cut at `MAX_SEARCH_LINE_LENGTH` characters. */
  readonly lines: readonly string[];
}

export const MAX_SEARCH_DOC_LINES = 3;
export const MAX_SEARCH_LINE_LENGTH = 200;

export interface SearchResponse {
  readonly results: readonly SearchResult[];
  /** True when more messages matched than `results` holds. */
  readonly truncated: boolean;
  /** The best match first (highest number first with `sort=newest`). */
  readonly docs: readonly SearchDocResult[];
  /** True when more Docs matched than `docs` holds. */
  readonly docs_truncated: boolean;
}

/** `POST /api/conversations/:target/messages` */
export interface SendMessageBody {
  readonly content: string;
  /** Sending the same key again returns the first message and stores nothing. */
  readonly idempotency_key?: string | undefined;
  /** Send even though the Freshness Gate would refuse. */
  readonly force?: boolean | undefined;
}

export interface SendMessageResponse {
  readonly message: MessageDto;
  /** True when `idempotency_key` matched an earlier send. */
  readonly replayed: boolean;
  /** Agents the message would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents the message would have woken (a mention, or a direct message to one), by handle. */
  readonly not_woken_archived?: readonly string[] | undefined;
  /**
   * Agents that follow the thread an agent's reply went to and that it does not name, by handle: a reply in a thread
   * wakes its followers only when a person wrote it (T-952). Absent when there are none, and on a replay.
   */
  readonly not_woken_followers?: readonly string[] | undefined;
  /**
   * Those the message mentioned and put in the channel, not in it until then (the owner's mention in a channel or a
   * thread under one; see `ActorDto.joins_on_mention`). Absent when it put no one there, and on a replay.
   */
  readonly joined?: { readonly channel: string; readonly handles: readonly string[] } | undefined;
}

/**
 * `POST /api/conversations/:target/messages/preview` with a `SendMessageBody`'s `content`: whom a person's message
 * would be for, were it sent now (T-1137). The server sends it in a transaction it then rolls back, so these are the
 * receipts the send would record, worked out by the same code, and it stores nothing. Only people may ask: an agent's
 * own send says whom it did not wake (`not_woken`).
 */
export interface SendPreviewResponse {
  /** The receipts the message would get, by handle, less archived agents, whom nothing wakes; empty for nobody. */
  readonly recipients: readonly Pick<ReceiptDto, "actor_id" | "handle" | "kind">[];
  /** The Task whose workroom a reply in a thread where it reports would be passed to (T-1097), such as `T-500`. */
  readonly task_ref?: string | undefined;
  /**
   * The conversation it would be said in, when that exists already (a send makes a thread or a direct conversation):
   * what is said there may change whom the draft is for, such as a Task reporting in the thread.
   */
  readonly conversation_id?: string | undefined;
  /** For a thread that exists, the conversation it is under: who is in it, and what is said there, may change it too. */
  readonly parent_conversation_id?: string | undefined;
}

/** Body of the 409 the Freshness Gate answers with. */
export interface UnseenMessagesResponse extends ApiErrorResponse {
  /** What the sender has not seen, oldest first. */
  readonly unseen: readonly MessageDto[];
  /** True when there are more unseen messages than `unseen` holds. */
  readonly unseen_truncated: boolean;
  /** The cursor the gate judged by: what the sender stated, or else its read cursor. */
  readonly seen_up_to_seq: number;
}

/** `GET /api/channels`: the channels the caller can see, by name. */
export interface ChannelsResponse {
  readonly channels: readonly (ConversationDto & {
    readonly member: boolean;
    /**
     * How many agents in the channel watch it (a person's new message there wakes them), and how many are on standby.
     * Only counts: who they are is for those who may see who is in it (`GET /api/channels/:name/members`). Absent from
     * an older server.
     */
    readonly watching_count?: number;
    readonly standby_count?: number;
    /** The Doc bound to the channel as its guide; null when there is none, or none the caller can see. */
    readonly guide?: ChannelGuideDto | null;
    /**
     * When the caller pinned the channel to the top of their sidebar, as an ISO-8601 timestamp so pins stay in the
     * order they were added across devices; null when not pinned. Absent from an older server.
     */
    readonly pinned_at?: string | null | undefined;
    /** Where the caller put it in its sidebar section, from 0; null until placed (protocol/sidebar.ts). */
    readonly sidebar_position?: number | null | undefined;
    /** The names it had before it was renamed, which still name it (`#old`, `#old:12`). Absent from an older server. */
    readonly former_names?: readonly string[];
    /** The GitHub repositories it follows (`owner/name`, lower case; protocol/repoPulls.ts). Absent from an older server. */
    readonly github_repos?: readonly string[];
  })[];
}

/** `POST /api/conversations/:target/pin`: pins or unpins a visible open channel, direct message, or unarchived Doc in the caller's own sidebar. */
export interface PinChannelBody {
  readonly pinned: boolean;
}

export interface PinChannelResponse {
  readonly id: string;
  readonly target: string;
  readonly pinned: boolean;
  readonly pinned_at: string | null;
}
