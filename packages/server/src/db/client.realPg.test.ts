import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createRealPgDatabase, type RealPgDatabase } from "./testing.ts";

let postgres: RealPgDatabase;
beforeAll(async () => { postgres = await createRealPgDatabase(); });
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await postgres.drop(); });

it("keeps serving queries after successive idle connections are lost", async () => {
  const { db } = postgres.connect({ maxConnections: 1 });
  const observer = postgres.connect().db;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const backend = async () => {
    const result = await db.execute(sql`SELECT pg_backend_pid() AS pid`) as { rows: { pid: number }[] };
    return result.rows[0]!.pid;
  };

  let pid = await backend();
  for (let round = 1; round <= 2; round++) {
    // The query has returned its client to the pool. Only disconnect that idle backend.
    const result = await observer.execute(sql`
      SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
      WHERE datname = current_database() AND pid = ${pid} AND state = 'idle'
    `);
    expect(result).toMatchObject({ rows: [{ terminated: true }] });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(round));
    expect(warn).toHaveBeenLastCalledWith("A database connection was lost: terminating connection due to administrator command");
    const next = await backend();
    expect(next).not.toBe(pid);
    pid = next;
  }
});

// T-1005: a failover dropped a connection checked out for a transaction, between two of its statements. pg emitted
// `error` with no query to hand it to and no listener, which ended the server. pg_terminate_backend takes that path.
it("fails the transaction, not the process, when its connection is dropped between statements", async () => {
  const { db } = postgres.connect({ maxConnections: 1 });
  const observer = postgres.connect().db;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let dropped!: () => void;
  const afterTheDrop = new Promise<void>((resolve) => { dropped = resolve; });
  let inTransaction!: (pid: number) => void;
  const backendOfTheTransaction = new Promise<number>((resolve) => { inTransaction = resolve; });

  const transaction = db.transaction(async (tx) => {
    const result = await tx.execute(sql`SELECT pg_backend_pid() AS pid`) as { rows: { pid: number }[] };
    inTransaction(result.rows[0]!.pid);
    await afterTheDrop;
    await tx.execute(sql`SELECT 1`);
  });
  const pid = await backendOfTheTransaction;
  await vi.waitFor(async () => {
    const result = await observer.execute(sql`SELECT state FROM pg_stat_activity WHERE pid = ${pid}`);
    expect(result).toMatchObject({ rows: [{ state: "idle in transaction" }] });
  });
  const terminated = await observer.execute(sql`SELECT pg_terminate_backend(${pid}) AS terminated`);
  expect(terminated).toMatchObject({ rows: [{ terminated: true }] });
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("A database connection was lost: terminating connection due to administrator command"));
  dropped();

  await expect(transaction).rejects.toThrow();
  // The pool discarded the dead client: the next query runs on a new backend.
  const next = await db.execute(sql`SELECT pg_backend_pid() AS pid`) as { rows: { pid: number }[] };
  expect(next.rows[0]!.pid).not.toBe(pid);
  // The termination and the closed socket each report an error; one warning is enough.
  expect(warn).toHaveBeenCalledTimes(1);
});

it("propagates a transaction error without replaying the write", async () => {
  const { db } = postgres.connect();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await db.execute(sql`CREATE TABLE attempts (id integer GENERATED ALWAYS AS IDENTITY)`);
  await expect(db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO attempts DEFAULT VALUES`);
    await tx.execute(sql`SELECT 1/0`);
  })).rejects.toMatchObject({ cause: { code: "22012" } });

  // The row rolls back, but each attempted insert consumes an identity value.
  await db.execute(sql`INSERT INTO attempts DEFAULT VALUES`);
  expect(await db.execute(sql`SELECT id FROM attempts`)).toMatchObject({ rows: [{ id: 2 }] });
  expect(warn).not.toHaveBeenCalled();
});
