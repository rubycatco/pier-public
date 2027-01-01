/**
 * The server's end of the browser connections: WebSockets at `/ws/web` on the
 * HTTP server's own port (see `http/upgrades.ts`).
 *
 * A connection says who it is with its first frame, and from then on is told
 * when something changed that its actor may see. It is not told what: the
 * page asks the HTTP API, so there is one place that decides what an actor sees.
 * The one exception, what a Run at work is doing, is decided here by the same
 * rule, and only a connection whose sign-in still stands is told (T-1742).
 */

import type { IncomingMessage } from "node:http";

import { WebSocketServer, type WebSocket } from "ws";

import { parseFrame, webClientFrameSchema } from "@pier/shared/core";
import { HEARTBEAT_INTERVAL_MS, MAX_TASK_REFS_QUERIED, WEB_CLOSE_UNAUTHENTICATED, type WebServerFrame } from "@pier/shared/protocol";

import { operations, timeTick } from "../slowOperations.ts";
import { isOwner } from "../auth/permissions.ts";
import { authenticate, hashToken, type Actor } from "../auth/tokens.ts";
import { actorOfSession, isOwnOrigin, sessionCookieOf, sessionHash, signInsStanding } from "../auth/webSessions.ts";
import { actorsWhoSee } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import type { UpgradeHandler } from "../http/upgrades.ts";
import type { RunActivityEntry } from "../runs/runActivity.ts";
import { changedTaskRefs, type ChangedTasks } from "../tasks/changedTasks.ts";
import type { WakesUnchanged } from "../wakes/wakes.ts";

export interface WebHubOptions {
  readonly db: DbPool;
  readonly heartbeatMs?: number;
  /** How long a new connection has to send its token. */
  readonly authTimeoutMs?: number;
}

export interface WebHub {
  /** Takes an upgrade request for `WEB_SOCKET_PATH`. */
  readonly handleUpgrade: UpgradeHandler;
  /**
   * A message was stored in the conversation: every connected actor who may see it is told. With `WAKES_UNCHANGED` the
   * pages do not read the wakes again (T-2118).
   */
  conversationUpdated(conversationId: string, said?: WakesUnchanged): void;
  /** Receipts of messages in the conversation changed: everyone connected who can see it is told. */
  receiptsUpdated(conversationId: string): void;
  /** The channel was renamed: everyone connected who can see it is told. */
  channelRenamed(conversationId: string): void;
  /** A thread under a message of the conversation was deleted (T-1493): everyone connected who can see it is told. */
  threadDeleted(deleted: { readonly conversationId: string; readonly threadId: string; readonly rootSeq: number }): void;
  /** A Run started, ended, or changed between working and waiting: everyone connected is told. */
  runsChanged(): void;
  /**
   * Only what one Run at work, or a panel's model run, is doing changed: connected actors who may see its conversation
   * are told what `current` has, and nothing when it has none by the time they are known.
   */
  runActivityChanged(runId: string, conversationId: string, current: () => RunActivityEntry | undefined): void;
  /**
   * Tasks were made or changed: each connected actor is told which of them it may see, and nothing when it sees none.
   * Without `changed`, any may have: everyone connected is told that, and not which (T-2118).
   */
  tasksChanged(changed?: ChangedTasks): void;
  /** Which Tasks these actors see changed, as they joined or left a channel: tells their connections, and not which. */
  tasksChangedFor(actorIds: readonly string[]): void;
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
  /** How pull requests and issues stand on GitHub may have changed: the owner is told, who alone may read it here. */
  githubChanged(): void;
  /** Closes every connection. */
  close(): Promise<void>;
}

interface Connection {
  readonly socket: WebSocket;
  /** Set once the connection's token was accepted. */
  actorId?: string;
  /** Set with `actorId`: an owner is told of new records of what messages led to. */
  owner?: boolean;
  /** Set with `actorId`: what is stored of the token or sign-in it came with (`signInsStanding`). */
  signIn?: string;
  lastHeardAt: number;
}

/** Nothing a browser sends is long: a token, a heartbeat. */
const MAX_FRAME_BYTES = 16 * 1024;
const CLOSE_SHUTTING_DOWN = 1001;

const transmit = (socket: WebSocket, frame: WebServerFrame): void => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
};

