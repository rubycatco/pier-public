import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { surviveLostConnections, warnOnceWhenLost } from "./lostConnections.ts";
import { createRealPgDatabase, type RealPgDatabase } from "./testing.ts";

// The lease's pool and the migration's client (T-1005); the application's pool is in client.realPg.test.ts.
let postgres: RealPgDatabase;
let observer: pg.Client;
beforeAll(async () => {
  postgres = await createRealPgDatabase();
  observer = new pg.Client({ connectionString: postgres.url });
  await observer.connect();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await observer.end();
  await postgres.drop();
});

const pidOf = async (client: pg.ClientBase) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
const terminate = async (pid: number) => {
  const { rows } = await observer.query<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]);
  expect(rows).toEqual([{ terminated: true }]);
};

it("keeps a pool's checked-out client that is dropped mid-transaction from ending the process", async () => {
  const pool = new pg.Pool({ connectionString: postgres.url, max: 1 });
  surviveLostConnections(pool, "A connection of the lease's pool");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const client = await pool.connect();
    await client.query("BEGIN");
    const pid = await pidOf(client);
    await terminate(pid);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("A connection of the lease's pool was lost: terminating connection due to administrator command"));

    await expect(client.query("SELECT 1")).rejects.toThrow();
    client.release();
    const next = await pool.connect();
    try {
      expect(await pidOf(next)).not.toBe(pid);
    } finally {
      next.release();
    }
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    await pool.end();
  }
});

it("keeps a lone client that is dropped from ending the process", async () => {
  const client = new pg.Client({ connectionString: postgres.url });
  warnOnceWhenLost(client, "The migration's database connection");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await client.connect();
  await terminate(await pidOf(client));
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("The migration's database connection was lost: terminating connection due to administrator command"));
  await expect(client.query("SELECT 1")).rejects.toThrow();
  expect(warn).toHaveBeenCalledTimes(1);
  await client.end();
});
