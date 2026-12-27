// A request or one execution of a periodic job owns its own query counters, and writes at most one log line:
// a slow one, a refused request (4xx from a caller the server recognises), or a failure (5xx). One JSON object
// per line, with extra query and pool detail on slow operations. Weekly and per-release reports read the same lines
// (`scripts/request-log.ts`). Never a raw path, message text, target name, handle or token. A slow read of a Task,
// Doc or inbox list says which list it is (`variant`), and a read the web page made for a listed reason says it
// (`cause`): both fixed names, so slow reads can be put down to what started them (T-1351).
//
// Once a minute one `request_counts` line says how many requests each route template answered and how many of them
// were slow, which a count of slow lines alone cannot (T-404), broken down by `variant` in `variants` for the list
// routes that carry one, and how late the event loop ran callbacks: a query that is quick in Postgres is still timed
// long here when the loop is busy.
import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestListener } from "node:http";
import { monitorEventLoopDelay, type EventLoopUtilization } from "node:perf_hooks";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { CONVERSATION_KINDS, DOC_LIST_STATUSES, FETCH_CAUSE_HEADER, FETCH_CAUSES, OPEN_TASK_STATUSES, type FetchCause } from "@pier/shared/protocol";
import type { QueryPhase } from "./db/queryPhase.ts";

type Tick = "reconcile" | "push_delivery" | "side_question_sweep" | "panel_sweep" | "pr_watch" | "web_heartbeat" | "daemon_heartbeat";

/** Who made a request: an authenticated actor's kind, a runner's daemon, a token the server did not accept, or nobody. */
export type Caller = "agent" | "person" | "runner" | "token" | "none";

/** What is safe to log about an unexpected failure: the class name, PG's own codes, and where in Pier's code. */
interface Failure {
  readonly error: string;
  readonly sqlstate?: string;
  readonly constraint?: string;
  readonly at?: readonly string[];
}

interface PendingQuery {
  readonly start: number;
  readonly phase: QueryPhase;
}

interface Operation {
  readonly start: number;
  queries: number;
  queryMs: number;
  pendingQueries?: Set<PendingQuery>;
  longestQuery?: { ms: number; phase: QueryPhase };
  /** Most callers already queued just before any checkout, excluding this checkout. */
  checkoutMaxWaiting?: number;
  /** Time spent getting connections from the pool: waiting for a free one, or opening a new one. */
  checkoutMs?: number;
  /** Each checkout still waiting has contributed its negative start time to `checkoutMs`. */
  pendingCheckouts?: number;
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

// Count concurrent queries separately in the total, but compare individual, unrounded durations.
// Removing each entry once also makes late completions after a disconnect harmless.
function endQuery(op: Operation, query: PendingQuery, end: number): void {
  if (!op.pendingQueries?.delete(query)) return;
  const ms = end - query.start;
  op.queryMs += ms;
  if (!op.longestQuery || ms > op.longestQuery.ms) op.longestQuery = { ms, phase: query.phase };
}

export function timeQuery(op: Operation, phase: QueryPhase): () => void {
  const query = { start: performance.now(), phase };
  op.queries++;
  op.pendingQueries ??= new Set();
  op.pendingQueries.add(query);
  return () => endQuery(op, query, performance.now());
}

/** Starts timing a pool checkout for the current operation; call what it returns once the connection is there. */
export function timeCheckout(waiting: number): () => void {
  const op = current();
  if (!op) return () => {};
  op.checkoutMaxWaiting = Math.max(op.checkoutMaxWaiting ?? 0, waiting);
  op.pendingCheckouts = (op.pendingCheckouts ?? 0) + 1;
  op.checkoutMs = (op.checkoutMs ?? 0) - performance.now();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    op.pendingCheckouts = (op.pendingCheckouts ?? 1) - 1;
    op.checkoutMs = (op.checkoutMs ?? 0) + performance.now();
  };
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
  return { start: performance.now(), queries: 0, queryMs: 0, active: true };
}

