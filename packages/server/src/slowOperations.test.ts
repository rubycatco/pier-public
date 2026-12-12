import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { captureRoute, noteCaller, noteErrorCode, safeFailure, timeRequests, timeTick } from "./slowOperations.ts";

vi.hoisted(() => vi.stubEnv("PIER_SLOW_OPERATION_MS", "20"));
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllEnvs());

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
      { event: "slow_request", commit: null, method: "GET", route: "/files/:id", status: 206, code: null, caller: "token", duration_ms: 21, query_count: 0, query_ms: 0 },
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
  const server = createServer(timeRequests((req, res) => {
    now += 21;
    res.on("close", closed.resolve);
    req.destroy();
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await new Promise<void>((resolve) => {
      get(`http://127.0.0.1:${(server.address() as AddressInfo).port}/secret`).on("error", () => resolve());
    });
    await closed.promise;
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { event: "slow_request", commit: null, method: "GET", route: "unmatched", status: null, code: null, caller: "none", duration_ms: 21, query_count: 0, query_ms: 0 },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("writes a slow refusal once, as a refusal with its duration, and a passer-by's refusal only when slow", async () => {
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
    await post(25, "Bearer secret");
    await post(5);
    await post(25);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const line = { event: "rejected", commit: null, method: "POST", route: "/things/:id", status: 409, code: "UNSEEN_MESSAGES", duration_ms: 25, query_count: 0, query_ms: 0 };
  expect(log.mock.calls.map(([text]) => JSON.parse(text))).toEqual([{ ...line, caller: "agent" }, { ...line, caller: "none" }]);
});

it("keeps only allowlisted fields of a failure, and a SQLSTATE only from a database error", () => {
  const pipe = Object.assign(new Error("write EPIPE to secret"), { code: "EPIPE" });
  expect(safeFailure(pipe)).toEqual({ error: "Error", at: expect.any(Array) });
  const odd = Object.assign(new Error("secret"), { name: "Not safe: secret", severity: "ERROR", code: "23505", constraint: "Secret Name" });
  expect(safeFailure(odd)).toEqual({ error: "Error", sqlstate: "23505", at: expect.any(Array) });
  expect(safeFailure("secret")).toEqual({ error: "Error" });
});
