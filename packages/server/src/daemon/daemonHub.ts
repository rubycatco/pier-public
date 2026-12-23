/**
 * The server's end of the daemon connections: WebSockets at `/daemon/connect`
 * on the HTTP server's own port (see `http/upgrades.ts`), one per runner.
 *
 * A daemon authenticates with its runner token when it connects. A runner has
 * one connection: a newer one replaces the older, which is closed and whose
 * late frames are ignored, so a daemon that reconnects through a half-dead
 * socket never speaks twice. Either side gives up on a connection that stays
 * silent for three heartbeats.
 *
 * A connection that brought something the server could not record is given up too (T-1596): a `runner:welcome` on it
 * would have the daemon forget what was not stored. The daemon sends it again once it has reconnected.
 */

import { WebSocketServer, type WebSocket } from "ws";

import { daemonFrameSchema, parseFrame } from "@pier/shared/core";
import { DAEMON_FRAME_MAX_BYTES, HEARTBEAT_INTERVAL_MS, type DaemonFrame, type ServerFrame } from "@pier/shared/protocol";

import { timeTick } from "../slowOperations.ts";
import { authenticateRunner } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { refuseUpgrade, type UpgradeHandler } from "../http/upgrades.ts";

/** One connection of a runner's daemon, for those who handle what it brought later. */
export interface DaemonConnection {
  /** Whether it is still the one the runner speaks on: not closed, replaced or given up. */
  isCurrent(): boolean;
  /**
   * What it brought could not be recorded. At once, the runner has no connection: nothing more of this one is read or
   * answered. It is closed after a wait that doubles each time until a `runner:welcome` is sent, so that a daemon
   * which reconnects at once cannot do so without pause. Does nothing when it is no longer current.
   */
  giveUp(): void;
}

export interface DaemonHubOptions {
  readonly db: DbPool;
  /** A frame from the runner's current connection. Heartbeats are answered here and not passed on. */
  readonly onFrame: (runnerId: string, frame: Exclude<DaemonFrame, { type: "ping" | "pong" }>, connection: DaemonConnection) => void;
  /**
   * The runner's connection is gone, given up, or was replaced by a new one that has yet to say `runner:ready`. `restarting`
   * when it went because this server is restarting: it closes with 1012, and the daemon reconnects at once and sends
   * again what it had not had answered.
   */
  readonly onDisconnect: (runnerId: string, how: { readonly restarting: boolean }) => void;
  readonly heartbeatMs?: number;
  /** The wait before a connection given up is closed: `baseMs` the first time, doubled up to `maxMs`. */
  readonly giveUpWait?: GiveUpWait | undefined;
}

export interface GiveUpWait {
  readonly baseMs: number;
  readonly maxMs: number;
}

export interface DaemonHub {
  /** Takes an upgrade request for `DAEMON_CONNECT_PATH`. */
  readonly handleUpgrade: UpgradeHandler;
  /** Sends a frame to the runner's daemon. False when it has no connection. */
  send(runnerId: string, frame: ServerFrame): boolean;
  /** Whether the runner's daemon is connected now. */
  isConnected(runnerId: string): boolean;
  /** Closes every connection. */
  close(): Promise<void>;
}

interface Connection {
  readonly socket: WebSocket;
  lastHeardAt: number;
}

const CLOSE_REPLACED = 4001;
/** Internal Error: what the connection brought could not be recorded. */
const CLOSE_NOT_RECORDED = 1011;
/** Service Restart: this server is going away and another, or this one restarted, takes the daemon at once. */
export const CLOSE_RESTARTING = 1012;
/** As a daemon waits between its own attempts (packages/daemon/src/link/serverLink.ts). */
const GIVE_UP_WAIT: GiveUpWait = { baseMs: 500, maxMs: 15_000 };

const transmit = (socket: WebSocket, frame: ServerFrame): void => socket.send(JSON.stringify(frame));

/**
 * The frame with every NUL in its texts written out as `\u0000`. PostgreSQL stores none, so a frame with one, such as a
 * turn's end quoting a runtime's error, would fail to be recorded however often it came. Done here and not in the
 * daemon, as one may be kept by a daemon older than this. `data` is the frame as it came, where JSON escapes a NUL.
 */
function withoutNul<F extends DaemonFrame>(frame: F, data: string): F {
  if (!data.includes("\\u0000")) return frame;
  return JSON.parse(JSON.stringify(frame), (_key, value: unknown) => (typeof value === "string" ? value.replaceAll("\0", "\\u0000") : value)) as F;
}

