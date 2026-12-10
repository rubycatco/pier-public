/**
 * The daemon's connection to the server: a WebSocket that is kept open, and
 * reopened whenever it drops.
 *
 * The link announces the daemon with `runner:ready` each time it connects.
 * Frames that report something the server cannot work out for itself (a turn's
 * end, a Run's stop) wait for the next connection when there is none; the rest
 * are only worth sending now.
 *
 * A frame written to a connection that is going down may never arrive, and
 * nothing says so. Frames sent with `repeatAs` are therefore sent again at the
 * start of each later connection, until the server has answered one of those
 * connections' announcements: it reads frames in order, so its `runner:welcome`
 * means it has read everything sent before the announcement.
 */

import WebSocket from "ws";

import { parseFrame, serverFrameSchema } from "@pier/shared/core";
import {
  DAEMON_CONNECT_PATH,
  HEARTBEAT_INTERVAL_MS,
  type DaemonFrame,
  type RunnerReadyFrame,
  type ServerFrame,
} from "@pier/shared/protocol";

export interface ServerLinkOptions {
  /** Base URL of the Pier server, such as `http://127.0.0.1:3000`. */
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** The announcement to send on each new connection, as things stand at that moment. */
  readonly ready: () => RunnerReadyFrame;
  /** A frame from the server. Heartbeats are answered here and not passed on. */
  readonly onFrame: (frame: ServerFrame) => void;
  readonly heartbeatMs?: number;
  /** Wait before the first reconnection attempt; doubled after each failure, up to `reconnectMaxMs`. */
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
}

export interface ServerLink {
  readonly connected: boolean;
  /**
   * Sends a frame. With `keep`, a frame that cannot be sent now is sent once the link is back.
   * With `repeatAs`, it is also sent again at the start of each later connection until the server has
   * answered an announcement that followed it; a later frame of the same name takes its place. The server
   * must take such a frame twice as it takes it once.
   */
  send(frame: DaemonFrame, options?: { readonly keep: boolean; readonly repeatAs?: string }): void;
  /** Closes the link for good, after trying to send `last`. */
  close(last?: DaemonFrame): Promise<void>;
}

/** Enough for every Run of a busy machine to end while the server is away, and for the ends of a long connection's latest Runs. */
const MAX_KEPT_FRAMES = 1_000;

interface KeptFrame {
  readonly frame: DaemonFrame;
  readonly repeatAs: string | undefined;
}

export function connectToServer(options: ServerLinkOptions): ServerLink {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const reconnectBaseMs = options.reconnectBaseMs ?? 500;
  const reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
  const url = new URL(DAEMON_CONNECT_PATH, options.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  /** In the order they were sent. Those without `repeatAs` are here only while there is no connection. */
  let kept: KeptFrame[] = [];
  /** What was sent before this connection's announcement, and is known to have arrived once the server answers it. */
  let announcedAfter: ReadonlySet<KeptFrame> = new Set();
  let socket: WebSocket | undefined;
  let open = false;
  let closed = false;
  let failures = 0;
  let everConnected = false;
  /** Whether the current run of failed attempts has been reported; the rest of it is retried quietly. */
  let failureReported = false;
  let lastHeardAt = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;

  const transmit = (frame: DaemonFrame): void => socket?.send(JSON.stringify(frame));

  const connect = (): void => {
    const current = new WebSocket(url, { headers: { authorization: `Bearer ${options.runnerToken}` } });
    socket = current;
    let reason = "";
    let wasOpen = false;

    current.on("open", () => {
      if (!everConnected) console.log(`Connected to ${options.serverUrl}.`);
      else if (failureReported) console.log(`Connected to ${options.serverUrl} again.`);
      everConnected = true;
      failureReported = false;
      wasOpen = true;
      open = true;
      failures = 0;
      lastHeardAt = Date.now();
      // What happened while the link was down first, so the announcement that follows is read in its light.
      for (const { frame } of kept) transmit(frame);
      kept = kept.filter((each) => each.repeatAs !== undefined);
      announcedAfter = new Set(kept);
      transmit(options.ready());
    });
    current.on("message", (data) => {
      lastHeardAt = Date.now();
      const parsed = parseFrame(serverFrameSchema, data.toString());
      if (!parsed.ok) {
        console.warn(`The server sent a frame this daemon does not understand: ${parsed.message}`);
        return;
      }
      if (parsed.value.type === "runner:welcome" && socket === current) {
        const arrived = announcedAfter;
        kept = kept.filter((each) => !arrived.has(each));
        announcedAfter = new Set();
      }
      if (parsed.value.type === "ping") transmit({ type: "pong" });
      else if (parsed.value.type !== "pong") options.onFrame(parsed.value);
    });
    current.on("unexpected-response", (_request, response) => {
      console.error(
        response.statusCode === 401
          ? "The server refused this daemon's runner token. Check PIER_RUNNER_TOKEN."
          : `The server answered the daemon's connection with HTTP ${response.statusCode}.`,
      );
      failureReported = true;
      current.terminate();
    });
    // Reported by `close`, which always follows.
    current.on("error", (error) => {
      reason = error.message;
    });
    current.on("close", () => {
      if (socket !== current) return;
      open = false;
      socket = undefined;
      if (closed) return;
      // Once per run of failures: a daemon that cannot reach its server must not look like one that is connected.
      if (!failureReported) {
        const why = reason === "" ? "" : ` (${reason})`;
        console.error(
          wasOpen
            ? `Lost the connection to ${options.serverUrl}${why}; reconnecting.`
            : `Cannot reach ${options.serverUrl}${why}. Retrying until it answers.`,
        );
        failureReported = true;
      }
      failures += 1;
      const wait = Math.min(reconnectBaseMs * 2 ** Math.min(failures - 1, 20), reconnectMaxMs);
      // Spread out, so that daemons cut off together do not all return together.
      reconnectTimer = setTimeout(connect, wait * (0.8 + 0.4 * Math.random()));
    });
  };
  connect();

  const heartbeat = setInterval(() => {
    if (!open || socket === undefined) return;
    // `terminate` fires `close`, which reconnects.
    if (lastHeardAt < Date.now() - 3 * heartbeatMs) socket.terminate();
    else transmit({ type: "ping" });
  }, heartbeatMs);
  heartbeat.unref();

  return {
    get connected() {
      return open;
    },

    send(frame, { keep, repeatAs } = { keep: false }) {
      if (open) transmit(frame);
      if (closed || (repeatAs === undefined && (open || !keep))) return;
      if (repeatAs !== undefined) kept = kept.filter((each) => each.repeatAs !== repeatAs);
      kept.push({ frame, repeatAs });
      if (kept.length > MAX_KEPT_FRAMES) kept.shift();
    },

    close(last) {
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(reconnectTimer);
      const current = socket;
      if (current === undefined) return Promise.resolve();
      return new Promise((resolve) => {
        current.once("close", () => resolve());
        if (open && last !== undefined) transmit(last);
        current.close(1000);
        // A peer that never answers the close must not keep the daemon from exiting.
        setTimeout(() => current.terminate(), 2_000).unref();
      });
    },
  };
}
