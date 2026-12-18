/**
 * A server process that runs with others on one database (T-849, docs/self-hosting.md): only when
 * `PIER_INTERNAL_URL` is set. One of them is the primary, elected through the lease (lease.ts, leadership.ts); it
 * is the whole server as a single process would be, its writes fenced on its term (writeFence.ts). The others stand
 * by: each request and WebSocket that reaches one is forwarded to the primary (forward.ts), or held while there is
 * none, for up to `holdMs`.
 *
 * Stopping (SIGTERM):
 * - The primary holds new requests and refuses new WebSockets, closes its daemon and browser connections with 1012,
 *   stops its own work, and waits for the requests in flight to finish; only then does it give the lease up, so that
 *   everything it wrote is committed before another is elected. What it held then goes to the new primary. A request
 *   that does not finish in `handlersMs` keeps the lease, and the process ends: the fence refuses whatever of it is
 *   still to commit, and another is elected when the lease runs out.
 * - A standby takes the lease no more, closes what it joins with 1012 at both ends, and lets what it forwards finish.
 *
 * A primary that loses its term on its own (its lease ran out, another was elected) winds down the same way, without
 * giving anything up, and then ends: what it still writes is refused by the fence, and what it holds goes to the new
 * primary. It does not cut requests in flight, whose writes may well have committed before the election (T-849:26).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { DAEMON_CONNECT_PATH, WEB_SOCKET_PATH } from "@pier/shared/protocol";

import { connectDatabase, type Database } from "../db/client.ts";
import { errorBody } from "../http/requestHelpers.ts";
import { refuseUpgrade } from "../http/upgrades.ts";
import { startRequestCounts, timeRequests } from "../slowOperations.ts";
import { createPierApp, type PierApp, type ServerOptions } from "../server.ts";
import { forwardRequest, forwardUpgrade, mayForward, NotSent, originForm, type Bridge, type Forwarding } from "./forward.ts";
import type { LeaseStore, LeaseTimes } from "./lease.ts";
import { startLeadership, type Leader, type Leadership } from "./leadership.ts";
import { LeadershipLostError } from "./writeFence.ts";

export interface HaServerOptions extends ServerOptions {
  /** Where the other processes reach this one, such as `http://[fdaa::3]:3000`. */
  readonly internalUrl: string;
  readonly lease: LeaseStore;
  readonly times?: Partial<LeaseTimes>;
  /** How long a request waits for a primary when there is none. */
  readonly holdMs?: number;
  /** How long a request forwarded to an earlier primary may still take before it is cut. */
  readonly staleForwardMs?: number;
  /** How long the primary waits for its requests in flight before it stops without giving the lease up. */
  readonly handlersMs?: number;
  /** This process stopped being the primary on its own and has wound down: it must end now (the default exits). */
  readonly onLost?: (reason: string) => void;
}

export interface HaServer {
  readonly url: string;
  readonly leadership: Leadership;
  /** The server this process runs while it is the primary. */
  app(): PierApp | undefined;
  /**
   * Stops as described above. Resolves `released` once a primary gave the lease up and what it forwards is done,
   * `kept` when its requests did not finish in time (the process must end now), or `standby`.
   */
  shutDown(graceMs: number): Promise<"released" | "kept" | "standby">;
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json", ...(status === 503 ? { "retry-after": "2" } : {}) });
  response.end(JSON.stringify(body));
};

/** The WebSocket paths a standby forwards: the daemon's and the web page's, nothing else. */
const FORWARDED_UPGRADES: ReadonlySet<string> = new Set([DAEMON_CONNECT_PATH, WEB_SOCKET_PATH]);

const exitNow = (): void => {
  console.error("Exiting, to come back as a standby.");
  process.exit(75);
};

