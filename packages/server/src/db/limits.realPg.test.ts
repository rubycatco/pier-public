import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DbPool, DbTx } from "./client.ts";
import { sqlStateOf } from "./sqlState.ts";
import { createRealPgDatabase, type RealPgDatabase } from "./testing.ts";

let postgres: RealPgDatabase;
/** A pool without limits, to look on from. */
let observer: DbPool;
beforeAll(async () => {
  postgres = await createRealPgDatabase();
  observer = postgres.connect({ maxConnections: 2 }).db;
  await observer.execute(sql`CREATE TABLE "written" ("what" text)`);
  // What the pool says of each connection it loses.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(async () => {
  vi.restoreAllMocks();
  // What was given up on outside a transaction still runs, and dropping the database would wait for it.
  await observer.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'`);
  await postgres.drop();
});

/** Long enough for a statement that does nothing on a busy machine, and short enough to wait for. */
const LIMIT_MS = 1_500;
const limited = (maxConnections: number, limitMs = LIMIT_MS) => postgres.connect({ maxConnections, limitMs }).db;
/** For longer than any test waits, unless something stops it. */
const HANGS = sql`SELECT pg_sleep(600)`;

const rowsOf = async <T>(db: DbPool | DbTx, query: ReturnType<typeof sql>): Promise<T[]> => ((await db.execute(query)) as unknown as { rows: T[] }).rows;
const pidOf = async (db: DbPool | DbTx): Promise<number> => (await rowsOf<{ pid: number }>(db, sql`SELECT pg_backend_pid() AS pid`))[0]?.pid ?? 0;
const settingsOf = async (db: DbPool | DbTx) =>
  (await rowsOf<Record<string, string>>(db, sql`SELECT current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle,
    current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`))[0];
