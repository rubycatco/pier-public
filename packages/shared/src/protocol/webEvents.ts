/**
 * What a browser and the server say to each other over the WebSocket at
 * `/ws/web`: one JSON object per message, told apart by `type`.
 *
 * The server only says that something changed, never what: the page then asks
 * the HTTP API, which decides what this actor may see. A page that was
 * disconnected has missed events, so on every `ready` it asks for everything
 * again (docs/SUBSTRATE_AND_STACK.md §2.4).
 */

import type { PingFrame, PongFrame } from "./daemonFrames.ts";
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

/** A message was stored in a conversation this actor may see. */
export interface ConversationUpdatedEvent {
  readonly type: "conv:updated";
  readonly conversation_id: string;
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
 * Someone a message was meant for received or read it: the receipts of the conversation's messages changed,
 * not the messages. `GET /api/conversations/:target/receipts` has them.
 */
export interface ReceiptsUpdatedEvent {
  readonly type: "conv:receipts";
  readonly conversation_id: string;
}

/** A Run started, ended, or changed between working and waiting: `GET /api/runs` has the details. */
export interface RunStatusEvent {
  readonly type: "run:status";
}

/**
 * A Task was made or changed: `GET /api/tasks` has the details. It names no Task, because a change
 * to one also changes whether the Tasks that depend on it are held up, and each of those has an
 * audience of its own.
 */
export interface TaskUpdatedEvent {
  readonly type: "task:updated";
}

/**
 * A Doc was made or changed, or its comments were: `GET /api/docs` and the Doc's own requests have
 * the details. It names no Doc, as `task:updated` names no Task: the page asks again for what it shows.
 */
export interface DocUpdatedEvent {
  readonly type: "doc:updated";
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
 * Something new was recorded of what messages led to (`GET /api/debug/traces`). Sent to owners only, who
 * alone may read those records; it says nothing of what.
 */
export interface TraceRecordedEvent {
  readonly type: "trace:new";
}

export type WebServerFrame =
  | WebReadyFrame
  | ConversationUpdatedEvent
  | ReceiptsUpdatedEvent
  | ChannelRenamedEvent
  | RunStatusEvent
  | TaskUpdatedEvent
  | DocUpdatedEvent
  | ActorsUpdatedEvent
  | ChannelsUpdatedEvent
  | InboxUpdatedEvent
  | TraceRecordedEvent
  | PingFrame
  | PongFrame;