/** Ends the operation and writes its line when it has one; says whether it was slow. */
function finish(op: Operation, fields: () => object, logged = false): boolean {
  op.active = false;
  const end = performance.now();
  const elapsed = end - op.start;
  const slow = elapsed > thresholdMs;
  if (logged || slow) {
    // A disconnect can leave several queries in flight. Stop each at the same instant.
    if (op.pendingQueries) {
      for (const query of op.pendingQueries) endQuery(op, query, end);
    }
    const checkoutMs = (op.checkoutMs ?? 0) + (op.pendingCheckouts ?? 0) * end;
    console.log(JSON.stringify({
      ...fields(),
      duration_ms: Math.round(elapsed),
      query_count: op.queries,
      query_ms: Math.round(op.queryMs),
      checkout_ms: Math.round(checkoutMs),
      ...(slow && {
        query_max_ms: Math.round(op.longestQuery?.ms ?? 0),
        query_max_phase: op.longestQuery?.phase ?? null,
        checkout_max_waiting: op.checkoutMaxWaiting ?? 0,
      }),
    }));
  }
  delete op.route;
  return slow;
}

type CountBucket = { requests: number; slow: number };

/** Per route template (`GET /api/inbox`) or tick (`tick reconcile`): operations finished this minute, and slow ones. */
const counts = new Map<string, CountBucket>();
/** Per list route template (`GET /api/docs`, `GET /api/tasks`, `GET /api/inbox`): operations this minute by `listVariant`. */
const variantCounts = new Map<string, Map<string, CountBucket>>();

function bump(map: Map<string, CountBucket>, key: string, slow: boolean): void {
  const entry = map.get(key);
  if (entry) {
    entry.requests += 1;
    if (slow) entry.slow += 1;
  } else map.set(key, { requests: 1, slow: slow ? 1 : 0 });
}

function count(key: string, slow: boolean, variant?: string): void {
  bump(counts, key, slow);
  if (variant !== undefined) {
    let byVariant = variantCounts.get(key);
    if (byVariant === undefined) {
      byVariant = new Map();
      variantCounts.set(key, byVariant);
    }
    bump(byVariant, variant, slow);
  }
}

const sortedObject = <T>(entries: Iterable<readonly [string, T]>): Record<string, T> =>
  Object.fromEntries([...entries].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const round1 = (ms: number): number => Math.round(ms * 10) / 10;

/**
 * Writes one `request_counts` line a minute while the server runs, for a minute that saw any operation. The counts
 * live in this process: a restart loses at most the minute under way. Returns the function that stops it.
 */
export function startRequestCounts(intervalMs = 60_000): () => void {
  counts.clear();
  variantCounts.clear();
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let utilization: EventLoopUtilization = performance.eventLoopUtilization();
  let since = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const busy = performance.eventLoopUtilization(utilization);
    utilization = performance.eventLoopUtilization();
    if (counts.size > 0) {
      const routes = sortedObject(counts);
      const variants =
        variantCounts.size === 0
          ? undefined
          : sortedObject([...variantCounts].map(([routeKey, byVariant]) => [routeKey, sortedObject(byVariant)] as const));
      console.log(JSON.stringify({
        event: "request_counts",
        commit: deployedCommit,
        window_ms: Math.round(now - since),
        routes,
        ...(variants === undefined ? {} : { variants }),
        loop_delay_ms: { p50: round1(delay.percentile(50) / 1e6), p99: round1(delay.percentile(99) / 1e6), max: round1(delay.max / 1e6) },
        loop_utilization: Math.round(busy.utilization * 1000) / 1000,
      }));
    }
    counts.clear();
    variantCounts.clear();
    delay.reset();
    since = now;
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
  };
}

/** Whether a request is logged whatever its duration: any failure, and refusals of callers the server recognises. */
const loggedAnyway = (status: number | null, caller: Caller): boolean =>
  status !== null && (status >= 500 || (status >= 400 && caller !== "none"));

const eventOf = (status: number | null): string =>
  status === null || status < 400 ? "slow_request" : status < 500 ? "rejected" : "failed";

const fetchCauses = new Set<string>(FETCH_CAUSES);

/** Why the web page says it asked (T-1351), when that is one of the fixed names; anything else is dropped. */
function causeOf(header: string | string[] | undefined): FetchCause | undefined {
  return typeof header === "string" && fetchCauses.has(header) ? (header as FetchCause) : undefined;
}

