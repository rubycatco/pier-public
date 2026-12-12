// The one log line per refused or failed request (slowOperations.ts), through the real server, with a threshold
// no request here reaches: every line below is written because of its status, not its duration.
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "./db/testing.ts";
import { createApp } from "./http/app.ts";
import { apiClient } from "./http/testing.ts";
import { startServer } from "./server.ts";

vi.hoisted(() => vi.stubEnv("PIER_SLOW_OPERATION_MS", "600000"));
let postgres: RealPgDatabase;
beforeAll(async () => { postgres = await createRealPgDatabase(); });
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { vi.unstubAllEnvs(); await postgres.drop(); });

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const release = { build: { commit: COMMIT }, previous_commit: null, added_pr_count: 0, pull_requests: [], checkpoints: {} };

/** A PG error as node-postgres raises it, wrapped as Drizzle wraps it: both messages carry what people wrote. */
function databaseFailure(secret: string): Error {
  const pg = Object.assign(new Error(`duplicate key value violates unique constraint: ${secret}`), {
    name: "error", severity: "ERROR", code: "23505", constraint: "messages_pkey", detail: `Key (content)=(${secret})`,
  });
  return Object.assign(new Error(`Failed query: insert into messages values ($1)\nparams: ${secret}`, { cause: pg }), {
    name: "DrizzleQueryError",
  });
}

it("writes one line per refusal or failure with the route template, code and caller, and nothing people wrote", async () => {
  const { db } = postgres.connect();
  const { owner, agent, channelName } = await db.transaction(seedWorkspace);
  const setup = apiClient(createApp({ db, isDraining: () => false }));
  const target = `#${channelName}`;
  await setup.send(owner, target, "can you look at the build?");
  await setup.read(agent, target, "?unread=true");
  await setup.send(owner, target, "PRIVATE-CORRECTION-TEXT");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const server = await startServer({ db, port: 0, hostname: "127.0.0.1", release });
  const call = async (path: string, init: RequestInit = {}, token?: string) => {
    const headers = { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) };
    const response = await fetch(server.url + path, { ...init, headers: { ...headers, ...init.headers } });
    await response.text();
    return response.status;
  };
  const lines = () => log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
  try {
    // An agent asks for a Task that does not exist: the endpoint matched, so the line names it.
    expect(await call("/api/tasks/T-99999", {}, agent.token)).toBe(404);
    // The Freshness Gate: the 409 body lists the unseen message; the line only names the code.
    const messages = `/api/conversations/${encodeURIComponent(target)}/messages`;
    expect(await call(messages, { method: "POST", body: JSON.stringify({ content: "PRIVATE-SEND-TEXT" }) }, agent.token)).toBe(409);
    // No endpoint at all.
    expect(await call("/api/no-such-endpoint/PRIVATE-PATH", {}, agent.token)).toBe(404);
    // A token the server does not know is a program refused; a passer-by with no token is not logged.
    expect(await call("/api/tasks/T-1", {}, "pier_usr_PRIVATE-TOKEN")).toBe(401);
    expect(await call("/api/tasks/T-1")).toBe(401);
    expect(await call("/PRIVATE-scanner-probe.php")).toBe(404);
    // A runner's daemon refused.
    expect(await call("/api/runner/pause", { method: "POST", body: "{" }, owner.token)).toBe(401);

    // Unexpected failures: the API's 500, and a public link's own static 500.
    vi.spyOn(db, "select").mockImplementation(() => { throw databaseFailure("PRIVATE-DRAFT-TEXT"); });
    expect(await call("/api/tasks/T-1", {}, agent.token)).toBe(500);
    expect(await call("/p/PRIVATE-PUBLIC-TOKEN-0123456789abcdef.txt")).toBe(500);
    vi.mocked(db.select).mockRestore();
  } finally {
    await server.close();
  }

  const requests = lines().filter((line) => line.event !== "slow_tick");
  const commit = COMMIT.slice(0, 12);
  const durations = { duration_ms: expect.any(Number), query_count: expect.any(Number), query_ms: expect.any(Number) };
  expect(requests).toEqual(expect.arrayContaining([
    { event: "rejected", commit, method: "GET", route: "/api/tasks/:ref", status: 404, code: "TASK_NOT_FOUND", caller: "agent", ...durations },
    { event: "rejected", commit, method: "POST", route: "/api/conversations/:target/messages", status: 409, code: "UNSEEN_MESSAGES", caller: "agent", ...durations },
    { event: "rejected", commit, method: "GET", route: "not_found", status: 404, code: "NOT_FOUND", caller: "agent", ...durations },
    { event: "rejected", commit, method: "GET", route: "/api/tasks/:ref", status: 401, code: "UNAUTHENTICATED", caller: "token", ...durations },
    { event: "rejected", commit, method: "POST", route: "/api/runner/pause", status: 401, code: "UNAUTHENTICATED", caller: "token", ...durations },
    {
      event: "failed", commit, method: "GET", route: "/api/tasks/:ref", status: 500, code: "INTERNAL", caller: "token",
      error: "DrizzleQueryError", sqlstate: "23505", constraint: "messages_pkey", at: expect.any(Array), ...durations,
    },
    {
      event: "failed", commit, method: "GET", route: "/p/:token", status: 500, code: null, caller: "none",
      error: "DrizzleQueryError", sqlstate: "23505", constraint: "messages_pkey", at: expect.any(Array), ...durations,
    },
  ]));
  // The anonymous 401 and the probe are not logged; every other request is, once.
  expect(requests).toHaveLength(7);
  for (const frame of requests.flatMap((line) => (line.at as string[] | undefined) ?? [])) expect(frame).toMatch(/^server\/src\/[\w./-]+\.ts:\d+$/);
  expect(JSON.stringify(requests)).not.toContain("PRIVATE");
  expect(JSON.stringify(requests)).not.toContain(channelName);
});
