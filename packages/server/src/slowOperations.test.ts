import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { timeClientQueries } from "./db/timedPool.ts";
import { captureRoute, listVariant, noteCaller, noteErrorCode, safeFailure, startRequestCounts, timeCheckout, timeRequests, timeTick } from "./slowOperations.ts";

vi.hoisted(() => vi.stubEnv("PIER_SLOW_OPERATION_MS", "20"));
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllEnvs());

const noQueries = { query_count: 0, query_ms: 0, query_max_ms: 0, query_max_phase: null, checkout_max_waiting: 0 };

it("times the streamed response through finish, keeping only the method, template, status and counters", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Hono();
  app.use(captureRoute);
  const stream = new TransformStream<Uint8Array>();
  app.get("/files/:id", () => new Response(stream.readable, { status: 206 }));
  const server = createServer(timeRequests(getRequestListener(app.fetch)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/files/private?token=secret`;
    const read = fetch(url, { headers: { authorization: "Bearer secret" } }).then((r) => r.text());
    const writer = stream.writable.getWriter();
    await writer.write(new Uint8Array([65]));
    expect(log).not.toHaveBeenCalled();
    now += 21;
    await writer.close();
    expect(await read).toBe("A");
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { event: "slow_request", commit: null, method: "GET", route: "/files/:id", status: 206, code: null, caller: "token", duration_ms: 21, ...noQueries, checkout_ms: 0 },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("logs an early disconnect once with no status and suppresses ticks at or below the threshold", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  timeTick("web_heartbeat", () => { now += 20; });
  expect(log).not.toHaveBeenCalled();
  const closed = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<never>();
  let checkedOut: (() => void) | undefined;
  const client = { query: (_text: string, _values: unknown[]) => pending.promise };
  timeClientQueries(client);
  const server = createServer(timeRequests((req, res) => {
    void client.query("select * from private_table where id = $1 for share", ["secret"]).catch(() => {});
    now += 6;
    void client.query("commit", []).catch(() => {});
    checkedOut = timeCheckout(2);
    now += 15;
    res.on("close", closed.resolve);
    req.destroy();
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await new Promise<void>((resolve) => {
      get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/secret`).on("error", () => resolve());
    });
    await closed.promise;
    now += 50;
    checkedOut?.();
    pending.reject(new Error("secret"));
    await pending.promise.catch(() => {});
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { event: "slow_request", commit: null, method: "GET", route: "unmatched", status: null, code: null, caller: "none",
        duration_ms: 21, query_count: 2, query_ms: 36, query_max_ms: 21, query_max_phase: "row_lock", checkout_ms: 15, checkout_max_waiting: 2 },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("writes a refusal only when it was slow, as a slow request with its status and code", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Hono();
  app.use(captureRoute);
  app.post("/things/:id", (c) => {
    if (c.req.header("authorization")) noteCaller("agent");
    now += Number(c.req.query("ms"));
    noteErrorCode("UNSEEN_MESSAGES");
    return c.json({ error: { code: "UNSEEN_MESSAGES" } }, 409);
  });
  const server = createServer(timeRequests(getRequestListener(app.fetch)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/things/secret`;
  const post = (ms: number, authorization?: string) =>
    fetch(`${base}?ms=${ms}`, { method: "POST", headers: authorization ? { authorization } : {} }).then((r) => r.text());
  try {
    await post(5, "Bearer secret");
    await post(25, "Bearer secret");
    await post(5);
    await post(25);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const line = { event: "slow_request", commit: null, method: "POST", route: "/things/:id", status: 409, code: "UNSEEN_MESSAGES", duration_ms: 25, ...noQueries, checkout_ms: 0 };
  expect(log.mock.calls.map(([text]) => JSON.parse(text))).toEqual([{ ...line, caller: "agent" }, { ...line, caller: "none" }]);
});

it("keeps only allowlisted fields of a failure, and a SQLSTATE only from a database error", () => {
  const pipe = Object.assign(new Error("write EPIPE to secret"), { code: "EPIPE" });
  expect(safeFailure(pipe)).toEqual({ error: "Error", at: expect.any(Array) });
  const odd = Object.assign(new Error("secret"), { name: "Not safe: secret", severity: "ERROR", code: "23505", constraint: "Secret Name" });
  expect(safeFailure(odd)).toEqual({ error: "Error", sqlstate: "23505", at: expect.any(Array) });
  expect(safeFailure("secret")).toEqual({ error: "Error" });
});

it("counts each minute's requests and ticks by template, slow ones apart, with how late the event loop ran", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = startRequestCounts(1_000);
  try {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const app = new Hono();
    app.use(captureRoute);
    app.get("/things/:id", (c) => {
      now += Number(c.req.query("ms"));
      return c.text("ok");
    });
    const server = createServer(timeRequests(getRequestListener(app.fetch)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const ms of [1, 25, 2]) await (await fetch(`${base}/things/secret?ms=${ms}`)).text();
      await (await fetch(`${base}/secret`)).text();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    timeTick("reconcile", () => { now += 1; });
    log.mockClear();
    now += 1_000;
    vi.advanceTimersByTime(1_000);
    const [line, ...rest] = log.mock.calls.map(([text]) => JSON.parse(text));
    expect(rest).toEqual([]);
    expect(line).toEqual({
      event: "request_counts",
      commit: null,
      window_ms: expect.any(Number),
      routes: {
        "GET /things/:id": { requests: 3, slow: 1 },
        "GET /*": { requests: 1, slow: 0 },
        "tick reconcile": { requests: 1, slow: 0 },
      },
      loop_delay_ms: { p50: expect.any(Number), p99: expect.any(Number), max: expect.any(Number) },
      loop_utilization: expect.any(Number),
    });
    expect(JSON.stringify(line)).not.toContain("secret");
    // A minute with nothing in it writes no line.
    log.mockClear();
    vi.advanceTimersByTime(1_000);
    expect(log).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("counts a checkout still waiting when the operation ends, up to that moment", () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let checkedOut: (() => void) | undefined;
  timeTick("push_delivery", () => {
    const first = timeCheckout(3);
    now += 5;
    first();
    checkedOut = timeCheckout(1);
    now += 30;
  });
  checkedOut?.();
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { event: "slow_tick", commit: null, tick: "push_delivery", duration_ms: 35, ...noQueries, checkout_ms: 35, checkout_max_waiting: 3 },
  ]);
});

it("keeps a longer completed query over concurrent and unfinished calls, comparing before rounding", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const first = Promise.withResolvers<never>();
  const last = Promise.withResolvers<never>();
  const client = {
    query(config: { text: string }, _values: unknown[]) {
      if (config.text === "commit") return first.promise;
      if (config.text === "rollback") return last.promise;
      now += 21.1;
      throw new Error("secret");
    },
  };
  timeClientQueries(client);
  await timeTick("reconcile", async () => {
    const failed = client.query({ text: "commit" }, []).catch(() => {});
    expect(() => client.query({ text: "select 'secret'" }, [])).toThrow("secret");
    now += 0.3;
    first.reject(new Error("secret"));
    await failed;
    void client.query({ text: "rollback" }, []).catch(() => {});
    now += 4;
  });
  last.reject(new Error("secret"));
  await last.promise.catch(() => {});
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { event: "slow_tick", commit: null, tick: "reconcile", duration_ms: 25, query_count: 3, query_ms: 47,
      query_max_ms: 21, query_max_phase: "commit", checkout_ms: 0, checkout_max_waiting: 0 },
  ]);
});

it("adds to a slow read which list it is and the page's listed cause, never a parameter's value (T-1351)", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Hono();
  app.use(captureRoute);
  const slow = () => { now += 21; return new Response("{}"); };
  app.get("/api/tasks", slow);
  app.post("/api/tasks", slow);
  app.get("/api/refs", slow);
  const server = createServer(timeRequests(getRequestListener(app.fetch)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const origin = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
    await (await fetch(`${base}/api/tasks?status=all&origin_message_id=${origin}&limit=200`, { headers: { "x-pier-cause": "task" } })).text();
    await (await fetch(`${base}/api/tasks?status=done%2Ccanceled&limit=30`, { headers: { "x-pier-cause": "../etc" } })).text();
    await (await fetch(`${base}/api/tasks`, { method: "POST", headers: { "x-pier-cause": "task" } })).text();
    await (await fetch(`${base}/api/refs?ref=T-7`, { headers: { "x-pier-cause": "conv" } })).text();
    const lines = log.mock.calls.map(([line]) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map(({ method, route, variant, cause }) => ({ method, route, variant, cause }))).toEqual([
      { method: "GET", route: "/api/tasks", variant: "origin_message_id", cause: "task" },
      { method: "GET", route: "/api/tasks", variant: "closed", cause: undefined },
      { method: "POST", route: "/api/tasks", variant: undefined, cause: undefined },
      { method: "GET", route: "/api/refs", variant: undefined, cause: "conv" },
    ]);
    expect(log.mock.calls.join("\n")).not.toMatch(new RegExp(`${origin}|T-7|etc`));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("names a Task, Doc or inbox list from its parameters' names and fixed values alone, and ready, undeployed or pinned only when true", () => {
  expect(listVariant("/api/tasks", "/api/tasks?status=backlog%2Ctodo%2Cin_progress%2Cwaiting&limit=200")).toBe("open");
  expect(listVariant("/api/tasks", "/api/tasks?status=backlog,todo,in_progress,waiting&limit=200&before=T-90")).toBe("open:more");
  expect(listVariant("/api/tasks", "/api/tasks")).toBe("open");
  expect(listVariant("/api/tasks", "/api/tasks?status=done%2Ccanceled&limit=30")).toBe("closed");
  expect(listVariant("/api/tasks", "/api/tasks?status=all&ref=T-40%2CT-41&limit=200")).toBe("ref");
  expect(listVariant("/api/tasks", "/api/tasks?waiting_for=me&limit=200")).toBe("waiting_for");
  expect(listVariant("/api/tasks", "/api/tasks?status=done&undeployed=true&limit=200")).toBe("undeployed");
  expect(listVariant("/api/tasks", "/api/tasks?status=done&undeployed=false&limit=200")).toBe("closed");
  expect(listVariant("/api/tasks", "/api/tasks?ready=true&status=done")).toBe("ready");
  expect(listVariant("/api/tasks", "/api/tasks?ready=false")).toBe("open");
  expect(listVariant("/api/tasks", "/api/tasks?ready=false&undeployed=no&assignee=me")).toBe("assignee");
  expect(listVariant("/api/tasks", "/api/tasks?label=outcome%3DD-4&status=all")).toBe("label");
  expect(listVariant("/api/tasks", "/api/tasks?status=all")).toBe("all");
  expect(listVariant("/api/tasks", "/api/tasks?status=done,todo")).toBe("other");
  expect(listVariant("/api/docs", "/api/docs")).toBe("all");
  expect(listVariant("/api/docs", "/api/docs?pinned=true")).toBe("pinned");
  expect(listVariant("/api/docs", "/api/docs?pinned=false")).toBe("all");
  expect(listVariant("/api/docs", "/api/docs?pinned=true&folder=pier%2Fsecret&home=%23priv")).toBe("pinned");
  expect(listVariant("/api/docs", "/api/docs?home=%23secret-room")).toBe("home");
  expect(listVariant("/api/docs", "/api/docs?folder=pier%2Fsecret-folder")).toBe("folder");
  expect(listVariant("/api/docs", "/api/docs?status=active")).toBe("active");
  expect(listVariant("/api/docs", "/api/docs?status=archived")).toBe("archived");
  expect(listVariant("/api/docs", "/api/docs?status=secret")).toBe("other");
  expect(listVariant("/api/inbox", "/api/inbox")).toBe("all");
  expect(listVariant("/api/inbox", "/api/inbox?kind=thread")).toBe("thread");
  expect(listVariant("/api/inbox", "/api/inbox?kind=thread&include_read=true&before=x")).toBe("thread:read:more");
  expect(listVariant("/api/inbox", "/api/inbox?needs_me=true")).toBe("needs_me");
  expect(listVariant("/api/inbox", "/api/inbox?kind=secret")).toBe("other");
  expect(listVariant("/api/refs", "/api/refs?ref=T-1")).toBeUndefined();
});

it("breaks down request_counts by variant for fast and slow list GETs, resets each minute, and logs no parameter values", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = startRequestCounts(1_000);
  try {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const app = new Hono();
    app.use(captureRoute);
    const answer = (c: { req: { query(name: string): string | undefined }; text(body: string): Response }) => {
      now += Number(c.req.query("ms") ?? "1");
      return c.text("ok");
    };
    app.get("/api/docs", answer);
    app.post("/api/docs", answer);
    app.get("/api/tasks", answer);
    app.get("/api/inbox", answer);
    app.get("/api/version", answer);
    const server = createServer(timeRequests(getRequestListener(app.fetch)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await (await fetch(`${base}/api/docs?ms=1`)).text();
      await (await fetch(`${base}/api/docs?ms=25`)).text();
      await (await fetch(`${base}/api/docs?pinned=true&ms=2`)).text();
      await (await fetch(`${base}/api/docs?folder=pier%2Ftop-secret-folder&ms=1`)).text();
      await (await fetch(`${base}/api/docs?ms=1`, { method: "POST" })).text();
      await (await fetch(`${base}/api/tasks?status=done&undeployed=true&ms=3`)).text();
      await (await fetch(`${base}/api/tasks?status=done&undeployed=true&ms=25`)).text();
      await (await fetch(`${base}/api/tasks?ms=2`)).text();
      await (await fetch(`${base}/api/inbox?kind=thread&include_read=true&ms=2`)).text();
      log.mockClear();
      now += 1_000;
      vi.advanceTimersByTime(1_000);

      const [first] = log.mock.calls.map(([text]) => JSON.parse(text) as {
        routes: Record<string, { requests: number; slow: number }>;
        variants?: Record<string, Record<string, { requests: number; slow: number }>>;
      });
      expect(first?.routes).toEqual({
        "GET /api/docs": { requests: 4, slow: 1 },
        "GET /api/inbox": { requests: 1, slow: 0 },
        "GET /api/tasks": { requests: 3, slow: 1 },
        "POST /api/docs": { requests: 1, slow: 0 },
      });
      expect(first?.variants).toEqual({
        "GET /api/docs": {
          all: { requests: 2, slow: 1 },
          folder: { requests: 1, slow: 0 },
          pinned: { requests: 1, slow: 0 },
        },
        "GET /api/inbox": {
          "thread:read": { requests: 1, slow: 0 },
        },
        "GET /api/tasks": {
          open: { requests: 1, slow: 0 },
          undeployed: { requests: 2, slow: 1 },
        },
      });
      // Every route's variant totals sum to its route total.
      for (const [routeKey, byVariant] of Object.entries(first!.variants!)) {
        const totals = Object.values(byVariant).reduce(
          (acc, entry) => ({ requests: acc.requests + entry.requests, slow: acc.slow + entry.slow }),
          { requests: 0, slow: 0 },
        );
        expect(totals, routeKey).toEqual(first!.routes[routeKey]);
      }
      expect(JSON.stringify(first)).not.toContain("top-secret-folder");

      // Next minute clears variants; a route without variants omits the `variants` field.
      log.mockClear();
      await (await fetch(`${base}/api/version?ms=1`)).text();
      now += 1_000;
      vi.advanceTimersByTime(1_000);
      const [second] = log.mock.calls.map(([text]) => JSON.parse(text) as Record<string, unknown>);
      expect(second?.routes).toEqual({ "GET /api/version": { requests: 1, slow: 0 } });
      expect("variants" in second!).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    stop();
    vi.useRealTimers();
  }
});
