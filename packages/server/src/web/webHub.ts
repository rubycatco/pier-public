/**
 * The server's end of the browser connections: WebSockets at `/ws/web` on the
 * HTTP server's own port (see `http/upgrades.ts`).
 *
 * A connection says who it is with its first frame, and from then on is told
 * when something changed that its actor may see. It is never told what: the
 * page asks the HTTP API, so there is one place that decides what an actor sees.
 */

import type { IncomingMessage } from "node:http";

import { WebSocketServer, type WebSocket } from "ws";

import { parseFrame, webClientFrameSchema } from "@pier/shared/core";
import { HEARTBEAT_INTERVAL_MS, WEB_CLOSE_UNAUTHENTICATED, type WebServerFrame } from "@pier/shared/protocol";

import { operations, timeTick } from "../slowOperations.ts";
import { isOwner } from "../auth/permissions.ts";
import { authenticate, type Actor } from "../auth/tokens.ts";
import { actorOfSession, isOwnOrigin, sessionCookieOf } from "../auth/webSessions.ts";
import { actorsWhoSee } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import type { UpgradeHandler } from "../http/upgrades.ts";

export interface WebHubOptions {
  readonly db: DbPool;
  readonly heartbeatMs?: number;
  /** How long a new connection has to send its token. */
  readonly authTimeoutMs?: number;
}

export interface WebHub {
  /** Takes an upgrade request for `WEB_SOCKET_PATH`. */
  readonly handleUpgrade: UpgradeHandler;
  /** A message was stored in the conversation: every connected actor who may see it is told. */
  conversationUpdated(conversationId: string): void;
  /** Receipts of messages in the conversation changed: everyone connected who can see it is told. */
  receiptsUpdated(conversationId: string): void;
  /** The channel was renamed: everyone connected who can see it is told. */
  channelRenamed(conversationId: string): void;
  /** A thread under a message of the conversation was deleted (T-1493): everyone connected who can see it is told. */
  threadDeleted(deleted: { readonly conversationId: string; readonly threadId: string; readonly rootSeq: number }): void;
  /** A Run started, ended, or changed between working and waiting: everyone connected is told. */
  runsChanged(): void;
  /** A Task was made or changed: everyone connected is told that one was, and not which. */
  tasksChanged(): void;
  /** Docs, or personal Doc preferences, changed, and not one Doc's alone: tells that actor's connections, or everyone when omitted. */
  docsChanged(actorId?: string): void;
  /** One Doc, its text or comments changed: tells, naming it, only connected actors who may see it (T-700). */
  docChanged(doc: { readonly ref: string; readonly conversationId: string }): void;
  /** An actor's profile or personal DM pins changed: tells that actor's connections, or everyone when omitted. */
  actorsChanged(actorId?: string): void;
  /** Channels or personal channel preferences changed: tells that actor's connections, or everyone when omitted. */
  channelsChanged(actorId?: string): void;
  /**
   * A channel was archived or unarchived, someone joined or left it, or began or stopped watching it or following a
   * thread in it: tells only connected actors who may see it.
   */
  channelsChangedFor(conversationId: string): void;
  /** An actor's personal unread counts or inbox state changed: tells that actor's connections. */
  inboxChanged(actorId: string): void;
  /** Something new was recorded of what messages led to: owners are told, who alone may read it. */
  tracesChanged(): void;
  /** Closes every connection. */
  close(): Promise<void>;
}

interface Connection {
  readonly socket: WebSocket;
  /** Set once the connection's token was accepted. */
  actorId?: string;
  /** Set with `actorId`: an owner is told of new records of what messages led to. */
  owner?: boolean;
  lastHeardAt: number;
}

/** Nothing a browser sends is long: a token, a heartbeat. */
const MAX_FRAME_BYTES = 16 * 1024;
const CLOSE_SHUTTING_DOWN = 1001;

const transmit = (socket: WebSocket, frame: WebServerFrame): void => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
};

