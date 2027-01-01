/**
 * Migration 0076 (T-2599) beside a server still at work: whichever of its tables a transaction holds first, the migration
 * waits without a deadlock, that transaction gets the rest of what it needs, and only then is anything dropped.
 */

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database } from "./client.ts";
import { applyMigration, createRealPgDatabase, seedWorkspace, startRun, type RealPgDatabase } from "./testing.ts";

let server: RealPgDatabase;
let database: Database;
let runId: string;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  ({ id: runId } = await database.db.transaction(async (tx) => startRun(tx, await seedWorkspace(tx))));
});
afterAll(async () => {
  await server.drop();
});

const rows = async (query: SQL): Promise<Record<string, unknown>[]> => ((await database.db.execute(query)) as { rows: Record<string, unknown>[] }).rows;
const left = async (): Promise<unknown> =>
  (
    await rows(sql`SELECT to_regclass('saved_messages') IS NOT NULL AS "saved", to_regclass('idx_run_turn_usage_ended_at') IS NOT NULL AS "index",
      EXISTS (SELECT 1 FROM "information_schema"."columns" WHERE "table_name" = 'run_turn_usage' AND "column_name" = 'started_at') AS "started",
      (SELECT count(*)::int FROM "information_schema"."columns" WHERE "table_name" = 'panel_runs' AND "column_name" IN ('position', 'flip_condition')) AS "panel"`)
  )[0];

// What 0076 drops, as the migrations that made it left it.
beforeEach(async () => {
  await database.db.transaction(async (tx) => {
    await applyMigration(tx, "0042_saved_messages");
    await applyMigration(tx, "0071_turn_started_at");
    await tx.execute(sql`ALTER TABLE "panel_runs" ADD COLUMN "position" text, ADD COLUMN "flip_condition" text`);
  });
});

const readUsage = sql`SELECT "ended_at" FROM "run_turn_usage"`;
const readPeople = sql`SELECT 1 FROM "messages" RIGHT JOIN "actors" ON "sender_id" = "actors"."id"`;
const writeUsage = () => sql`INSERT INTO "run_turn_usage" ("run_id", "turn_seq", "ended_at", "input_tokens", "output_tokens") VALUES (${runId}, 1, now(), 1, 1)`;
const writePeople = sql`WITH "said" AS (UPDATE "messages" SET "content" = "content") UPDATE "actors" SET "display_name" = "display_name"`;

describe("migration 0076, what retired features kept dropped", () => {
  it.each([
    { what: "a usage page being read", first: () => readPeople, second: readUsage },
    { what: "a turn that ends", first: writeUsage, second: writePeople },
  ])("lets $what finish first", async ({ first, second }) => {
    const name = randomUUID();
    let migrating: Promise<void> | undefined;
    await database.db.transaction(async (tx) => {
      await tx.execute(first());
      migrating = database.db.transaction(async (other) => {
        await other.execute(sql`SELECT set_config('application_name', ${name}, true)`);
        await applyMigration(other, "0076_drop_what_retired_features_kept");
      });
      // Handled here too, so that a failure before it is awaited below is not an unhandled one.
      migrating.catch(() => undefined);
      await expect
        .poll(() => rows(sql`SELECT "wait_event" FROM "pg_stat_activity" WHERE "application_name" = ${name}`))
        .toEqual([{ wait_event: "PgSleep" }]);
      await tx.execute(second);
      expect(await left()).toEqual({ saved: true, index: true, started: true, panel: 2 });
    });
    await migrating;
    expect(await left()).toEqual({ saved: false, index: false, started: false, panel: 0 });
  });
});
