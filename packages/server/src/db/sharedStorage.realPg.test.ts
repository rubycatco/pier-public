/** Migrating a database that still holds memory in shared storage changes nothing in it (T-1511). */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { migrateDatabase } from "./migrations.ts";
import { SharedStorageError } from "./sharedStorage.ts";
import { createRealPgDatabase, type RealPgDatabase } from "./testing.ts";

let server: RealPgDatabase;
beforeAll(async () => {
  server = await createRealPgDatabase({ fromEmpty: true });
});
afterAll(async () => {
  await server.drop();
});

it("is refused before any pending migration, and goes on once the memory was exported", async () => {
  const { db } = server.connect({ maxConnections: 1 });
  const rowsOf = async (query: ReturnType<typeof sql>): Promise<unknown[]> => ((await db.execute(query)) as { rows: unknown[] }).rows;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS "shared_storage" ("singleton" boolean PRIMARY KEY DEFAULT true NOT NULL, "key_digest" text NOT NULL)`);
  await db.execute(sql`INSERT INTO "shared_storage" ("key_digest") VALUES ('digest')`);
  // The newest migration is made pending again.
  const [newest] = (await rowsOf(sql`DELETE FROM "drizzle"."__drizzle_migrations" WHERE "id" = (SELECT max("id") FROM "drizzle"."__drizzle_migrations")
    RETURNING "id", "hash", "created_at"`)) as { id: number; hash: string; created_at: string }[];
  const applied = () => rowsOf(sql`SELECT "id", "hash" FROM "drizzle"."__drizzle_migrations" ORDER BY "id"`);
  const before = await applied();

  await expect(migrateDatabase(server.url)).rejects.toThrow(SharedStorageError);
  expect(await applied()).toEqual(before);
  expect(await rowsOf(sql`SELECT "key_digest" FROM "shared_storage"`)).toEqual([{ key_digest: "digest" }]);

  await db.execute(sql`INSERT INTO "drizzle"."__drizzle_migrations" ("id", "hash", "created_at") VALUES (${newest!.id}, ${newest!.hash}, ${newest!.created_at})`);
  await db.execute(sql`DELETE FROM "shared_storage"`);
  await migrateDatabase(server.url);
});