export function createWebHub(options: WebHubOptions): WebHub {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const authTimeoutMs = options.authTimeoutMs ?? 10_000;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const connections = new Set<Connection>();

  /**
   * Who the `auth` frame says the connection is: the actor of its API token,
   * or without one, of the sign-in: the cookie the upgrade request carried and the key in the frame, when
   * that request came from this server's own page.
   */
  const whoIs = ({ token, session_key: sessionKey }: { token?: string | undefined; session_key?: string | undefined }, request: IncomingMessage): Promise<Actor | undefined> => {
    // An API token only: a daemon's runner token does not make a browser a Run.
    if (token !== undefined) return authenticate(options.db, `Bearer ${token}`, undefined);
    if (!isOwnOrigin(request.headers.origin, request.headers.host)) return Promise.resolve(undefined);
    return actorOfSession(options.db, sessionCookieOf(request.headers.cookie), sessionKey);
  };

  const accept = (socket: WebSocket, request: IncomingMessage): void => {
    const connection: Connection = { socket, lastHeardAt: Date.now() };
    connections.add(connection);
    let authenticating = false;
    const refuse = (): void => socket.close(WEB_CLOSE_UNAUTHENTICATED, "Send a valid token first");
    const authTimer = setTimeout(() => {
      if (connection.actorId === undefined) refuse();
    }, authTimeoutMs);

    socket.on("message", (data) => {
      connection.lastHeardAt = Date.now();
      const parsed = parseFrame(webClientFrameSchema, data.toString());
      if (!parsed.ok) return;
      const frame = parsed.value;
      if (frame.type === "ping") return transmit(socket, { type: "pong" });
      if (frame.type !== "auth" || authenticating || connection.actorId !== undefined) return;

      authenticating = true;
      whoIs(frame, request).then(
        (actor) => {
          if (actor === undefined) return refuse();
          connection.actorId = actor.id;
          connection.owner = isOwner(actor);
          transmit(socket, { type: "ready", actor: { id: actor.id, handle: actor.handle, kind: actor.kind } });
        },
        (error: unknown) => {
          console.error("Authenticating a browser connection failed:", error);
          socket.close(1011, "The server failed to check the token");
        },
      );
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(authTimer);
      connections.delete(connection);
    });
  };

  const ping = () => {
    const silentSince = Date.now() - 3 * heartbeatMs;
    for (const { socket, lastHeardAt } of connections) {
      if (lastHeardAt < silentSince) socket.terminate();
      else transmit(socket, { type: "ping" });
    }
  };
  const heartbeat = setInterval(() => timeTick("web_heartbeat", ping), heartbeatMs);
  heartbeat.unref();

  const signedIn = (): (Connection & { actorId: string })[] =>
    [...connections].filter((connection): connection is Connection & { actorId: string } => connection.actorId !== undefined);

  function tellWhoSees(conversationId: string, frame: WebServerFrame): void {
    const actorIds = [...new Set(signedIn().map((connection) => connection.actorId))];
    if (actorIds.length === 0) return;
    operations.exit(actorsWhoSee, options.db, conversationId, actorIds).then(
      (allowed) => {
        // Whoever signed in while the question was out fetches everything anyway.
        for (const connection of signedIn()) {
          if (allowed.has(connection.actorId)) transmit(connection.socket, frame);
        }
      },
      (error: unknown) => console.error(`Telling browsers ${frame.type} failed:`, error),
    );
  }

  return {
    handleUpgrade(request, socket, head) {
      sockets.handleUpgrade(request, socket, head, accept);
    },

    conversationUpdated(conversationId) {
      tellWhoSees(conversationId, { type: "conv:updated", conversation_id: conversationId });
    },

    receiptsUpdated(conversationId) {
      tellWhoSees(conversationId, { type: "conv:receipts", conversation_id: conversationId });
    },

    channelRenamed(conversationId) {
      tellWhoSees(conversationId, { type: "channel:renamed", conversation_id: conversationId });
    },

    threadDeleted({ conversationId, threadId, rootSeq }) {
      tellWhoSees(conversationId, { type: "thread:deleted", conversation_id: conversationId, thread_id: threadId, root_seq: rootSeq });
    },

    runsChanged() {
      for (const connection of signedIn()) transmit(connection.socket, { type: "run:status" });
    },

    tasksChanged() {
      for (const connection of signedIn()) transmit(connection.socket, { type: "task:updated" });
    },

    docsChanged(actorId) {
      for (const connection of signedIn()) {
        if (actorId === undefined || connection.actorId === actorId) {
          transmit(connection.socket, { type: "doc:updated" });
        }
      }
    },

    docChanged({ ref, conversationId }) {
      // Its ref would tell who may not see the Doc that it is there (DESIGN §4.1): they are not told.
      tellWhoSees(conversationId, { type: "doc:updated", doc_ref: ref });
    },

    actorsChanged(actorId) {
      for (const connection of signedIn()) {
        if (actorId === undefined || connection.actorId === actorId) {
          transmit(connection.socket, { type: "actors:updated" });
        }
      }
    },

    channelsChanged(actorId) {
      for (const connection of signedIn()) {
        if (actorId === undefined || connection.actorId === actorId) {
          transmit(connection.socket, { type: "channels:updated" });
        }
      }
    },

    channelsChangedFor(conversationId) {
      const actorIds = [...new Set(signedIn().map((connection) => connection.actorId))];
      if (actorIds.length === 0) return;
      operations.exit(actorsWhoSee, options.db, conversationId, actorIds).then(
        (allowed) => {
          for (const connection of signedIn()) {
            if (allowed.has(connection.actorId)) transmit(connection.socket, { type: "channels:updated" });
          }
        },
        (error: unknown) => console.error("Telling browsers channels:updated failed:", error),
      );
    },

    inboxChanged(actorId) {
      for (const connection of signedIn()) {
        if (connection.actorId === actorId) transmit(connection.socket, { type: "inbox:updated" });
      }
    },

    tracesChanged() {
      for (const connection of signedIn()) if (connection.owner === true) transmit(connection.socket, { type: "trace:new" });
    },

    async close() {
      clearInterval(heartbeat);
      for (const { socket } of connections) socket.close(CLOSE_SHUTTING_DOWN, "The server is shutting down");
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