/** A Task list's filters, in the order that names it when it has several; `undeployed` and `ready` filter only when `true`. */
const TASK_LIST_FILTERS = ["origin_message_id", "ref", "waiting_for", "undeployed", "label", "home", "assignee", "ready"];
const ONLY_WHEN_TRUE = new Set(["undeployed", "ready"]);
const openStatuses = new Set<string>(OPEN_TASK_STATUSES);
const closedStatuses = new Set(["done", "canceled"]);
const conversationKinds = new Set<string>(CONVERSATION_KINDS);
const docListStatuses = new Set<string>(DOC_LIST_STATUSES);

/**
 * Which list a `GET /api/tasks`, `GET /api/docs` or `GET /api/inbox` is (T-1351), from the names of its parameters
 * and the fixed values of `status`, `kind`, `pinned`, `needs_me` and `include_read` alone: never a target, a folder, a reference,
 * a label or an id.
 */
export function listVariant(route: string, url: string | undefined): string | undefined {
  if (route !== "/api/tasks" && route !== "/api/inbox" && route !== "/api/docs") return undefined;
  const at = url?.indexOf("?") ?? -1;
  const query = new URLSearchParams(url === undefined || at < 0 ? "" : url.slice(at + 1));
  if (route === "/api/docs") {
    if (query.get("pinned") === "true") return "pinned";
    if (query.has("home")) return "home";
    if (query.has("folder")) return "folder";
    const status = query.get("status");
    if (status === null) return "all";
    return docListStatuses.has(status) ? status : "other";
  }
  const more = query.has("before") ? ":more" : "";
  if (route === "/api/inbox") {
    if (query.get("needs_me") === "true") return "needs_me";
    const kind = query.get("kind");
    const which = kind === null ? "all" : conversationKinds.has(kind) ? kind : "other";
    return `${which}${query.get("include_read") === "true" ? ":read" : ""}${more}`;
  }
  const filter = TASK_LIST_FILTERS.find((name) => (ONLY_WHEN_TRUE.has(name) ? query.get(name) === "true" : query.has(name)));
  if (filter !== undefined) return `${filter}${more}`;
  const statuses = query.get("status")?.split(",") ?? [];
  const which = statuses.every((status) => openStatuses.has(status))
    ? "open"
    : statuses.includes("all") ? "all" : statuses.every((status) => closedStatuses.has(status)) ? "closed" : "other";
  return `${which}${more}`;
}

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

/** What a slow read adds: which list it is, and why the web page says it asked. */
function listedReads(variant: string | undefined, header: string | string[] | undefined): object {
  const cause = causeOf(header);
  return { ...(variant === undefined ? {} : { variant }), ...(cause === undefined ? {} : { cause }) };
}

export function timeRequests(listener: RequestListener): RequestListener {
  return (req, res) => {
    const op = begin();
    const done = () => {
      res.off("finish", done);
      res.off("close", done);
      const status = res.headersSent ? res.statusCode : null;
      // A token the server did not accept still says a program, not a passer-by, was refused.
      const caller = op.caller ?? (req.headers.authorization === undefined ? "none" : "token");
      const method = req.method && methods.has(req.method) ? req.method : "OTHER";
      const route = op.unmatched ? "not_found" : op.route?.() ?? "unmatched";
      const variant = method === "GET" ? listVariant(route, req.url) : undefined;
      const slow = finish(op, () => ({
        event: eventOf(status),
        commit: deployedCommit,
        method,
        route,
        status,
        code: op.code ?? null,
        caller,
        ...(method === "GET" && listedReads(variant, req.headers[FETCH_CAUSE_HEADER])),
        ...op.failure,
      }), loggedAnyway(status, caller));
      count(`${method} ${route}`, slow, variant);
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
  const done = () => count(`tick ${tick}`, finish(op, () => ({ event: "slow_tick", commit: deployedCommit, tick })));
  try {
    const pending = operations.run(op, work);
    if (pending) return pending.finally(done);
  } catch (error) {
    done();
    throw error;
  }
  done();
}
