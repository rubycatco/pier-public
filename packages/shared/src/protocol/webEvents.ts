/**
 * What a browser and the server say to each other over the WebSocket at
 * `/ws/web`: one JSON object per message, told apart by `type`.
 *
 * The server only says that something changed, not what: the page then asks
 * the HTTP API, which decides what this actor may see. The one exception is
 * what a Run at work is doing now (`RunStatusEvent.activity`). A page that was
 * disconnected has missed events, so on every `ready` it asks for everything
 * again (docs/SUBSTRATE_AND_STACK.md §2.4).
 */

import type { PingFrame, PongFrame, RunActivityReport } from "./daemonFrames.ts";
import type { ActorKind } from "./index.ts";

export const WEB_SOCKET_PATH = "/ws/web";

/** Close code of a connection whose token was refused, or that sent none in time. Reconnecting with the same token is pointless. */
export const WEB_CLOSE_UNAUTHENTICATED = 4401;

// --- Browser to server ---

/**
 * The first frame of every connection. A browser cannot put a token in the
 * headers of a WebSocket, and a token in the URL would end up in logs.
 */
export interface WebAuthFrame {
  readonly type: "auth";
  /** The actor's API token. Without one, the page's sign-in cookie, sent with the upgrade request, says who it is. */
  readonly token?: string | undefined;
  /** Without a token: the page's half of its sign-in, the cookie holding the other. */
  readonly session_key?: string | undefined;
}

export type WebClientFrame = WebAuthFrame | PingFrame | PongFrame;

// --- Server to browser ---

/** The token was accepted. Events follow from now on; what happened before must be fetched. */
export interface WebReadyFrame {
  readonly type: "ready";
  readonly actor: { readonly id: string; readonly handle: string; readonly kind: ActorKind };
}

/**
 * A message was stored in a conversation this actor may see.
 *
 * With `wakes_changed: false`, no wake changed with it, so the page need not ask `GET /api/wakes` again (T-2118). It is
 * said only when that is certain. Without it, wakes may have changed: one was set, called off or came due, or closing a
 * Task or archiving a channel called some off.
 */
export interface ConversationUpdatedEvent {
  readonly type: "conv:updated";
  readonly conversation_id: string;
  readonly wakes_changed?: false | undefined;
}

/**
 * A channel this actor may see was renamed: `GET /api/channels` lists it by its new name, and a page that shows it by
 * its old name moves to the new one. Its old name still names it (`former_names`).
 */
export interface ChannelRenamedEvent {
  readonly type: "channel:renamed";
  readonly conversation_id: string;
}

/**
 * The owner deleted a thread under a message of `conversation_id`, a conversation this actor may see (T-1493): the
 * thread `thread_id` is gone, and the message at `root_seq` is now an event without its text. A page that shows either
 * reads them again; one that missed this, as while it was offline, reads what it shows again on `ready`.
 */
export interface ThreadDeletedEvent {
  readonly type: "thread:deleted";
  readonly conversation_id: string;
  readonly thread_id: string;
  readonly root_seq: number;
}

/**
 * Someone a message was meant for received or read it: the receipts of the conversation's messages changed,
 * not the messages. `GET /api/conversations/:target/receipts` has them.
 */
export interface ReceiptsUpdatedEvent {
  readonly type: "conv:receipts";
  readonly conversation_id: string;
}

/** What a Run at work, or a panel's model run, is doing now: `run_id` is the `id` of its row in `GET /api/runs`. */
export interface RunActivityUpdate extends RunActivityReport {
  readonly run_id: string;
}

/**
 * A Run started, ended, or changed between working and waiting: `GET /api/runs` has the details.
 *
 * With `activity`, only what one Run is doing changed, every few seconds for each Run at work, and this is it (T-1742):
 * the server keeps it in memory, so reading every live Run from the database again for it is waste. Only connections
 * whose sign-in still stands and whose actor may see the Run's conversation are told. A page that does not know the
 * field asks for the Runs again, as for any `run:status`.
 */
export interface RunStatusEvent {
  readonly type: "run:status";
  readonly activity?: RunActivityUpdate | undefined;
}

/**
 * A Task was made or changed: `GET /api/tasks` has the details.
 *
 * With `task_refs`, only those Tasks changed (T-2118): one to `MAX_TASK_REFS_QUERIED` of them, ascending, and only those
 * this connection's actor may see; an actor who sees none of them is told nothing. Tasks that depend on one whose status
 * or title changed are among them, since their rows show it. `GET /api/tasks?status=all&ref=` reads just those rows; one
 * asked for and not answered is no longer visible.
 *
 * Without it, any Task may have changed, or which of them, and which wakes, the actor sees: the page asks for all it
 * shows again.
 */
