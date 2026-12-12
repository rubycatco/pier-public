/**
 * Wire-level vocabulary shared by every Pier package.
 *
 * This entry must stay free of dependencies: the `pier` CLI imports it on every
 * invocation, and its cold start is budgeted. Each list is the single definition
 * of its domain; `@pier/shared/core` derives Zod schemas from these lists and the
 * server derives its CHECK constraints from them.
 *
 * Vocabularies arrive with the steps that build their tables (docs/DESIGN.md §3):
 * Tasks are in `tasks.ts`, Docs in `docs.ts`, attachments in `attachments.ts`.
 */

import type { BackgroundProcessDto, RunLogEntry, TokenUsage } from "./daemonFrames.ts";
import type { DocDto, DocStatus } from "./docs.ts";
import type { ChannelGuideDto } from "./manage.ts";
import type { RefsResponse } from "./refs.ts";
import type { TaskStatus, TaskWaitingOn } from "./tasks.ts";
import type { NotWoken } from "./wakes.ts";

export { LOCAL_VERSION_PATH, underServer } from "./releases.ts";
export type { BuildVersion, DiscoveryResponse, ChangelogResponse, VersionReport } from "./releases.ts";

export const ACTOR_KINDS = ["human", "agent"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const ACTOR_ROLES = ["owner", "admin", "member"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export const RUNNER_KINDS = ["local_daemon", "e2b", "cf_sandbox"] as const;

export const CONVERSATION_KINDS = ["channel", "private", "dm", "thread", "task", "doc"] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export const CONVERSATION_MEMBER_ROLES = ["admin", "member"] as const;

/** What a read cursor points at. Docs join in Step 3; the table is shared from the start. */
export const READ_TARGET_KINDS = ["conv", "doc"] as const;

export const MESSAGE_KINDS = ["chat", "event", "projection"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const RUN_STATUSES = ["starting", "running", "idle", "stopped", "failed", "fenced"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * Statuses in which a Run's runtime process is alive. An `idle` Run is waiting
 * for its next delivery and still holds its slot: the unique indexes that allow
 * one non-Task Run per agent and one Run per Task cover exactly these statuses.
 */
export const ACTIVE_RUN_STATUSES = ["starting", "running", "idle"] as const satisfies readonly RunStatus[];
export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUSES)[number];

/**
 * Statuses in which a Run is in a turn, or starting one, and holds a concurrency
 * slot on its machine. An `idle` Run's process is alive between turns, so it
 * holds no slot.
 */
export const AT_WORK_RUN_STATUSES = ["starting", "running"] as const satisfies readonly ActiveRunStatus[];
export type AtWorkRunStatus = (typeof AT_WORK_RUN_STATUSES)[number];
export const isRunAtWork = (status: RunStatus): status is AtWorkRunStatus =>
  status === "starting" || status === "running";

/** Ids of actors, conversations, messages and Runs. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Actor handles: what follows `@` in a mention. The server's CHECK constraint uses the same pattern. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A sanity bound, not a delivery budget: inline delivery to agents has its own, smaller limits. */
export const MAX_MESSAGE_CONTENT_LENGTH = 100_000;

/**
 * Freshness cursors a client sends with a write (docs/DESIGN.md §4.1). The daemon's
 * loopback proxy sets them for a Run; without them the server falls back to the
 * sender's read cursor.
 */
export const SEEN_UP_TO_SEQ_HEADER = "x-pier-seen-seq";
export const SEEN_MESSAGE_IDS_HEADER = "x-pier-seen-msg-ids";
/** How many ids `x-pier-seen-msg-ids` may carry. A client holding more drops the oldest, which only makes the gate stricter. */
export const MAX_SEEN_MESSAGE_IDS = 500;

/**
 * Names the Run a request is made for. Sent only by a daemon, with its runner
 * token: the request then acts as that Run's agent, for as long as the Run is live.
 */
export const RUN_ID_HEADER = "x-pier-run-id";

/**
 * Where the server serves an agent's memory as a git repository (docs/DESIGN.md §4.4):
 * `git clone <server>/git/memory/<handle>.git`, with an API token as the password.
 */
export const memoryRepositoryPath = (agentHandle: string): string => `/git/memory/${agentHandle}.git`;

// --- HTTP API (JSON, snake_case on the wire) ---

export const API_ERROR_CODES = [
  "UNAUTHENTICATED",
  "TOO_MANY_ATTEMPTS",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "NOT_FOUND",
  "CONVERSATION_NOT_FOUND",
  "CONVERSATION_ARCHIVED",
  "UNSEEN_MESSAGES",
  "TASK_NOT_FOUND",
  "PAIRING_NOT_FOUND",
  "TASK_CONFLICT",
  "TASK_BLOCKED",
  "PR_NOT_MERGED",
  "PR_CHECK_FAILED",
  "DEPENDENCY_CYCLE",
  "DOC_NOT_FOUND",
  "DOC_EDIT_REFUSED",
  "DOC_CONFLICT",
  "OVERWRITES_OTHERS",
  "DOC_SETTLED",
  "UNREAD_COMMENTS",
  "DOC_COMMENT_NOT_FOUND",
  "PUBLICATION_DRAFT_CHANGED",
  "PUBLICATION_BLOCKED",
  "PUBLICATION_WARNINGS_UNCONFIRMED",
  "ATTACHMENT_NOT_FOUND",
  "AGENT_NOT_FOUND",
  "RUN_NOT_FOUND",
  "RUNNER_UNAVAILABLE",
  "RUNNER_PAUSED",
  "SIDE_QUESTION_UNAVAILABLE",
  "SIDE_QUESTION_NOT_FOUND",
  "LIMIT_RESET_REFUSED",
  "BACKGROUND_NOT_FOUND",
  "ATTACHMENT_TOO_LARGE",
  "WAKE_NOT_FOUND",
  "WAKE_REFUSED",
  // Older servers returned this for the retired standby route. Diagnostics still recognize their responses.
  "STANDBY_REFUSED",
  "WORKSPACE_UNAVAILABLE",
  "LEASE_FENCED",
  "NOT_READY",
  "SERVER_UNREACHABLE",
  "INTERNAL",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorResponse {
  readonly error: { readonly code: ApiErrorCode; readonly message: string };
}

export interface ConversationDto {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly name: string | null;
  /**
   * How the caller addresses this conversation: `#name` for an open channel, `@handle`
   * of the other participant for a DM, `T-42` for a Task's workroom, `#name:12`
   * for the thread under message 12 of an open channel, `@handle:12` (the other
   * participant again) for the thread under message 12 of a DM, the id for anything else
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
  /** Actor ids of the handles mentioned in `content`. */
  readonly mentions: readonly string[];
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
  }[];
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
   * Those the message mentioned and put in the channel, not in it until then (the owner's mention in a channel or a
   * thread under one; see `ActorDto.joins_on_mention`). Absent when it put no one there, and on a replay.
   */
  readonly joined?: { readonly channel: string; readonly handles: readonly string[] } | undefined;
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

/** Short plain-text preview of a conversation's latest message on `GET /api/inbox`. */
export interface InboxLastMessage {
  readonly sender_handle: string;
  readonly kind: MessageKind;
  readonly text: string;
  /** True when the server recorded this event on its own (`MessageDto.by_server`). */
  readonly by_server?: true | undefined;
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

/** `GET /api/inbox` */
export interface InboxEntry {
  readonly conversation: ConversationDto;
  /** At most 99; `unread_capped` says there are more. `0` on already-read items when `include_read=true`. */
  readonly unread: number;
  readonly unread_capped: boolean;
  /** An unread message mentions the caller. */
  readonly mentioned: boolean;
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
  /** Distinct items needing the caller's action (at most 99; `needs_me_capped` says there are more). */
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
}

/** The page title and device badge count conversation unreads and distinct actionable Tasks and Docs. */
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
  return conversationUnreads + (inbox.threads?.unread ?? 0) + (inbox.board?.needs_me ?? 0) + (inbox.docs?.needs_me ?? 0);
}

/** `GET /api/channels`: the channels the caller can see, by name. */
/**
 * `GET /api/agent-dms`, for the owner signed in to the web page only (T-235): every direct conversation the owner is
 * not one of the two of, with a message in it or in a thread under it, the latest first. Each is read, never written,
 * by its id: `GET /api/conversations/<id>/messages`, and its threads as `<id>:<seq>`.
 */
export interface AgentDmsResponse {
  readonly dms: readonly {
    readonly id: string;
    /** The handles of the two, sorted. */
    readonly between: readonly [string, string];
    /** The direct conversation's own `last_seq`, without its threads. */
    readonly last_seq: number;
    /** When the latest message in it, or in a thread under it, was sent. */
    readonly last_message_at: string;
  }[];
}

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
    /** The names it had before it was renamed, which still name it (`#old`, `#old:12`). Absent from an older server. */
    readonly former_names?: readonly string[];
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

export interface RunDto {
  readonly id: string;
  readonly agent_handle: string;
  readonly runner_id: string;
  readonly runner_name: string;
  /** The harness that runs the agent, such as `claude` or `codex`; null when none is set. */
  readonly runtime: string | null;
  /** True when the Run works on a Task (`runs.task_id IS NOT NULL`), without naming the Task when hidden. */
  readonly for_task: boolean;
  readonly status: ActiveRunStatus;
  /** The conversation the Run works in; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly started_at: string;
  /** Whether the caller can ask the Run's agent a side question now (`POST /api/runs/:id/side-questions`), and if not, why. */
  readonly side_question: SideQuestionAvailability;
  /** What the root agent is doing right now; null when idle, unreported, or in a conversation the caller cannot see. */
  readonly activity?: string | null | undefined;
  /** When the runtime last reported anything in the open turn; null when idle, unreported, or in a conversation the caller cannot see. */
  readonly last_activity_at?: string | null | undefined;
}

/**
 * `allowed` says whether the caller may ever ask this Run (the owner of its machine, or an owner or admin of the
 * workspace): when it is false the page offers no way to ask at all; when true, `reason` is why not now.
 */
export type SideQuestionAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly allowed: boolean; readonly reason: string };

/** `pending` until the Run's machine answers; `failed` and `timed_out` say why in `reason`. */
export const SIDE_QUESTION_STATUSES = ["pending", "answered", "failed", "timed_out"] as const;
export type SideQuestionStatus = (typeof SIDE_QUESTION_STATUSES)[number];

/** The longest `GET /api/side-questions/:id?wait=<seconds>` waits for an answer before saying it is still pending. */
export const SIDE_QUESTION_MAX_WAIT_SECONDS = 25;

/** How long the server keeps an answer for the person who asked; it never keeps one across a restart. */
export const SIDE_ANSWER_KEPT_MS = 10 * 60 * 1_000;

/**
 * A question put to a Run's agent from a throwaway copy of its conversation (`POST /api/runs/:id/side-questions`,
 * answered 202), and how it stands (`GET /api/side-questions/:id[?wait=<seconds>]`). Only the person who asked
 * can read it. Neither the question nor the answer reaches the Run or any conversation.
 */
export interface SideQuestionDto {
  readonly id: string;
  readonly run_id: string;
  readonly status: SideQuestionStatus;
  /** For `answered`, while the server still keeps it. */
  readonly answer?: string | undefined;
  /** The agent said more than `SIDE_QUESTION_LIMITS.answerLength` characters, and `answer` ends there. */
  readonly truncated?: boolean | undefined;
  /** Why there is no answer: a `failed` or `timed_out` one, or one the server no longer keeps. */
  readonly reason?: string | undefined;
  /** The answer, or why there is none, is no longer kept: it was over `SIDE_ANSWER_KEPT_MS` ago, or the server restarted since. */
  readonly gone?: boolean | undefined;
  readonly asked_at: string;
  readonly answered_at?: string | undefined;
}

/** `GET /api/runs/:id/logs[?after=<n>]`: the Run's transcript, read from its machine. */
export interface RunLogsResponse {
  readonly run_id: string;
  /** `entries[0]` is entry number `first`; 0 is the first of the Run. Ask with `after=<first + entries.length>` for what follows. */
  readonly first: number;
  readonly entries: readonly RunLogEntry[];
  readonly total: number;
}

/** `GET /api/background`: background processes on the machines the caller may manage, with where each runs. */
export interface BackgroundProcessesResponse {
  readonly processes: readonly (BackgroundProcessDto & { readonly runner_id: string; readonly runner_name: string })[];
}

/**
 * A runtime's account on a machine that reached a usage or rate limit: its agents start no turn before `until`,
 * and what they have to do waits; nothing counts as failed. They may start later than that, when slots are full.
 */
export interface CredentialLimitDto {
  readonly runner_id: string;
  readonly runner_name: string;
  readonly runtime: string;
  /** `quota`: a usage limit, until it resets. `rate_limited`: short throttling. */
  readonly failure: "quota" | "rate_limited";
  /** The runtime's own name for the limit, such as `five_hour`, where it said. */
  readonly limit_type: string | null;
  /** The runtime's words, first line. */
  readonly reason: string;
  /** True: `until` is the reset the runtime reported. False: it is when Pier tries again, as the runtime did not say. */
  readonly reset_reported: boolean;
  readonly until: string;
  /** When the limit was reached. */
  readonly since: string;
}

/**
 * Why something that needs an agent has no Run working on it yet:
 * - `no_runner`: the agent has no runtime or machine set, and cannot be woken.
 * - `runner_offline`: its machine is not connected, or is shutting down.
 * - `backoff`: its Runs kept failing; it is tried again at `until`.
 * - `usage_limit`: the account of its runtime on its machine waits for a limit (see `limits`).
 * - `no_slot`: as many Runs as the machine allows for the runtime are at work (`held_by`).
 * - `no_task_slot`: as many Runs of Tasks as the machine allows are at work (`held_by`); the last slot is kept for what is not a Task.
 * - `busy`: the agent's one Run outside its Tasks is at work in another conversation (`held_by`).
 */
export const WAKE_WAIT_REASONS = ["no_runner", "runner_offline", "backoff", "usage_limit", "no_slot", "no_task_slot", "busy"] as const;
export type WakeWaitReason = (typeof WAKE_WAIT_REASONS)[number];

/** Something that needs an agent and got no Run in the server's last pass. */
export interface QueuedWakeDto {
  readonly agent_handle: string;
  /** Id of the machine the agent waits for; null when it has none. */
  readonly runner_id: string | null;
  /** The machine the agent runs on; null when it has none. */
  readonly runner_name: string | null;
  /** The harness that runs the agent; null when none is set. */
  readonly runtime: string | null;
  /** True when what waits is a Task's Run (`taskId !== null`), without naming the Task when hidden. */
  readonly for_task: boolean;
  /** The conversation that needs the agent; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly reason: WakeWaitReason;
  /** When the oldest message that needs the agent there was sent. */
  readonly since: string;
  /** For `backoff`: when the agent is tried again. */
  readonly until: string | null;
  /** Ids of the Runs at work that it waits for, oldest first: for `no_slot` and `no_task_slot` those holding the slots, for `busy` the agent's Run. */
  readonly held_by: readonly string[];
}

/** `GET /api/runs`: live Runs. With `?local=true`, only those on the caller's own machine. */
export interface RunsResponse {
  readonly runs: readonly RunDto[];
  /** Accounts whose agents wait for a limit, on the same machines as `runs`. Absent from a server older than this. */
  readonly limits?: readonly CredentialLimitDto[];
  /** What needs an agent but has no Run yet, longest waiting first. Absent from a server older than this. */
  readonly queued?: readonly QueuedWakeDto[];
}

/** A Run of an agent, alive or ended, with what it has spent so far. */
export interface AgentRunDto {
  readonly id: string;
  readonly status: RunStatus;
  readonly runner_name: string;
  /** The conversation the Run works in; null when the caller cannot see it. */
  readonly conversation: ConversationDto | null;
  readonly started_at: string;
  /** Null while the Run is alive. */
  readonly ended_at: string | null;
  readonly usage: TokenUsage;
}

/** What a number of Runs spent together. */
export interface AgentUsageDto extends TokenUsage {
  readonly runs: number;
}

/** How many of an agent's latest Runs `GET /api/agents/:handle` lists. */
export const AGENT_RUNS_LISTED = 20;

/** `GET /api/agents/:handle`: what runs an agent, what it has spent, and its latest Runs. */
export interface AgentDetailsResponse {
  readonly agent: ActorDto & {
    readonly description: string | null;
    /** The harness its Runs start, such as `claude` or `codex`; null when none is set, and the agent cannot be woken. */
    readonly runtime: string | null;
    /** The runtime's own name for the model; null when the runtime is left to its default. */
    readonly model: string | null;
    /** The runtime's own name for a reasoning effort; null when the runtime is left to its default. */
    readonly effort: string | null;
    /** The machine its Runs start on; null when none is set. */
    readonly runner_name: string | null;
    readonly created_at: string;
    /** Set while the agent is not woken because its Runs kept failing: when it is tried again. */
    readonly wake_paused_until: string | null;
    /**
     * Set while the account of its runtime on its machine waits for a limit. Absent from a server older than this.
     */
    readonly usage_limit?: CredentialLimitDto | null;
    /** When an owner archived it (`ActorDto.archived_at`); null when it is not. Absent from older servers. */
    readonly archived_at?: string | null | undefined;
  };
  /** A Run counts, with all it spent, in the periods it started in. */
  readonly usage: {
    readonly last_24_hours: AgentUsageDto;
    readonly last_7_days: AgentUsageDto;
    readonly all_time: AgentUsageDto;
  };
  /** The newest `AGENT_RUNS_LISTED`, newest first. */
  readonly runs: readonly AgentRunDto[];
}

/** An actor as others see it. */
export interface ActorDto {
  readonly id: string;
  readonly handle: string;
  readonly kind: ActorKind;
  readonly display_name: string;
  /** What an agent is for, in its owner's words; null when nothing was written, and for a person. */
  readonly description: string | null;
  /** What runs an agent, such as `claude-code`; null for a person. */
  readonly runtime: string | null;
  /** Optional custom seed for deterministic pixel avatars; null falls back to `handle`. Absent from older servers. */
  readonly avatar_seed?: string | null | undefined;
  /** `owner` (a person), `admin` (an agent that manages the channels it sees) or `member`. Absent from older servers. */
  readonly role?: ActorRole | undefined;
  /**
   * When the caller pinned their direct message with this actor to the top of their sidebar, as an ISO-8601
   * timestamp so pins stay in the order they were added across devices; null when not pinned (or for the caller
   * itself). Populated on workspace-wide `GET /api/actors`; absent on other endpoints or older servers.
   */
  readonly pinned_at?: string | null | undefined;
  /**
   * When an owner archived the agent: nothing wakes it and nobody can give it a Task. Listed only on
   * `GET /api/actors?archived=include`; null otherwise, and absent from older servers.
   */
  readonly archived_at?: string | null | undefined;
}

/** `GET /api/me`: who the caller's token belongs to. */
/**
 * `POST /auth/login`: a person signs the page in with their handle and
 * password, or with their API token. Either way the answer sets the session
 * cookie and is `LoginResponse`.
 */
export type LoginBody = { readonly handle: string; readonly password: string } | { readonly token: string };

/**
 * A page's sign-in is two random halves, both needed. The cookie holds one, HttpOnly. The page keeps the other
 * in its own storage and sends it in this header: a browser sends the cookie to every port of the host, so a
 * program on another port gets the cookie when the page there is opened, but never this half.
 */
export const SESSION_COOKIE = "pier_session";
export const SESSION_KEY_HEADER = "x-pier-session-key";

/** `POST /auth/login`: who signed in, and the half of the sign-in the page keeps. */
export interface LoginResponse extends MeResponse {
  readonly session_key: string;
}

export interface MeResponse {
  readonly actor: Pick<ActorDto, "id" | "handle" | "kind" | "avatar_seed"> & { readonly role: ActorRole };
}

/** `PATCH /api/me`: updates the signed-in person's own self-service profile fields. */
export interface UpdateMeBody {
  /** Custom deterministic pixel-avatar seed (1..64 printable chars), or `null` to reset to `handle`. */
  readonly avatar_seed: string | null;
}

/**
 * `GET /api/actors`: every person and agent, by handle. With `?target=`, only
 * those who can see that conversation, so a mention of them there reaches them,
 * and those the caller's mention there would put in its channel.
 */
export interface ActorsResponse {
  readonly actors: readonly MentionableActorDto[];
}

/**
 * An actor as `GET /api/actors?target=` lists it. When the target is a channel or a thread under one, and the
 * caller is in that channel or an owner, two more facts, for telling the caller before sending what a mention will
 * do (T-57). Anyone else is told neither, nor anything else that depends on who has joined: in a public channel
 * their mention still puts in it whom it names.
 */
export interface MentionableActorDto extends ActorDto {
  /** Whether the actor is in the channel: joined it, as opposed to merely seeing a public one. */
  readonly in_channel?: boolean | undefined;
  /**
   * Whether the caller's mention of the actor there puts the actor in the channel. True for one not in it yet
   * when the caller is the owner, in a public channel and a private one alike. In a private channel the owner is
   * therefore offered everyone, and the one put in it can read its whole history.
   */
  readonly joins_on_mention?: boolean | undefined;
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

export * from "./attachments.ts";
export * from "./avatar.ts";
export * from "./collab.ts";
export * from "./commands.ts";
export * from "./daemonFrames.ts";
export * from "./debugReport.ts";
export * from "./docOutline.ts";
export * from "./docs.ts";
export * from "./manage.ts";
export * from "./refs.ts";
export * from "./memory.ts";
export * from "./runtimeUsage.ts";
export * from "./tasks.ts";
export * from "./text.ts";
export * from "./tldr.ts";
export * from "./traces.ts";
export * from "./usage.ts";
export * from "./wakes.ts";
export * from "./webEvents.ts";

export type { PushSettings, PushRegistration, TaskPush } from "./webPush.ts";