export async function startHaServer(options: HaServerOptions, fence: { attach(leadership: Leadership): void }): Promise<HaServer> {
  const holdMs = options.holdMs ?? 30_000;
  const self = options.internalUrl;
  let pier: PierApp | undefined;
  let serving = false;
  let stopping: "no" | "primary" | "standby" = "no";
  const forwards = new Map<Forwarding, number>();
  /** Requests on their way to a primary: held, or being forwarded. */
  let outstanding = 0;
  const busy = (): boolean => outstanding > 0;
  const joined = new Map<Bridge, number>();
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const waiter of waiters) waiter();
  };

  /**
   * Requests forwarded to a primary before `term`. One handing over answers them, forwarding them on itself; one that
   * died broke their connections already. One that hangs would hold them for good: they are cut after a while, and
   * the caller is told it is not known whether they were done (its writes after the new term are refused anyway).
   */
  const abortLater = (term: number): void => {
    const stale = [...forwards].filter(([, sentTo]) => sentTo < term).map(([forwarding]) => forwarding);
    if (stale.length === 0) return;
    setTimeout(() => {
      for (const forwarding of stale) if (forwards.has(forwarding)) forwarding.abort();
    }, options.staleForwardMs ?? 10_000).unref();
  };

  /** The primary to forward to, `self` once this process serves, or undefined when none came by `until`. */
  const primaryBy = async (until: number): Promise<Leader | "self" | undefined> => {
    for (;;) {
      if (serving) return "self";
      const leader = leadership.leader();
      if (leader !== undefined && leader.url !== self) return leader;
      const left = until - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, 250));
        waiters.add(done);
      });
    }
  };

  const local = timeRequests((request, response) => pier!.listener(request, response));

  const onRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = (request.url ?? "/").split("?", 1)[0];
    if (path === "/healthz") return json(response, 200, { status: "ok" });
    if (serving) return local(request, response);
    if (path === "/readyz") {
      const leader = leadership.leader();
      return leader !== undefined && leader.url !== self && stopping === "no"
        ? json(response, 200, { status: "ready", role: "standby", term: leader.term })
        : json(response, 503, errorBody("NOT_READY", "No primary server is known yet."));
    }
    if (!mayForward(request.headers, self)) return json(response, 503, errorBody("NOT_READY", "This server is not the primary."));
    const target = originForm(request.url);
    if (target === undefined) return json(response, 400, errorBody("INVALID_REQUEST", "The request target must be a path."));
    outstanding += 1;
    try {
      await forward(request, response, target);
    } finally {
      outstanding -= 1;
    }
  };

  const forward = async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    const until = Date.now() + holdMs;
    for (;;) {
      const target = await primaryBy(until);
      if (target === "self") return local(request, response);
      if (target === undefined) return json(response, 503, errorBody("NOT_READY", "No primary server took over in time. Try again."));
      const forwarding = forwardRequest(new URL(target.url), self, request, response, path);
      forwards.set(forwarding, target.term);
      try {
        await forwarding.done;
        return;
      } catch (error) {
        if (!(error instanceof NotSent)) throw error;
        // Nothing was sent: wait for the lease to name a primary that answers, while the caller waits and time is left.
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (response.destroyed || request.destroyed) return;
        if (Date.now() >= until) return json(response, 503, errorBody("NOT_READY", "The primary server could not be reached in time. Try again."));
      } finally {
        forwards.delete(forwarding);
      }
    }
  };

  const onUpgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const path = (request.url ?? "/").split("?", 1)[0] ?? "/";
    const serveHere = (): void => {
      const handler = Object.hasOwn(pier!.upgrades, path) ? pier!.upgrades[path] : undefined;
      if (handler === undefined) refuseUpgrade(socket, 404, "Not Found");
      else handler(request, socket, head);
    };
    if (serving) return serveHere();
    // A process on its way out takes no new long-lived connection: it would cut it again shortly.
    if (stopping !== "no" || !mayForward(request.headers, self)) return refuseUpgrade(socket, 503, "Service Unavailable");
    // Only the server's own WebSocket paths are forwarded, and only as a path on the primary's address.
    const target = originForm(request.url);
    if (target === undefined || !FORWARDED_UPGRADES.has(target.split("?", 1)[0] ?? "")) return refuseUpgrade(socket, 404, "Not Found");
    const until = Date.now() + holdMs;
    for (;;) {
      const primary = await primaryBy(until);
      if (primary === "self") return serveHere();
      if (primary === undefined || stopping !== "no") return refuseUpgrade(socket, 503, "Service Unavailable");
      try {
        // A primary that hangs mid-handshake is given up on, and the lease looked at again (Codex on #489).
        const handshakeMs = Math.min(5_000, until - Date.now());
        const bridge = await forwardUpgrade(new URL(primary.url), self, request, socket, head, handshakeMs, target);
        joined.set(bridge, primary.term);
        void bridge.closed.then(() => joined.delete(bridge));
        return;
      } catch (error) {
        if (!(error instanceof NotSent)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (socket.destroyed) return;
        if (Date.now() >= until) return refuseUpgrade(socket, 503, "Service Unavailable");
      }
    }
  };

  const server = createServer((request, response) => {
    onRequest(request, response).catch((error: unknown) => {
      console.error("Forwarding a request failed:", error);
      if (!response.headersSent) json(response, 500, errorBody("INTERNAL", "The server failed to handle the request."));
      else response.destroy();
    });
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    onUpgrade(request, socket, head).catch((error: unknown) => {
      console.error("Forwarding a WebSocket failed:", error);
      socket.destroy();
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname, () => resolve((server.address() as AddressInfo).port));
  });

  const finishForwarding = async (until: number): Promise<void> => {
    while (busy() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  /**
   * Takes no new connection from now on: a process forwarding here then finds the connection refused, which is safe
   * to try again elsewhere, rather than one cut in the middle of a request. Resolves once the open ones have closed,
   * or at `until`, when what is left is cut.
   */
  const stopAccepting = async (until: number): Promise<void> => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    await finishForwarding(until);
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, Math.max(0, until - Date.now())).unref())]);
    server.closeAllConnections();
  };

  /** After a loss: as a primary that stops, without the lease to give up. */
  const windDown = async (): Promise<void> => {
    if (!serving || pier === undefined) return;
    stopping = "primary";
    serving = false;
    pier.drain();
    await pier.stopWork().catch((error: unknown) => console.error("Stopping the primary's work failed:", error));
    await pier.whenIdle(options.handlersMs ?? 10_000);
    await stopAccepting(Date.now() + 10_000);
  };

  const stopRequestCounts = startRequestCounts();
  // Only now, with the port open and everything above defined: a process that cannot listen never takes the lease, and
  // one that loses its term at once winds down like any other. No request is handled before this: nothing is awaited
  // between the port opening and here.
  const leadership = startLeadership({
    store: options.lease,
    url: self,
    ...(options.times === undefined ? {} : { times: options.times }),
    onElected: (term) => {
      pier = createPierApp(options, {
        canSend: () => leadership.term() !== undefined,
        confirm: async () => {
          if (!(await leadership.confirm())) throw new LeadershipLostError();
        },
      });
      pier.start();
      serving = true;
      console.log(`This server is the primary now (term ${term}).`);
      // What was joined went to an earlier primary; what was forwarded to it gets a while to be answered.
      for (const bridge of joined.keys()) bridge.restart();
      abortLater(term);
      wake();
    },
    onLost: (reason) => {
      console.error(`This server is no longer the primary: ${reason}. Finishing what it was doing first.`);
      void windDown().finally(() => (options.onLost ?? exitNow)(reason));
    },
  });
  fence.attach(leadership);
  leadership.onChange(() => {
    const leader = leadership.leader();
    // Once another term is known, what is joined to the one before goes over to it at once: daemons and pages reconnect.
    if (leader !== undefined) {
      for (const [bridge, term] of joined) if (term < leader.term) bridge.restart();
      abortLater(leader.term);
    }
    wake();
  });

  const host = options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname;
  return {
    url: `http://${host === "0.0.0.0" || host === "[::]" ? "127.0.0.1" : host}:${port}`,
    leadership,
    app: () => pier,
    async shutDown(graceMs) {
      const until = Date.now() + graceMs;
      stopRequestCounts();
      if (serving && pier !== undefined) {
        stopping = "primary";
        serving = false;
        pier.drain();
        await pier.stopWork();
        if (!(await pier.whenIdle(Math.min(options.handlersMs ?? 10_000, until - Date.now())))) return "kept";
        await leadership.release();
        // What came meanwhile was held; it goes to the next primary as soon as one is elected.
        await stopAccepting(until);
        return "released";
      }
      stopping = "standby";
      leadership.retire();
      for (const bridge of joined.keys()) bridge.restart();
      await stopAccepting(until);
      return "standby";
    },
  };
}

/**
 * The application's database for a process that runs with others: every write fenced on the term this process
 * holds (writeFence.ts), none before `attach`. A refusal means another was elected: this process ends.
 */
export function fencedDatabase(databaseUrl: string): { database: Database; attach(leadership: Leadership): void } {
  let leadership: Leadership | undefined;
  const database = connectDatabase(databaseUrl, {
    fence: {
      term: () => leadership?.term(),
      refused: () => {
        if (leadership?.standing === "primary") void leadership.confirm();
      },
    },
  });
  return { database, attach: (attached: Leadership) => void (leadership = attached) };
}
