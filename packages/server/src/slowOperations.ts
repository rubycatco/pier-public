// A request or one execution of a periodic job owns its own query counters, and writes at most one log line:
// a slow one, a refused request (4xx from a caller the server recognises), or a failure (5xx). One JSON object
// per line, the same fields for all three, so a weekly count and a per-release comparison read the same lines
// (`scripts/request-log.ts`). Never a raw path, message text, target name, handle or token.
import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestListener } from "node:http";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";

type Tick = "reconcile" | "push_delivery" | "side_question_sweep" | "pr_watch" | "web_heartbeat" | "daemon_heartbeat";

/** Who made a request: an authenticated actor's kind, a runner's daemon, a token the server did not accept, or nobody. */
export type Caller = "agent" | "person" | "runner" | "token" | "none";

/** What is safe to log about an unexpected failure: the class name, PG's own codes, and where in Pier's code. */
interface Failure {
  readonly error: string;
  readonly sqlstate?: string;
  readonly constraint?: string;
  readonly at?: readonly string[];
}

interface Operation {
  readonly start: number;
  queries: number;
  queryMs: number;
  pending: number;
  active: boolean;
  route?: () => string;
  /** No endpoint matched: only the app's not-found handler answered. */
  unmatched?: boolean;
  code?: string;
  caller?: Caller;
  failure?: Failure;
}

export const operations = new AsyncLocalStorage<Operation | undefined>();

const configured = process.env.PIER_SLOW_OPERATION_MS?.trim();
const threshold = configured ? Number(configured) : 200;
const thresholdMs = Number.isFinite(threshold) && threshold >= 0 ? threshold : 200;
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** The deployed commit, shortened; set once by the server from its release manifest. */
let deployedCommit: string | null = null;
export function setDeployedCommit(commit: string | undefined): void {
  deployedCommit = commit === undefined ? null : commit.slice(0, 12);
}

const current = (): Operation | undefined => {
  const op = operations.getStore();
  return op?.active ? op : undefined;
};

/** The error code the response carries. Called where the error body is built, so the body is never parsed again. */
export function noteErrorCode(code: string): void {
  const op = current();
  if (op) op.code = code;
}

/** Who the request turned out to come from, once authentication has decided. */
export function noteCaller(caller: Caller): void {
  const op = current();
  if (op) op.caller = caller;
}

/** An actor's kind as a caller. */
export const callerKind = (kind: "human" | "agent"): Caller => (kind === "agent" ? "agent" : "person");

/** Only the not-found handler answered: the line names no route. */
export function noteUnmatched(): void {
  const op = current();
  if (op) op.unmatched = true;
}

/** An unexpected error the request ended in. Only allowlisted fields are kept: never its message. */
export function noteFailure(error: unknown): void {
  const op = current();
  if (op) op.failure = safeFailure(error);
}

const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const IDENTIFIER = /^[a-z0-9_]{1,63}$/;
// A frame in Pier's own code, from a source checkout or a built package: `packages/server/src/x.ts:12`.
const OWN_FRAME = /packages\/([a-z]+\/(?:src|dist)\/[\w./-]+\.[cm]?[jt]s):(\d+)/;

export function safeFailure(error: unknown): Failure {
  let name = "Error";
  let sqlstate: string | undefined;
  let constraint: string | undefined;
  let link: unknown = error;
  for (let depth = 0; depth < 6 && link !== null && typeof link === "object"; depth += 1) {
    const record = link as { name?: unknown; code?: unknown; severity?: unknown; constraint?: unknown; cause?: unknown };
    if (depth === 0 && typeof record.name === "string" && SAFE_NAME.test(record.name)) name = record.name;
    // node-postgres's DatabaseError: a severity, and the five-character SQLSTATE as its code.
    if (sqlstate === undefined && typeof record.severity === "string" && typeof record.code === "string" && SQLSTATE.test(record.code)) {
      sqlstate = record.code;
      if (typeof record.constraint === "string" && IDENTIFIER.test(record.constraint)) constraint = record.constraint;
    }
    link = record.cause;
  }
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  const at: string[] = [];
  for (const line of stack.split("\n")) {
    if (!line.trimStart().startsWith("at ") || line.includes("node_modules")) continue;
    const frame = OWN_FRAME.exec(line);
    if (frame) at.push(`${frame[1]}:${frame[2]}`);
    if (at.length === 3) break;
  }
  return {
    error: name,
    ...(sqlstate === undefined ? {} : { sqlstate }),
    ...(constraint === undefined ? {} : { constraint }),
    ...(at.length === 0 ? {} : { at }),
  };
}

function begin(): Operation {
  return { start: performance.now(), queries: 0, queryMs: 0, pending: 0, active: true };
}

function finish(op: Operation, fields: () => object, logged = false): void {
  op.active = false;
  const end = performance.now();
  const elapsed = end - op.start;
  if (logged || elapsed > thresholdMs) {
    // Each pending query has contributed its negative start time. Include its time up to disconnect.
    const queryMs = op.queryMs + op.pending * end;
    console.log(JSON.stringify({ ...fields(), duration_ms: Math.round(elapsed), query_count: op.queries, query_ms: Math.round(queryMs) }));
  }
  delete op.route;
}

/** Whether a request is logged whatever its duration: any failure, and refusals of callers the server recognises. */
const loggedAnyway = (status: number | null, caller: Caller): boolean =>
  status !== null && (status >= 500 || (status >= 400 && caller !== "none"));

const eventOf = (status: number | null): string =>
  status === null || status < 400 ? "slow_request" : status < 500 ? "rejected" : "failed";

// Hono has matched the route before middleware runs, including when authentication ends the request early.
export const captureRoute: MiddlewareHandler = (c, next) => {
  const op = operations.getStore();
  if (op) op.route = () => {
    const routes = matchedRoutes(c);
    const handler = routes[c.req.routeIndex];
    // Authentication can end the request before its API endpoint runs. Other ALL handlers,
    // including /git/*, are endpoints themselves even when the static-file fallback also matches.
    if (handler?.method === "ALL" && handler.path === "/api/*") {
      const endpoint = routes.find((route) => route.method !== "ALL" && route.path.startsWith("/api/"));
      if (endpoint) return endpoint.path;
    }
    return handler?.path ?? "unmatched";
  };
  return next();
};

export function timeRequests(listener: RequestListener): RequestListener {
  return (req, res) => {
    const op = begin();
    const done = () => {
      res.off("finish", done);
      res.off("close", done);
      const status = res.headersSent ? res.statusCode : null;
      // A token the server did not accept still says a program, not a passer-by, was refused.
      const caller = op.caller ?? (req.headers.authorization === undefined ? "none" : "token");
      finish(op, () => ({
        event: eventOf(status),
        commit: deployedCommit,
        method: req.method && methods.has(req.method) ? req.method : "OTHER",
        route: op.unmatched ? "not_found" : op.route?.() ?? "unmatched",
        status,
        code: op.code ?? null,
        caller,
        ...op.failure,
      }), loggedAnyway(status, caller));
    };
    res.once("finish", done);
    res.once("close", done);
    return operations.run(op, listener, req, res);
  };
}

export function timeTick(tick: Tick, work: () => Promise<void>): Promise<void>;
export function timeTick(tick: Tick, work: () => void): void;
export function timeTick(tick: Tick, work: () => Promise<void> | void): Promise<void> | void {
  const op = begin();
  const done = () => finish(op, () => ({ event: "slow_tick", commit: deployedCommit, tick }));
  try {
    const pending = operations.run(op, work);
    if (pending) return pending.finally(done);
  } catch (error) {
    done();
    throw error;
  }
  done();
}
