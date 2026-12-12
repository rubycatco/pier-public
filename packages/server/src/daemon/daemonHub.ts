/**
 * The server's end of the daemon connections: WebSockets at `/daemon/connect`
 * on the HTTP server's own port (see `http/upgrades.ts`), one per runner.
 *
 * A daemon authenticates with its runner token when it connects. A runner has
 * one connection: a newer one replaces the older, which is closed and whose
 * late frames are ignored, so a daemon that reconnects through a half-dead
 * socket never speaks twice. Either side gives up on a connection that stays
 * silent for three heartbeats.
 */

import { WebSocketServer, type WebSocket } from "ws";

import { daemonFrameSchema, parseFrame } from "@pier/shared/core";
import { HEARTBEAT_INTERVAL_MS, type DaemonFrame, type ServerFrame } from "@pier/shared/protocol";

import { timeTick } from "../slowOperations.ts";
import { authenticateRunner } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { refuseUpgrade, type UpgradeHandler } from "../http/upgrades.ts";

export interface DaemonHubOptions {
  readonly db: DbPool;
  /** A frame from the runner's current connection. Heartbeats are answered here and not passed on. */
  readonly onFrame: (runnerId: string, frame: Exclude<DaemonFrame, { type: "ping" | "pong" }>) => void;
  /** The runner's connection is gone, or was replaced by a new one that has yet to say `runner:ready`. */
  readonly onDisconnect: (runnerId: string) => void;
  readonly heartbeatMs?: number;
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

const MAX_FRAME_BYTES = 1_000_000;
const CLOSE_REPLACED = 4001;
const CLOSE_SHUTTING_DOWN = 1001;

const transmit = (socket: WebSocket, frame: ServerFrame): void => socket.send(JSON.stringify(frame));

export function createDaemonHub(options: DaemonHubOptions): DaemonHub {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const connections = new Map<string, Connection>();

  const accept = (runnerId: string, socket: WebSocket): void => {
    const connection: Connection = { socket, lastHeardAt: Date.now() };
    const isCurrent = (): boolean => connections.get(runnerId) === connection;

    const previous = connections.get(runnerId);
    connections.set(runnerId, connection);
    if (previous !== undefined) {
      options.onDisconnect(runnerId);
      previous.socket.close(CLOSE_REPLACED, "Replaced by a newer connection of the same runner");
    }

    socket.on("message", (data) => {
      if (!isCurrent()) return;
      connection.lastHeardAt = Date.now();
      const parsed = parseFrame(daemonFrameSchema, data.toString());
      if (!parsed.ok) {
        console.warn(`Runner ${runnerId} sent a frame the server does not understand: ${parsed.message}`);
        return;
      }
      if (parsed.value.type === "ping") transmit(socket, { type: "pong" });
      else if (parsed.value.type !== "pong") options.onFrame(runnerId, parsed.value);
    });
    socket.on("error", (error) => console.warn(`Runner ${runnerId}'s connection failed: ${error.message}`));
    socket.on("close", () => {
      if (!isCurrent()) return;
      connections.delete(runnerId);
      options.onDisconnect(runnerId);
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
      return true;
    },

    async close() {
      clearInterval(heartbeat);
      for (const { socket } of connections.values()) socket.close(CLOSE_SHUTTING_DOWN, "The server is shutting down");
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
