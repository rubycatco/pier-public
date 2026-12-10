/**
 * The page's end of the event socket at `/ws/web`: signs in with the first
 * frame, answers heartbeats, and reconnects for as long as the token is good.
 *
 * Events say only that something changed. Whatever was missed while the socket
 * was away is not replayed, so every `ready` means "fetch again".
 */

import {
  WEB_CLOSE_UNAUTHENTICATED,
  type WebClientFrame,
  type WebServerFrame,
} from "@pier/shared/protocol";

import { loadSessionKey } from "../session.ts";

/** `live` once the server accepted the token; `offline` while waiting to try again. */
export type Liveness = "connecting" | "live" | "offline";

export type ChangeEvent = Exclude<WebServerFrame, { type: "ready" | "ping" | "pong" }>;

/** What a socket tells whoever opened it. */
export interface SocketListener {
  opened(): void;
  said(data: unknown): void;
  ended(code: number): void;
}

/** The part of a browser's WebSocket this module uses. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
}

function openWebSocket(url: string, listener: SocketListener): SocketLike {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () => listener.opened());
  socket.addEventListener("message", (event) => listener.said(event.data));
  socket.addEventListener("close", (event) => listener.ended(event.code));
  return socket;
}

export interface EventSocketOptions {
  readonly url: string;
  /** An API token to sign in with; without one, the page's sign-in: its key, and the cookie the browser sends with the upgrade. */
  readonly token?: string | undefined;
  /** The server accepted the token: events follow, and what came before must be fetched. */
  onReady(): void;
  /** A foreground resume `ping`/`pong` probe confirmed an already-live connection is healthy and should catch up once. */
  onResumed?(): void;
  onEvent(event: ChangeEvent): void;
  onLiveness(liveness: Liveness): void;
  /** The server refused the token. The socket does not try again. */
  onUnauthenticated(): void;
  readonly open?: (url: string, listener: SocketListener) => SocketLike;
  /** A connection that says nothing for this long is taken for dead. The server sends a heartbeat every 15 seconds. */
  readonly silenceMs?: number;
  /** How long a foreground resume `ping` probe waits for `pong` before replacing a dead socket. */
  readonly probeTimeoutMs?: number;
  /** Coalescing window after `ready` or a healthy `pong` so simultaneous resume events only probe once. */
  readonly resumeCoalesceMs?: number;
  readonly random?: () => number;
}

export interface EventSocket {
  /** Recovers immediately when returning to the foreground or coming back online: skips backoff, or probes a live socket with `ping`/`pong`. */
  resume(): void;
  close(): void;
}

export const RESUME_PROBE_TIMEOUT_MS = 3_000;
export const RESUME_COALESCE_MS = 1_000;

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
const CLOSE_NORMAL = 1000;

/** How long to wait before the next attempt: doubling, capped, and spread so many pages do not return at once. */
export function retryDelayMs(failures: number, random: number): number {
  return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** failures) * (0.5 + random / 2);
}

type ConversationChange = Extract<ChangeEvent, { conversation_id: string }>;
const conversationChanges = {
  "conv:updated": true,
  "conv:receipts": true,
  "channel:renamed": true,
} satisfies Record<ConversationChange["type"], true>;

const otherChanges = {
  "run:status": true,
  "task:updated": true,
  "doc:updated": true,
  "actors:updated": true,
  "channels:updated": true,
  "inbox:updated": true,
  "trace:new": true,
} satisfies Record<Exclude<ChangeEvent, ConversationChange>["type"], true>;

function hasType<K extends string>(types: Record<K, true>, type: unknown): type is K {
  return typeof type === "string" && Object.hasOwn(types, type);
}

function serverFrame(data: unknown): ChangeEvent | { type: "ready" } | { type: "ping" } | { type: "pong" } | undefined {
  if (typeof data !== "string") return undefined;
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof frame !== "object" || frame === null || !("type" in frame)) return undefined;
  if (frame.type === "ready") return { type: "ready" };
  if (frame.type === "ping") return { type: "ping" };
  if (frame.type === "pong") return { type: "pong" };
  if (hasType(otherChanges, frame.type)) return { type: frame.type };
  if (hasType(conversationChanges, frame.type) && "conversation_id" in frame && typeof frame.conversation_id === "string") {
    return { type: frame.type, conversation_id: frame.conversation_id };
  }
  return undefined;
}

