/**
 * Forwards a request or a WebSocket from a standby to the primary (T-849), over plain HTTP on the private network
 * between them (main.ts accepts only an http:// `PIER_INTERNAL_URL`), unchanged: same method, path, headers
 * and body, streamed both ways. The primary authenticates it as it would the caller's own.
 *
 * - An HTTP request is sent on a connection of its own; nothing of its body is read before that connection is up,
 *   so a primary that cannot be reached can be tried again with the same request.
 * - A WebSocket is joined frame by frame, not byte by byte, so that either end can be closed cleanly with
 *   1012 (Service Restart) when the primary changes or this process stops.
 */

import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer, type RawData } from "ws";

/**
 * The processes a request was forwarded by, in order, comma-separated. A primary handing over passes on what a
 * standby forwarded to it; nothing passes a process twice, or more than `MAX_FORWARDS` of them.
 */
export const FORWARDED_HEADER = "x-pier-forwarded";
export const MAX_FORWARDS = 2;

/** Whether the request may be forwarded on by `self`. */
export function mayForward(headers: IncomingHttpHeaders, self: string): boolean {
  const value = headers[FORWARDED_HEADER];
  if (value === undefined) return true;
  const by = (Array.isArray(value) ? value.join(",") : value).split(",").map((each) => each.trim());
  return by.length < MAX_FORWARDS && !by.includes(self);
}

/**
 * The request target as a path and query on the primary, or undefined when it is not in origin form (`/path?query`):
 * an absolute or scheme-relative target (`//host/…`) would name another host, and nothing is forwarded there.
 */
export function originForm(target: string | undefined): string | undefined {
  if (target === undefined || !target.startsWith("/") || target.startsWith("//")) return undefined;
  const parsed = new URL(target, "http://primary.invalid");
  return parsed.host === "primary.invalid" ? `${parsed.pathname}${parsed.search}` : undefined;
}

/** The connection to the primary failed before anything was sent: the request may be tried again. */
export class NotSent extends Error {
  override readonly name = "NotSent";
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "proxy-authorization"]);

function forwardedHeaders(headers: IncomingHttpHeaders, from: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    result[name] = value;
  }
  const before = headers[FORWARDED_HEADER];
  result[FORWARDED_HEADER] = before === undefined ? from : `${Array.isArray(before) ? before.join(",") : before},${from}`;
  return result;
}

function responseHeaders(raw: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (!HOP_BY_HOP.has(raw[index]!.toLowerCase())) result.push(raw[index]!, raw[index + 1]!);
  }
  return result;
}

export interface Forwarding {
  /** Stops the forwarding: what was sent may or may not have been done. */
  abort(): void;
  readonly done: Promise<void>;
}

/**
 * Sends the request to `target` and its answer back. Rejects with `NotSent` when the connection could not be made;
 * otherwise resolves once the answer has gone back, or the exchange broke off, in which case a caller still waiting
 * is told 502 `SERVER_UNREACHABLE`.
 */
export function forwardRequest(target: URL, from: string, incoming: IncomingMessage, outgoing: ServerResponse, path: string): Forwarding {
  let upstream: ReturnType<typeof httpRequest> | undefined;
  let aborted = false;
  const done = new Promise<void>((resolve, reject) => {
    let connected = false;
    const brokeOff = (): void => {
      if (!outgoing.headersSent) {
        outgoing.writeHead(502, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ error: { code: "SERVER_UNREACHABLE", message: "The server lost the request on its way to the primary. It may or may not have been done: look before trying again." } }));
      } else {
        outgoing.destroy();
      }
      resolve();
    };
    upstream = httpRequest({
      hostname: target.hostname.replace(/^\[|\]$/g, ""),
      port: target.port === "" ? 80 : Number(target.port),
      method: incoming.method,
      path,
      headers: forwardedHeaders(incoming.headers, from),
      agent: false,
    });
    const begin = (): void => {
      connected = true;
      if (aborted) return;
      incoming.pipe(upstream!);
    };
    upstream.on("socket", (socket) => {
      if (socket.connecting) socket.once("connect", begin);
      else begin();
    });
    upstream.on("response", (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.statusMessage, responseHeaders(answer.rawHeaders));
      answer.pipe(outgoing);
      answer.on("end", () => resolve());
      answer.on("error", brokeOff);
      answer.on("aborted", brokeOff);
    });
    upstream.on("error", (error) => {
      if (!connected && !aborted) reject(new NotSent(error.message));
      else brokeOff();
    });
    // The caller went away: so does the forwarded request.
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) upstream?.destroy();
      resolve();
    });
  });
  return {
    abort() {
      aborted = true;
      upstream?.destroy(new Error("The primary changed"));
    },
    done,
  };
}

