import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { getRequestListener } from "@hono/node-server";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Database, DbPool } from "../db/client.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { TryAgainError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { searchTurns } from "./searchTurn.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 2 });
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

/** How many of this database's connections are running a query like `text`. */
const running = async (text: string): Promise<number> => {
  const found = await observer.query(
    "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND query LIKE $1",
    [`%${text}%`],
  );
  return found.rows.length;
};
const sleep = (seconds: number) => (db: DbPool) => db.execute(sql`SELECT pg_sleep(${seconds}::float8)`);
/** The connection `db` runs on, and two of its settings. */
const settings = async (db: DbPool) => {
  const found = await db.execute(
    sql`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout, current_setting('transaction_read_only') AS read_only`,
  );
  return (found as { readonly rows: readonly Record<string, unknown>[] }).rows;
};
const stays = () => new AbortController().signal;

describe("a search's turn", () => {
  it("runs searches one at a time on one connection, so other requests get theirs", async () => {
    const turns = searchTurns(database.db);
    let now = 0;
    let most = 0;
    const searches = Array.from({ length: 5 }, () =>
      turns(stays(), async (db) => {
        most = Math.max(most, (now += 1));
        await sleep(0.1)(db);
        now -= 1;
      }),
    );
    await vi.waitFor(() => expect(now).toBe(1));
    // The pool has two connections: with five searches asked for, the other is free.
    await database.db.execute(sql`SELECT 1`);
    expect(now).toBe(1);
    await Promise.all(searches);
    expect(most).toBe(1);
  });

  it("stops the query in the database when whoever asked has left, and lets the next search run", async () => {
    const turns = searchTurns(database.db);
    const caller = new AbortController();
    const left = turns(caller.signal, sleep(60));
    const next = turns(stays(), async () => "found");
    await vi.waitFor(async () => expect(await running("pg_sleep")).toBe(1));
    caller.abort();
    await expect(left).rejects.toBeInstanceOf(TryAgainError);
    expect(await next).toBe("found");
    await vi.waitFor(async () => expect(await running("pg_sleep")).toBe(0), { timeout: 5_000 });
  });

  it("refuses a search whose time is up, running or still waiting, and stops the one that runs", async () => {
    const turns = searchTurns(database.db, 300);
    const waited = vi.fn(async () => "found");
    const [ran, waiting] = await Promise.allSettled([turns(stays(), sleep(60)), turns(stays(), waited)]);
    expect(ran).toMatchObject({ status: "rejected", reason: { status: 409, message: expect.stringContaining("stopped after 0.3 seconds") } });
    // Whether the second got its turn in the instant both ran out of time or not, it found nothing late.
    expect(waiting.status === "rejected" || waited.mock.calls.length === 1).toBe(true);
    await vi.waitFor(async () => expect(await running("pg_sleep")).toBe(0), { timeout: 5_000 });
  });

  it("passes on why a search failed by itself, and leaves the connection as it found it", async () => {
    const single = server.connect({ maxConnections: 1 });
    const turns = searchTurns(single.db);
    const before = await settings(single.db);
    await expect(turns(stays(), () => Promise.reject(new Error("no such conversation")))).rejects.toThrow("no such conversation");
    expect(await turns(stays(), settings)).toEqual([{ ...before[0], timeout: "10s", read_only: "on" }]);
    expect(await settings(single.db)).toEqual(before);
  });

  it("ends with the HTTP request that asked for it", async () => {
    const { agent } = await database.db.transaction(seedWorkspace);
    const http = createServer(getRequestListener(createApp({ db: database.db, isDraining: () => false }).fetch));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    // Holds the search up as a slow scan would. Not the observer: within a transaction it sees one state of the activity.
    const holder = new pg.Client({ connectionString: server.url });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE");
    try {
      const caller = new AbortController();
      const asked = fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/search?q=deploy`, {
        headers: { authorization: `Bearer ${agent.token}` },
        signal: caller.signal,
      });
      await vi.waitFor(async () => expect(await running("searched")).toBe(1), { timeout: 5_000 });
      caller.abort();
      await expect(asked).rejects.toThrow();
      await vi.waitFor(async () => expect(await running("searched")).toBe(0), { timeout: 5_000 });
    } finally {
      await holder.end();
      await new Promise((resolve) => http.close(resolve));
    }
  });
});
