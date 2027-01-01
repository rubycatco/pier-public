/**
 * The migration that gives a Task its own model (T-2545) changes `runs` and `tasks`, beside a server that still runs. What a
 * request holds of the one while it goes on to the other must not stand in its way, nor it in the request's.
 */

import { readdirSync } from "node:fs";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { Database } from "./client.ts";
import { applyMigration, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "./testing.ts";

const TAG = readdirSync(new URL("../../drizzle/", import.meta.url)).find((name) => name.endsWith("_task_model.sql"))!.replace(/\.sql$/, "");

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase({ fromEmpty: true });
  database = server.connect({ maxConnections: 4 });
  workspace = await database.db.transaction(seedWorkspace);
});

afterAll(async () => {
  await server.drop();
});

const rowsOf = async (query: ReturnType<typeof sql>) => ((await database.db.execute(query)) as { rows: Record<string, unknown>[] }).rows;
/** Whether another session here waits for a lock, or before it asks for one again. */
const waits = async () => (await rowsOf(sql`SELECT 1 FROM "pg_stat_activity" WHERE "datname" = current_database() AND ("wait_event_type" = 'Lock' OR "wait_event" = 'PgSleep')`)).length > 0;

it.each([
  { first: "tasks", second: "runs" },
  { first: "runs", second: "tasks" },
])("waits for a request that holds $first and goes on to $second, and both are done", async ({ first, second }) => {
  await database.db.execute(sql`ALTER TABLE "tasks" DROP COLUMN IF EXISTS "runtime", DROP COLUMN IF EXISTS "model", DROP COLUMN IF EXISTS "effort"`);
  await database.db.execute(sql`ALTER TABLE "runs" DROP COLUMN IF EXISTS "asked_model", DROP COLUMN IF EXISTS "asked_effort", DROP COLUMN IF EXISTS "asked_by_task", DROP COLUMN IF EXISTS "asked_name"`);
  const [room] = await rowsOf(sql`INSERT INTO "conversations" ("kind") VALUES ('task') RETURNING "id"`);
  const [task] = await rowsOf(sql`INSERT INTO "tasks" ("title", "workroom_conversation_id", "created_by") VALUES ('Before', ${room!.id}::uuid, ${workspace.ownerId}::uuid) RETURNING "id"`);

  const holds = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  const request = database.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM ${sql.identifier(first)} FOR NO KEY UPDATE`);
    holds.resolve();
    await goOn.promise;
    await tx.execute(sql`SELECT 1 FROM ${sql.identifier(second)} FOR NO KEY UPDATE`);
  });
  await holds.promise;
  const migrated = database.db.transaction((tx) => applyMigration(tx, TAG));
  await expect.poll(waits).toBe(true);
  goOn.resolve();
  expect(await Promise.allSettled([request, migrated])).toEqual([expect.objectContaining({ status: "fulfilled" }), expect.objectContaining({ status: "fulfilled" })]);
  expect(await rowsOf(sql`SELECT "title", "runtime", "model", "effort" FROM "tasks" WHERE "id" = ${task!.id}::uuid`)).toEqual([{ title: "Before", runtime: null, model: null, effort: null }]);
  expect(await rowsOf(sql`SELECT "column_name" FROM "information_schema"."columns" WHERE "table_name" = 'runs' AND "column_name" LIKE 'asked_%' ORDER BY 1`)).toHaveLength(4);
});