/**
 * A close code that may be sent in a close frame. An end that vanished without one is passed on as `vanished`:
 * 1012 to the client when the primary vanished (it reconnects at once), 1011 to the primary when the client did
 * (it is gone, not restarting).
 */
function sendable(code: number, vanished = 1011): number {
  if (code === 1005 || code === 1006) return vanished;
  return (code >= 1000 && code <= 1014 && code !== 1004) || (code >= 3000 && code <= 4999) ? code : 1011;
}

export interface Bridge {
  /** Closes both ends with 1012: the primary changed or this process stops. */
  restart(): void;
  readonly closed: Promise<void>;
}

/** Passes each message on as it came, text or binary. */
const passTo = (to: WebSocket) => (data: RawData, isBinary: boolean) => {
  if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
};

const bridges = new WebSocketServer({ noServer: true, maxPayload: 2_000_000, perMessageDeflate: false });

/**
 * Opens a WebSocket to `target` for the upgrade and joins the two once it is open; answers the upgrade with the
 * primary's refusal when it refuses. Rejects with `NotSent` when the primary could not be reached, or did not
 * finish the handshake within `handshakeMs` (one that hangs): an upgrade changes nothing, so it may be tried again.
 */
export function forwardUpgrade(target: URL, from: string, incoming: IncomingMessage, socket: Duplex, head: Buffer, handshakeMs: number, path: string): Promise<Bridge> {
  return new Promise((resolve, reject) => {
    // Only the path and query go onto the primary's own address: the host is always the primary's (Codex on #489).
    const url = new URL(target);
    const [pathname = "/", query = ""] = path.split("?", 2);
    url.pathname = pathname;
    url.search = query;
    url.protocol = "ws:";
    const headers = forwardedHeaders(incoming.headers, from);
    for (const name of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"]) delete headers[name];
    let opened = false;
    const upstream = new WebSocket(url, {
      headers: headers as Record<string, string>,
      perMessageDeflate: false,
      maxPayload: 2_000_000,
      handshakeTimeout: Math.max(1, Math.floor(handshakeMs)),
    });
    upstream.on("unexpected-response", (_request, response) => {
      opened = true;
      socket.end(`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      upstream.terminate();
      resolve({ restart() {}, closed: Promise.resolve() });
    });
    upstream.on("error", (error) => {
      if (!opened) reject(new NotSent(error.message));
    });
    upstream.on("open", () => {
      opened = true;
      bridges.handleUpgrade(incoming, socket, head, (downstream) => {
        let closed = false;
        const settle = Promise.withResolvers<void>();
        const end = (which: WebSocket, code: number, reason: Buffer | string): void => {
          if (which.readyState !== WebSocket.OPEN && which.readyState !== WebSocket.CONNECTING) return;
          which.close(sendable(code, which === downstream ? 1012 : 1011), reason.toString().slice(0, 120));
        };
        downstream.on("message", passTo(upstream));
        upstream.on("message", passTo(downstream));
        downstream.on("close", (code, reason) => {
          end(upstream, code, reason);
          if (!closed) settle.resolve();
          closed = true;
        });
        upstream.on("close", (code, reason) => {
          end(downstream, code, reason);
          if (!closed) settle.resolve();
          closed = true;
        });
        downstream.on("error", () => upstream.terminate());
        resolve({
          restart() {
            end(downstream, 1012, "The server is restarting");
            end(upstream, 1012, "The server is restarting");
          },
          closed: settle.promise,
        });
      });
    });
  });
}