export function connectEvents(options: EventSocketOptions): EventSocket {
  const open = options.open ?? openWebSocket;
  const silenceMs = options.silenceMs ?? 45_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? RESUME_PROBE_TIMEOUT_MS;
  const resumeCoalesceMs = options.resumeCoalesceMs ?? RESUME_COALESCE_MS;
  const random = options.random ?? Math.random;

  /** The socket in use. Whatever one that was let go still says is not heard. */
  let socket: SocketLike | undefined;
  let authenticated = false;
  let connectingSince = 0;
  let lastFreshAt = -Infinity;
  let failures = 0;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearProbe = (): void => {
    if (probeTimer !== undefined) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
  };

  const drop = (): void => {
    clearTimeout(silenceTimer);
    silenceTimer = undefined;
    clearProbe();
    authenticated = false;
    const dropped = socket;
    socket = undefined;
    dropped?.close(CLOSE_NORMAL);
  };

  const lost = (): void => {
    drop();
    options.onLiveness("offline");
    if (closed) return;
    retryTimer = setTimeout(connect, retryDelayMs(failures, random()));
    failures += 1;
  };

  const reconnectNow = (target: SocketLike): void => {
    if (closed || socket !== target) return;
    drop();
    options.onLiveness("offline");
    if (!closed) connect();
  };

  const heard = (): void => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(lost, silenceMs);
  };

  function connect(): void {
    if (closed) return;
    retryTimer = undefined;
    authenticated = false;
    connectingSince = Date.now();
    options.onLiveness("connecting");
    if (closed) return;
    const say = (frame: WebClientFrame): void => current.send(JSON.stringify(frame));
    const current: SocketLike = open(options.url, {
      opened() {
        if (closed || socket !== current) return;
        const sessionKey = options.token === undefined ? loadSessionKey() : undefined;
        try {
          say(
            options.token !== undefined
              ? { type: "auth", token: options.token }
              : sessionKey === undefined
                ? { type: "auth" }
                : { type: "auth", session_key: sessionKey },
          );
        } catch {
          lost();
        }
      },
      said(data) {
        if (closed || socket !== current) return;
        heard();
        const frame = serverFrame(data);
        if (frame === undefined) return;
        if (frame.type === "ping") {
          try {
            say({ type: "pong" });
          } catch {
            if (probeTimer !== undefined) reconnectNow(current);
            else lost();
          }
          return;
        }
        if (frame.type === "pong") {
          if (probeTimer === undefined) return;
          clearProbe();
          lastFreshAt = Date.now();
          options.onResumed?.();
          return;
        }
        if (frame.type === "ready") {
          clearProbe();
          authenticated = true;
          failures = 0;
          lastFreshAt = Date.now();
          options.onLiveness("live");
          if (!closed && socket === current) options.onReady();
          return;
        }
        options.onEvent(frame);
      },
      ended(code) {
        if (closed || socket !== current) return;
        if (code === WEB_CLOSE_UNAUTHENTICATED) {
          drop();
          options.onUnauthenticated();
          return;
        }
        if (probeTimer !== undefined) {
          reconnectNow(current);
          return;
        }
        lost();
      },
    });
    socket = current;
    heard();
  }

  connect();

  return {
    resume() {
      if (closed) return;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
        connect();
        return;
      }
      const current = socket;
      if (current === undefined) return;
      if (!authenticated) {
        if (Date.now() - connectingSince >= probeTimeoutMs) {
          reconnectNow(current);
        }
        return;
      }
      if (probeTimer !== undefined) return;
      if (Date.now() - lastFreshAt < resumeCoalesceMs) return;
      probeTimer = setTimeout(() => {
        if (closed || socket !== current) return;
        probeTimer = undefined;
        reconnectNow(current);
      }, probeTimeoutMs);
      try {
        current.send(JSON.stringify({ type: "ping" } satisfies WebClientFrame));
      } catch {
        reconnectNow(current);
      }
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      drop();
    },
  };
}
