/**
 * WebSocket upgrades of the HTTP server: each path that takes them has one
 * handler, and an upgrade to any other path is refused.
 */

import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

export type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Answers an upgrade request with an HTTP error instead of a WebSocket. */
export function refuseUpgrade(socket: Duplex, status: 401 | 404 | 500 | 503, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Hands each upgrade to the handler of its exact path. Returns a function that
 * stops doing so.
 */
export function routeUpgrades(server: Server, handlers: Readonly<Record<string, UpgradeHandler>>): () => void {
  const onUpgrade: UpgradeHandler = (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://server.invalid");
    const handler = Object.hasOwn(handlers, pathname) ? handlers[pathname] : undefined;
    if (handler === undefined) refuseUpgrade(socket, 404, "Not Found");
    else handler(request, socket, head);
  };
  server.on("upgrade", onUpgrade);
  return () => server.off("upgrade", onUpgrade);
}