const failureOf = async (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error);
/** For a transaction that only holds its connection: a busy machine may keep it waiting for longer than the limit. */
const mayIdle = (tx: DbTx) => tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = 0`);
/** What the driver said: Drizzle wraps it. */
const reasonOf = (error: unknown): string => (error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error));

/** Every connection of the pool taken at once, each answering its own question. */
async function borrowAll(db: DbPool, count: number): Promise<number> {
  let taken = 0;
  let allTaken!: () => void;
  const all = new Promise<void>((resolve) => { allTaken = resolve; });
  const pids = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      db.transaction(async (tx) => {
        await mayIdle(tx);
        taken += 1;
        if (taken === count) allTaken();
        await all;
        expect(await rowsOf(tx, sql`SELECT ${index}::int AS "mine"`)).toEqual([{ mine: index }]);
        return pidOf(tx);
      }),
    ),
  );
  return new Set(pids).size;
}

// Side by side, each on a pool of its own: nearly all their time is spent waiting for a limit.
describe.concurrent("a transaction on a pool with a limit", () => {
  it("has Postgres keep the time, for itself alone, whatever kind it is", async () => {
    const db = limited(1, 60_000);
    const limits = { statement: "1min", idle: "1min" };
    expect(await db.transaction(settingsOf)).toEqual({ ...limits, isolation: "read committed", read_only: "off" });
    expect(await db.transaction(settingsOf, { isolationLevel: "repeatable read", accessMode: "read only" })).toEqual({ ...limits, isolation: "repeatable read", read_only: "on" });
    // The same connection, outside it.
    expect(await settingsOf(db)).toMatchObject({ statement: "0", idle: "0" });
    // One that takes less for itself, as a search does, keeps what it took.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 700`);
      expect(await settingsOf(tx)).toMatchObject({ statement: "700ms" });
    });
  });

  it("is rolled back when a statement takes too long, and the connection serves the next", async () => {
    const db = limited(1);
    const pid = await pidOf(db);
    const failure = await failureOf(
      db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO "written" VALUES ('rolled back')`);
        await tx.execute(HANGS);
      }),
    );
    expect(sqlStateOf(failure)).toBe("57014");
    expect(await rowsOf(db, sql`SELECT * FROM "written" WHERE "what" = 'rolled back'`)).toEqual([]);
    expect(await pidOf(db)).toBe(pid);
  });

  it("does not wait for a lock for longer either", async () => {
    const holder = postgres.connect({ maxConnections: 1 }).db;
    const db = limited(1);
    await holder.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(42)`);
      expect(sqlStateOf(await failureOf(db.transaction((other) => other.execute(sql`SELECT pg_advisory_xact_lock(42)`))))).toBe("57014");
    });
    expect(await rowsOf(db, sql`SELECT 1 AS "one"`)).toEqual([{ one: 1 }]);
  });

  it("is ended when its work hangs between two statements, and the pool opens another connection", async () => {
    const db = limited(1);
    const pid = await pidOf(db);
    const lost = failureOf(
      db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO "written" VALUES ('left open')`);
        await vi.waitFor(async () => expect(await rowsOf(observer, sql`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`)).toEqual([]), { timeout: 15_000 });
        await tx.execute(sql`SELECT 1`);
      }),
    );
    expect(await lost).toBeInstanceOf(Error);
    expect(await pidOf(db)).not.toBe(pid);
    expect(await rowsOf(db, sql`SELECT * FROM "written" WHERE "what" = 'left open'`)).toEqual([]);
  });
});

describe.concurrent("a statement outside a transaction on a pool with a limit", () => {
  it("fails when it takes too long, its connection is closed, and the pool can be used in full", async () => {
    const db = limited(2);
    const before = [await pidOf(db)];
    const failures = await Promise.all([failureOf(db.execute(HANGS)), failureOf(db.execute(HANGS))]);
    expect(failures.map(reasonOf)).toEqual(["Query read timeout", "Query read timeout"]);
    expect(await borrowAll(db, 2)).toBe(2);
    expect(before).not.toContain(await pidOf(db));
  });

  it("that answers late answers nobody else", async () => {
    const db = limited(1, 2 * LIMIT_MS);
    const late = failureOf(db.execute(sql`SELECT pg_sleep(${(2 * LIMIT_MS + 300) / 1000}), 'late' AS "whose"`));
    // Asked for halfway through: it waits for the one connection, and is served by the one opened next.
    await new Promise((resolve) => { setTimeout(resolve, LIMIT_MS); });
    const next = rowsOf(db, sql`SELECT 'mine' AS "whose"`);
    expect(reasonOf(await late)).toBe("Query read timeout");
    expect(await next).toEqual([{ whose: "mine" }]);
    for (let count = 0; count < 10; count += 1) {
      expect(await rowsOf(db, sql`SELECT ${count}::int AS "mine", pg_sleep(0.05)`)).toMatchObject([{ mine: count }]);
    }
  });

  it("is not sent again, though what it wrote may stay: it failed for whoever asked, and is there once", async () => {
    const db = limited(1);
    const failure = await failureOf(db.execute(sql`INSERT INTO "written" SELECT 'late' FROM (SELECT pg_sleep(${(LIMIT_MS + 500) / 1000})) AS "slept"`));
    expect(reasonOf(failure)).toBe("Query read timeout");
    const written = () => rowsOf(db, sql`SELECT * FROM "written" WHERE "what" = 'late'`);
    await vi.waitFor(async () => {
      const running = await rowsOf(db, sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE 'INSERT INTO "written" SELECT%'`);
      expect(running).toEqual([]);
    }, { timeout: 60_000 });
    expect((await written()).length).toBeLessThanOrEqual(1);
  });
});

it.concurrent("gives up waiting for a connection, and serves the next who asks once one is free", async () => {
  const db = limited(1);
  let free!: () => void;
  const until = new Promise<void>((resolve) => { free = resolve; });
  let taken!: () => void;
  const isTaken = new Promise<void>((resolve) => { taken = resolve; });
  const holding = db.transaction(async (tx) => {
    await mayIdle(tx);
    taken();
    await until;
  });
  await isTaken;
  expect(reasonOf(await failureOf(db.execute(sql`SELECT 1`)))).toBe("timeout exceeded when trying to connect");
  free();
  await holding;
  expect(await rowsOf(db, sql`SELECT 1 AS "one"`)).toEqual([{ one: 1 }]);
});

it.concurrent("has no limit where none is asked for, as for migrations and the commands that go through every row", async () => {
  const { db } = postgres.connect({ maxConnections: 1 });
  expect(await db.transaction(settingsOf)).toMatchObject({ statement: "0", idle: "0" });
});
