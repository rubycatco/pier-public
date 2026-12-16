import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { createRealPgDatabase, untilABackendWaitsForLock, type RealPgDatabase } from "../db/testing.ts";
import { leaseStore, type LeaseStore } from "./lease.ts";
import { isWrite, LeadershipLostError, leadershipLostIn } from "./writeFence.ts";

let server: RealPgDatabase;
let store: LeaseStore;
let observer: pg.Client;
beforeAll(async () => {
  server = await createRealPgDatabase();
  store = leaseStore(server.url, { ttlMs: 20_000 });
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  await observer.query("CREATE TABLE fence_probe (name text PRIMARY KEY)");
});
afterAll(async () => {
  await observer.end();
  await store.close();
  await server.drop();
});
beforeEach(async () => {
  await observer.query("UPDATE server_leader SET term = 0, url = '', expires_at = '-infinity'");
});

/** Ends the lease now, as if it had run out. */
const expire = () => observer.query("UPDATE server_leader SET expires_at = clock_timestamp() - interval '1 second'");

describe("the lease", () => {
  it("is taken by one process at a time, and each election is a new term", async () => {
    const a = await store.elect("http://a");
    expect(a).toBe(1);
    expect(await store.elect("http://b")).toBeUndefined();
    expect(await store.read()).toEqual({ term: 1, url: "http://a", live: true });

    await expire();
    expect(await store.elect("http://b")).toBe(2);
    // The same address does not take it back: only a lease that ran out is taken.
    expect(await store.elect("http://a")).toBeUndefined();
  });

  it("is renewed only by its own term, and never once it has run out", async () => {
    const term = (await store.elect("http://a"))!;
    expect(await store.renew(term, "http://a")).toBe(true);
    expect(await store.renew(term + 1, "http://a")).toBe(false);
    expect(await store.renew(term, "http://b")).toBe(false);

    await expire();
    expect(await store.renew(term, "http://a")).toBe(false);
    expect(await store.confirm(term)).toBe(false);
  });

  it("is not brought back after it was given up, and is free for the next election at once", async () => {
    const term = (await store.elect("http://a"))!;
    await store.release(term);
    expect(await store.confirm(term)).toBe(false);
    expect(await store.renew(term, "http://a")).toBe(false);
    expect(await store.elect("http://b")).toBe(term + 1);
    // An old term's release changes nothing.
    await store.release(term);
    expect(await store.confirm(term + 1)).toBe(true);
  });

  it("A to B and back to A: the first A's term finds nothing", async () => {
    const first = (await store.elect("http://a"))!;
    await expire();
    await store.elect("http://b");
    await expire();
    const again = (await store.elect("http://a"))!;
    expect(again).toBe(first + 2);
    expect(await store.renew(first, "http://a")).toBe(false);
    expect(await store.confirm(first)).toBe(false);
    expect(await store.confirm(again)).toBe(true);
  });
});

const named = async (name: string) => (await observer.query("SELECT 1 FROM fence_probe WHERE name = $1", [name])).rowCount;

/** What the fence does just before COMMIT, on a client of its own so that the test can stop between the two. */
const fenceBy = async (client: pg.Client, name: string, held: number) => {
  await client.query("BEGIN");
  await client.query("INSERT INTO fence_probe (name) VALUES ($1)", [name]);
  await client.query("SET LOCAL idle_in_transaction_session_timeout = '300ms'");
  const { rowCount } = await client.query("SELECT 1 FROM server_leader WHERE term = $1 AND expires_at > clock_timestamp() FOR KEY SHARE", [held]);
  expect(rowCount).toBe(1);
};