export function createDaemonHub(options: DaemonHubOptions): DaemonHub {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: DAEMON_FRAME_MAX_BYTES });
  const connections = new Map<string, Connection>();
  /** How many of a runner's connections were given up since it was last sent a `runner:welcome`. */
  const givenUp = new Map<string, number>();
  const { baseMs, maxMs } = options.giveUpWait ?? GIVE_UP_WAIT;
  let closing = false;

  const giveUp = (runnerId: string, socket: WebSocket): void => {
    const times = (givenUp.get(runnerId) ?? 0) + 1;
    givenUp.set(runnerId, times);
    const wait = Math.min(baseMs * 2 ** Math.min(times - 1, 20), maxMs);
    console.error(`Runner ${runnerId} takes no work until what it reports can be recorded; its connection is closed in ${wait} ms, for it to report again (${times} in a row).`);
    connections.delete(runnerId);
    options.onDisconnect(runnerId, { restarting: false });
    // This socket only: by then the runner may be back on another.
    const timer = setTimeout(() => socket.close(CLOSE_NOT_RECORDED, "What the daemon reported could not be recorded"), wait);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  };

  const accept = (runnerId: string, socket: WebSocket): void => {
    const connection: Connection = { socket, lastHeardAt: Date.now() };
    const isCurrent = (): boolean => connections.get(runnerId) === connection;
    const handle: DaemonConnection = {
      isCurrent,
      giveUp: () => {
        if (isCurrent()) giveUp(runnerId, socket);
      },
    };

    const previous = connections.get(runnerId);
    connections.set(runnerId, connection);
    if (previous !== undefined) {
      options.onDisconnect(runnerId, { restarting: false });
      previous.socket.close(CLOSE_REPLACED, "Replaced by a newer connection of the same runner");
    }

    socket.on("message", (data) => {
      if (!isCurrent()) return;
      connection.lastHeardAt = Date.now();
      const text = data.toString();
      const parsed = parseFrame(daemonFrameSchema, text);
      if (!parsed.ok) {
        console.warn(`Runner ${runnerId} sent a frame the server does not understand: ${parsed.message}`);
        return;
      }
      if (parsed.value.type === "ping") transmit(socket, { type: "pong" });
      else if (parsed.value.type !== "pong") options.onFrame(runnerId, withoutNul(parsed.value, text), handle);
    });
    socket.on("error", (error) => console.warn(`Runner ${runnerId}'s connection failed: ${error.message}`));
    socket.on("close", (code) => {
      if (!isCurrent()) return;
      connections.delete(runnerId);
      options.onDisconnect(runnerId, { restarting: closing || code === CLOSE_RESTARTING });
    });
  };

  const handleUpgrade: UpgradeHandler = (request, socket, head) => {
    authenticateRunner(options.db, request.headers.authorization).then(
      (runnerId) => {
        if (runnerId === undefined) return refuseUpgrade(socket, 401, "Unauthorized");
        sockets.handleUpgrade(request, socket, head, (accepted) => accept(runnerId, accepted));
      },
      (error: unknown) => {
        console.error("Authenticating a daemon connection failed:", error);
        refuseUpgrade(socket, 500, "Internal Server Error");
      },
    );
  };

  const ping = () => {
    const silentSince = Date.now() - 3 * heartbeatMs;
    for (const { socket, lastHeardAt } of connections.values()) {
      // `terminate` fires `close`, which reports the disconnect.
      if (lastHeardAt < silentSince) socket.terminate();
      else transmit(socket, { type: "ping" });
    }
  };
  const heartbeat = setInterval(() => timeTick("daemon_heartbeat", ping), heartbeatMs);
  heartbeat.unref();

  return {
    handleUpgrade,

    isConnected: (runnerId) => connections.has(runnerId),
    send(runnerId, frame) {
      const connection = connections.get(runnerId);
      if (connection === undefined || connection.socket.readyState !== connection.socket.OPEN) return false;
      transmit(connection.socket, frame);
      if (frame.type === "runner:welcome") givenUp.delete(runnerId);
      return true;
    },

    async close() {
      closing = true;
      clearInterval(heartbeat);
      // Also those given up and not closed yet.
      for (const socket of sockets.clients) socket.close(CLOSE_RESTARTING, "The server is restarting");
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