/** What is stored of the credentials a connection signed in with. */
const signInOf = ({ token, session_key: key = "" }: { token?: string | undefined; session_key?: string | undefined }, request: IncomingMessage): string =>
  token === undefined ? sessionHash({ cookie: sessionCookieOf(request.headers.cookie) ?? "", key }) : hashToken(token);

export function createWebHub(options: WebHubOptions): WebHub {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const authTimeoutMs = options.authTimeoutMs ?? 10_000;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const connections = new Set<Connection>();
  /** The Runs whose activity is on its way to browsers, by id: where each works and how to read what it is doing. */
  const activityAsked = new Map<string, { readonly conversationId: string; readonly current: () => RunActivityEntry | undefined }>();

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
          connection.signIn = signInOf(frame, request);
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

  type SignedIn = Connection & { actorId: string; signIn: string };
  const signedIn = (): SignedIn[] =>
    [...connections].filter((connection): connection is SignedIn => connection.actorId !== undefined);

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

  /**
   * Tells who may know what the Run is doing. What came in while that was asked is not sent on the old answer: access
   * may have been taken back meanwhile. It is asked again, for the newest only, so a slow database is not asked more.
   */
  async function tellActivity(runId: string): Promise<void> {
    try {
      for (;;) {
        const asked = activityAsked.get(runId);
        const activity = asked?.current();
        const told = signedIn();
        if (asked === undefined || activity === undefined || told.length === 0) return;
        const [allowed, standing] = await Promise.all([
          actorsWhoSee(options.db, asked.conversationId, [...new Set(told.map(({ actorId }) => actorId))]),
          signInsStanding(options.db, [...new Set(told.map(({ signIn }) => signIn))]),
        ]);
        const now = activityAsked.get(runId)?.current();
        // Its turn has ended, which the browsers have been told: this would show in the next one.
        if (now === undefined) return;
        if (now.summary !== activity.summary || now.lastActivityAt !== activity.lastActivityAt) continue;
        const frame: WebServerFrame = {
          type: "run:status",
          activity: { run_id: runId, summary: now.summary, last_activity_at: now.lastActivityAt },
        };
        for (const { socket, actorId, signIn } of told) if (allowed.has(actorId) && standing.has(signIn)) transmit(socket, frame);
        return;
      }
    } finally {
      // At once: what comes in from here on is asked anew.
      activityAsked.delete(runId);
    }
  }

  return {
    handleUpgrade(request, socket, head) {
      sockets.handleUpgrade(request, socket, head, accept);
    },

    conversationUpdated(conversationId, said) {
      tellWhoSees(conversationId, { type: "conv:updated", conversation_id: conversationId, ...(said === undefined ? {} : { wakes_changed: said.wakesChanged }) });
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

    runActivityChanged(runId, conversationId, current) {
      const asking = activityAsked.has(runId);
      if (!asking && signedIn().length === 0) return;
      activityAsked.set(runId, { conversationId, current });
      if (asking) return;
      operations.exit(tellActivity, runId).catch((error: unknown) => console.error("Telling browsers what a Run is doing failed:", error));
    },

    tasksChanged(changed) {
      const anyTask = (): void => {
        for (const connection of signedIn()) transmit(connection.socket, { type: "task:updated" });
      };
      if (changed === undefined) return anyTask();
      const actorIds = [...new Set(signedIn().map((connection) => connection.actorId))];
      if (actorIds.length === 0) return;
      operations.exit(changedTaskRefs, options.db, changed, actorIds).then(
        (refsOf) => {
          for (const connection of signedIn()) {
            const refs = refsOf.get(connection.actorId);
            if (refs === undefined) continue;
            transmit(connection.socket, { type: "task:updated", ...(refs.length > MAX_TASK_REFS_QUERIED ? {} : { task_refs: refs }) });
          }
        },
        (error: unknown) => {
          // Told of any Task, a page reads too much; told nothing, it would show what is no longer so.
          console.error("Finding whom to tell of changed Tasks failed:", error);
          anyTask();
        },
      );
    },

    tasksChangedFor(actorIds) {
      for (const connection of signedIn()) if (actorIds.includes(connection.actorId)) transmit(connection.socket, { type: "task:updated" });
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

    githubChanged() {
      for (const connection of signedIn()) if (connection.owner === true) transmit(connection.socket, { type: "github:updated" });
    },

    async close() {
      clearInterval(heartbeat);
      for (const { socket } of connections) socket.close(CLOSE_SHUTTING_DOWN, "The server is shutting down");
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
