/** Test support: a stand-in for the server's end of the daemon connection. Not for production code. */

import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { WebSocketServer, type WebSocket } from "ws";

import type { DaemonFrame, ServerFrame } from "@pier/shared/protocol";

import { changes } from "../testing.ts";

export interface FakeConnection {
  readonly socket: WebSocket;
  readonly path: string | undefined;
  readonly authorization: string | undefined;
  /** What the daemon sent on this connection, heartbeats left out. */
  readonly frames: DaemonFrame[];
  pings: number;
  pongs: number;
}

export interface FakeServer {
  /** The base URL a daemon is given. */
  readonly url: string;
  /** Every connection so far, oldest first, open or not. */
  readonly connections: FakeConnection[];
  /** What the daemon sent over all its connections, in order. */
  frames(): DaemonFrame[];
  /** Resolves once `holds()` is true, checking again whenever something arrives or a connection opens or closes. */
  until(holds: () => boolean): Promise<void>;
  /** Sends to the newest connection. */
  send(frame: ServerFrame | string): void;
  /** Closes the newest connection, as a network failure would. */
  drop(): void;
  close(): Promise<void>;
}

export interface FakeServerOptions {
  /** Whether the daemon's pings are answered. Default true. */
  readonly answerPings?: boolean;
  /** Refuse every connection with this HTTP status. */
  readonly refuseWith?: () => number | undefined;
}

export async function fakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
  const sockets = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    verifyClient: (_info, done) => {
      const status = options.refuseWith?.();
      if (status === undefined) done(true);
      else done(false, status);
    },
  });
  await once(sockets, "listening");
  const connections: FakeConnection[] = [];
  const changed = changes();

  sockets.on("connection", (socket, request) => {
    const connection: FakeConnection = {
      socket,
      path: request.url,
      authorization: request.headers.authorization,
      frames: [],
      pings: 0,
      pongs: 0,
    };
    connections.push(connection);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as DaemonFrame;
      if (frame.type === "ping") {
        connection.pings += 1;
        if (options.answerPings !== false) socket.send(JSON.stringify({ type: "pong" }));
      } else if (frame.type === "pong") {
        connection.pongs += 1;
      } else {
        connection.frames.push(frame);
      }
      changed.notify();
    });
    socket.on("close", () => changed.notify());
    changed.notify();
  });

  return {
    url: `http://127.0.0.1:${(sockets.address() as AddressInfo).port}`,
    connections,
    frames: () => connections.flatMap((connection) => connection.frames),
    until: (holds) => changed.until(holds),
    send(frame) {
      connections.at(-1)?.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
    },
    drop() {
      connections.at(-1)?.socket.terminate();
    },
    close() {
      for (const client of sockets.clients) client.terminate();
      return new Promise((resolve) => sockets.close(() => resolve()));
    },
  };
}