describe("the write fence", () => {
  let term: number | undefined;
  let refusals = 0;
  let fenced: Database;
  beforeAll(() => {
    fenced = server.connect({ maxConnections: 4, fence: { term: () => term, refused: () => (refusals += 1), lockTimeoutMs: 2_000, idleTimeoutMs: 300 } });
  });
  beforeEach(async () => {
    term = await store.elect("http://a");
    refusals = 0;
    await observer.query("DELETE FROM fence_probe");
  });
  afterEach(() => {
    term = undefined;
  });


  it("lets the primary write, in a transaction and on its own", async () => {
    await fenced.db.transaction(async (tx) => {
      await tx.execute(sql`insert into fence_probe (name) values (${"fence-tx"})`);
    });
    await fenced.db.execute(sql`insert into fence_probe (name) values (${"fence-alone"})`);
    expect(await named("fence-tx")).toBe(1);
    expect(await named("fence-alone")).toBe(1);
    // Reads are not fenced.
    term = undefined;
    const read = await fenced.db.execute<{ name: string }>(sql`select name from fence_probe where name = ${"fence-tx"}`);
    expect((read as { rows: unknown[] }).rows).toHaveLength(1);
    await fenced.db.transaction((tx) => tx.execute(sql`select * from fence_probe for update`));
  });

  it("refuses a write once another process was elected, and nothing of it is committed", async () => {
    await expire();
    await store.elect("http://b");

    const inTransaction = fenced.db.transaction(async (tx) => {
      await tx.execute(sql`insert into fence_probe (name) values (${"fence-late"})`);
    });
    await expect(inTransaction).rejects.toSatisfy((error) => leadershipLostIn(error) instanceof LeadershipLostError);
    const alone = fenced.db.execute(sql`insert into fence_probe (name) values (${"fence-late-alone"})`);
    await expect(alone).rejects.toSatisfy((error) => leadershipLostIn(error) instanceof LeadershipLostError);
    expect(await named("fence-late")).toBe(0);
    expect(await named("fence-late-alone")).toBe(0);
    expect(refusals).toBe(2);
    // The connections are fine afterwards.
    term = (await store.read()).term;
    await fenced.db.execute(sql`insert into fence_probe (name) values (${"fence-after"})`);
    expect(await named("fence-after")).toBe(1);
  });

  it("refuses a write after its own lease was given up", async () => {
    await store.release(term!);
    await expect(fenced.db.execute(sql`insert into fence_probe (name) values (${"fence-released"})`)).rejects.toThrow();
    expect(await named("fence-released")).toBe(0);
  });

  it("makes an election wait for a write fenced before it, which the new primary then sees (T-849:14)", async () => {
    const a = new pg.Client({ connectionString: server.url });
    await a.connect();
    try {
      await fenceBy(a, "fence-paused", term!);
      await expire();
      const election = store.elect("http://b");
      await untilABackendWaitsForLock(observer, "transactionid");
      await a.query("COMMIT");
      expect(await election).toBe(term! + 1);
      expect(await named("fence-paused")).toBe(1);
    } finally {
      await a.end();
    }
  });

  it("lets the election through when the old primary stops between its check and its commit (T-849:22)", async () => {
    const a = new pg.Client({ connectionString: server.url });
    a.on("error", () => {});
    await a.connect();
    try {
      await fenceBy(a, "fence-stalled", term!);
      await expire();
      // A never commits: Postgres ends its session once it has been idle in its transaction for 300 ms.
      expect(await store.elect("http://b")).toBe(term! + 1);
      await expect(a.query("COMMIT")).rejects.toThrow();
      expect(await named("fence-stalled")).toBe(0);
    } finally {
      await a.end().catch(() => {});
    }
  });

  it("keeps renewals free of the fence's lock: a renewal does not wait for a write in flight", async () => {
    const a = new pg.Client({ connectionString: server.url });
    await a.connect();
    try {
      await fenceBy(a, "fence-renewed", term!);
      expect(await store.renew(term!, "http://a")).toBe(true);
      await a.query("COMMIT");
    } finally {
      await a.end();
    }
  });
});

describe("isWrite", () => {
  it("knows writes from reads, locks and settings", () => {
    expect(isWrite('insert into "runs" ("id") values ($1)')).toBe(true);
    expect(isWrite('update "runs" set "status" = $1')).toBe(true);
    expect(isWrite('delete from "runs" where "id" = $1')).toBe(true);
    expect(isWrite('with "x" as (select 1) update "runs" set "status" = $1')).toBe(true);
    expect(isWrite("  UPDATE runs SET status = 'idle'")).toBe(true);
    expect(isWrite('select "id" from "runs" for update')).toBe(false);
    expect(isWrite("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")).toBe(false);
    expect(isWrite("SET LOCAL synchronous_commit = off")).toBe(false);
    expect(isWrite('select "updated_at" from "tasks"')).toBe(false);
  });
});

