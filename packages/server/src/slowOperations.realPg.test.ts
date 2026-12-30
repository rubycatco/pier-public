import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { advanceReadCursor } from "./conversations/readState.ts";
import { lockConversationsInOrder } from "./db/locks.ts";
import { conversations } from "./db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "./db/testing.ts";
import { createApp } from "./http/app.ts";
import { apiClient } from "./http/testing.ts";
import { createOrchestrator } from "./runs/orchestrator.ts";
import { operations, timeTick } from "./slowOperations.ts";
import { startServer } from "./server.ts";

vi.hoisted(() => vi.stubEnv("PIER_SLOW_OPERATION_MS", "0"));
let postgres: RealPgDatabase;
beforeAll(async () => { postgres = await createRealPgDatabase(); });
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { vi.unstubAllEnvs(); await postgres.drop(); });

it("attributes queued pool queries and failed transactions to the operation that issued them", async () => {
  const { db } = postgres.connect({ maxConnections: 1 });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = timeTick("push_delivery", () => db.transaction(async (tx) => {
    holding.resolve();
    await release.promise;
    await tx.execute(sql`select 1/0`);
  }));
  await holding.promise;
  const second = timeTick("pr_watch", async () => { await db.execute(sql`select pg_sleep(0.025)`); });
  // Let the pool.query above queue before a promise-based transaction checkout joins it.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const third = timeTick("reconcile", () => db.transaction(async () => {}));
  release.resolve();
  await expect(first).rejects.toThrow();
  await Promise.all([second, third]);
  const lines = log.mock.calls.map(([line]) => JSON.parse(line));
  expect(lines).toEqual([
    expect.objectContaining({ event: "slow_tick", tick: "push_delivery", query_count: 3, checkout_max_waiting: 0 }),
    expect.objectContaining({ event: "slow_tick", tick: "pr_watch", query_count: 1, query_max_phase: "read", checkout_max_waiting: 0 }),
    expect.objectContaining({ event: "slow_tick", tick: "reconcile", query_count: 2, query_max_phase: expect.stringMatching(/^(begin|commit)$/), checkout_max_waiting: 1 }),
  ]);
  expect(lines[1].query_ms).toBeGreaterThanOrEqual(24);
  expect(lines[1].query_max_ms).toBe(lines[1].query_ms);
  // The second waited for the only connection while the first held it: checkout time, not query time.
  expect(lines[1].checkout_ms).toBeGreaterThan(0);
});

it("recognises the actual locking and cursor statements inside a transaction without logging their inputs", async () => {
  const { db } = postgres.connect();
  const { owner, channelId } = await db.transaction(seedWorkspace);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await db.transaction(async (tx) => {
    await timeTick("reconcile", () => lockConversationsInOrder(tx, [channelId]));
    await timeTick("reconcile", async () => { await tx.select().from(conversations).limit(1).for("share"); });
    await timeTick("reconcile", async () => { await advanceReadCursor(tx, owner.id, { id: channelId, kind: "channel" }, 0); });
  });
  const lines = log.mock.calls.map(([line]) => JSON.parse(line));
  expect(lines.map((line) => line.query_max_phase)).toEqual(["advisory_lock", "row_lock", "read_state_write"]);
  expect(JSON.stringify(lines)).not.toMatch(/read_states|conversations|pg_advisory/i);
  expect(JSON.stringify(lines)).not.toContain(channelId);
  expect(JSON.stringify(lines)).not.toContain(owner.id);
});

it("keeps the notification, wake record and reconcile queries out of a message request", async () => {
  const { db } = postgres.connect();
  const { owner, channelId } = await db.transaction(seedWorkspace);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const orchestrator = createOrchestrator({ db, send: () => false });
  const control = apiClient(createApp({ db, isDraining: () => false }));
  const api = apiClient(createApp({ db, isDraining: () => false, onMessageSent: orchestrator.messageSent }));
  const send = async (client: typeof api) => {
    const op = { start: performance.now(), active: true, queries: 0, queryMs: 0 };
    const result = await operations.run(op, () => client.send(owner, channelId, "hello"));
    expect(result.status).toBe(201);
    // Keep the request counters live until every queued callback has actually run.
    await orchestrator.reconcile();
    return op.queries;
  };
  const withoutNotifications = await send(control);
  log.mockClear();
  expect(await send(api)).toBe(withoutNotifications);
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(expect.objectContaining({
    event: "slow_tick", tick: "reconcile", query_count: expect.any(Number),
  }));
  await orchestrator.stop();
});

it("uses the registered route on early authorization responses and a fixed label for unknown paths", async () => {
  const { db } = postgres.connect();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const webRoot = fileURLToPath(new URL("../../web/public", import.meta.url));
  const server = await startServer({ db, port: 0, hostname: "127.0.0.1", memoryRoot: ".", webRoot });
  try {
    await (await fetch(server.url + "/api/conversations/secret/messages?token=secret")).text();
    await (await fetch(server.url + "/git/memory/secret.git/info/refs")).text();
    await (await fetch(server.url + "/favicon.svg")).text();
    await (await fetch(server.url + "/secret.json")).text();
  } finally {
    await server.close();
  }
  // Socket finish events can arrive in a different order even when the client reads each body in turn.
  const requests = log.mock.calls.map(([line]) => JSON.parse(line)).filter((entry) => entry.event !== "slow_tick");
  expect(requests).toHaveLength(4);
  expect(requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "slow_request", method: "GET", route: "/api/conversations/:target/messages", status: 401, caller: "none" }),
    expect.objectContaining({ event: "slow_request", method: "GET", route: "/git/*", status: 401, caller: "none" }),
    expect.objectContaining({ method: "GET", route: "/*", status: 200, query_count: 0 }),
    expect.objectContaining({ event: "slow_request", method: "GET", route: "not_found", status: 404, code: "NOT_FOUND" }),
  ]));
  expect(JSON.stringify(requests)).not.toContain("secret");
});
