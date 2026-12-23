/** Migration 0067 (T-1511) drops the tables of shared storage only while they are empty, also when a write is under way. */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database, DbTx } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrations.ts";
import { refuseSharedStorage } from "./sharedStorage.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "./testing.ts";

let server: RealPgDatabase;
let database: Database;
let agentId: string;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  ({ agentId } = await database.db.transaction(seedWorkspace));
});
afterAll(async () => {
  await server.drop();
});

/** Applies a migration's statements as the migrator does, in the caller's transaction. */
async function apply(tx: DbTx, tag: string): Promise<void> {
  const text = await readFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");
  for (const statement of text.split("--> statement-breakpoint")) await tx.execute(sql.raw(statement));
}
const drop = () => database.db.transaction((tx) => apply(tx, "0067_drop_shared_storage"));
const tables = async (): Promise<unknown> =>
  ((await database.db.execute(sql`SELECT "tablename" FROM "pg_tables" WHERE "tablename" IN ('memory_bundles', 'server_leader', 'shared_storage') ORDER BY 1`)) as {
    rows: { tablename: string }[];
  }).rows.map((row) => row.tablename);
const ALL = ["memory_bundles", "server_leader", "shared_storage"];

/** What Drizzle wraps, as the database said it. */
const refusal = async (dropping: Promise<void>): Promise<string> =>
  dropping.then(
    () => "dropped",
    (error: unknown) => (error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error)),
  );

// The tables as the migrations that made them left them.
beforeEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`DROP TABLE IF EXISTS "memory_bundles", "server_leader", "shared_storage"`);
    await apply(tx, "0049_shared_memory");
    await apply(tx, "0051_server_leader");
  });
});

describe("migration 0067, shared storage dropped", () => {
  it("drops the three tables of an instance that never used them, which then starts as before", async () => {
    await drop();
    expect(await tables()).toEqual([]);
    await refuseSharedStorage(database.db);
  });

  it.each([
    ["the marker alone", sql`INSERT INTO "shared_storage" ("key_digest") VALUES ('digest')`],
    ["memory alone", undefined],
  ])("refuses, and keeps everything, with %s", async (_what, insert) => {
    await database.db.execute(insert ?? sql`INSERT INTO "memory_bundles" VALUES (${agentId}, '\\x00')`);
    expect(await refusal(drop())).toMatch(/keeps the agents' memory in shared storage.*Nothing was changed/);
    expect(await tables()).toEqual(ALL);
  });

  it("waits for a push under way, and then refuses", async () => {
    const lock = randomUUID();
    let dropping: Promise<string> | undefined;
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO "memory_bundles" VALUES (${agentId}, '\\x00')`);
      dropping = refusal(database.db.transaction(async (other) => {
        await other.execute(sql`SELECT set_config('application_name', ${lock}, true)`);
        await apply(other, "0067_drop_shared_storage");
      }));
      await expect
        .poll(async () => ((await database.db.execute(sql`SELECT 1 FROM "pg_stat_activity" WHERE "application_name" = ${lock} AND "wait_event_type" = 'Lock'`)) as { rows: unknown[] }).rows.length)
        .toBe(1);
    });
    expect(await dropping).toMatch(/Nothing was changed/);
    expect(await tables()).toEqual(ALL);
  });
});