export interface TaskUpdatedEvent {
  readonly type: "task:updated";
  /** `T-42`, ... Absent when the change is not about certain Tasks, or about too many to name. */
  readonly task_refs?: readonly string[] | undefined;
}

/**
 * A Doc was made or changed, or its comments were: `GET /api/docs` and the Doc's own requests
 * have the details. With `doc_ref`, only that Doc changed, and only connections whose actor may see it are told
 * (T-700): the page asks again for its lists and for that Doc's own requests. Without it, any Doc may have changed
 * (an actor's pins, who is in a channel), and the page asks again for every Doc it shows.
 */
export interface DocUpdatedEvent {
  readonly type: "doc:updated";
  /** `D-12`: the one Doc that changed. Absent when the change is not about one Doc. */
  readonly doc_ref?: string | undefined;
}

/**
 * An actor's profile changed (such as their avatar seed) or the caller's personal direct-message pins changed:
 * `GET /api/actors` and `GET /api/me` have the details.
 */
export interface ActorsUpdatedEvent {
  readonly type: "actors:updated";
}

/**
 * The caller's channel list or personal channel preferences (such as pinned channels) changed:
 * `GET /api/channels` has the details.
 */
export interface ChannelsUpdatedEvent {
  readonly type: "channels:updated";
}

/**
 * The caller's personal unread counts or inbox state changed (such as reading a Doc or conversation,
 * or pinning a Doc or direct message): `GET /api/inbox` has the details.
 */
export interface InboxUpdatedEvent {
  readonly type: "inbox:updated";
}

/**
 * Something new was recorded of what messages led to (`GET /api/debug/traces`). Sent to owners only, on the
 * web page; it says nothing of what.
 */
export interface TraceRecordedEvent {
  readonly type: "trace:new";
}

/**
 * GitHub rang since the page read how pull requests and issues stand: `GET /api/github/items` may answer otherwise now
 * for those on screen. Sent to the owner only, whom alone that answers, at most twice a minute; it says nothing of what.
 */
export interface GithubUpdatedEvent {
  readonly type: "github:updated";
}

export type WebServerFrame =
  | WebReadyFrame
  | ConversationUpdatedEvent
  | ReceiptsUpdatedEvent
  | ChannelRenamedEvent
  | ThreadDeletedEvent
  | RunStatusEvent
  | TaskUpdatedEvent
  | DocUpdatedEvent
  | ActorsUpdatedEvent
  | ChannelsUpdatedEvent
  | InboxUpdatedEvent
  | TraceRecordedEvent
  | GithubUpdatedEvent
  | PingFrame
  | PongFrame;

// --- Why the page reads ---

/** What starts a read on its own (T-1351): see `FETCH_CAUSES`. */
const FIRST_CAUSES = [
  // A server event: `task:updated`, `conv:updated`, `conv:receipts`, `channel:renamed`, `run:status`, `doc:updated`,
  // `actors:updated`, `channels:updated`, `inbox:updated`, `trace:new`, `github:updated`.
  "task",
  "conv",
  "receipts",
  "renamed",
  "run",
  "doc",
  "actors",
  "channels",
  "inbox",
  "trace",
  "github",
  // Everything again: the socket said `ready`; the page came back and the socket answered; who is signed in was
  // confirmed after an outage.
  "ready",
  "resume",
  "verified",
  // The query library's own: the browser came back online; the page came into view.
  "reconnect",
  "focus",
  // A timer of the page's own.
  "poll",
] as const;

/** A cause that starts reads on its own, rather than naming how reads asked for together were made. */
export type FirstFetchCause = (typeof FIRST_CAUSES)[number];

/**
 * Why the web page asks the HTTP API again (T-1351). A GET the page makes because of one of these sends its name in
 * `FETCH_CAUSE_HEADER`, and the server writes it on that request's log line when the request was slow, so the slow
 * reads can be put down to what started them. Fixed names only, never a target or a query: a read the page cannot put
 * down to exactly one of them (opening a page, a button, a retry) sends none, and the server drops a name not listed.
 *
 * `batch`: one fetch asked for by more than one cause together. A query asked for while a fetch of it is on its way is
 * fetched once more after that fetch settles: `followup.<cause>` when everything that asked meanwhile had that one
 * cause, `followup` when the askers had several causes or one not known.
 */
export const FETCH_CAUSES: readonly FetchCause[] = /* @__PURE__ */ listFetchCauses();

/** Built by a call marked pure, so that the web bundle, which reads none of the list, leaves it out (T-1351). */
function listFetchCauses(): readonly FetchCause[] {
  return [...FIRST_CAUSES, "batch", "followup", ...FIRST_CAUSES.map((cause) => `followup.${cause}` as const)];
}

export type FetchCause = FirstFetchCause | "batch" | "followup" | `followup.${FirstFetchCause}`;

export const FETCH_CAUSE_HEADER = "x-pier-cause";
