import { readFileSync } from "node:fs";

import { generateDrizzleJson, generateMigration, type DrizzleSnapshotJSON } from "drizzle-kit/api";
import { expect, it } from "vitest";

import * as schema from "./schema.ts";

/**
 * What the database still has and `schema.ts` no longer does, as the SQL that would drop it: a column goes in a
 * migration of its own, once the code without it is live. Remove an entry with the migration that drops it.
 */
const DROPPED_LATER: readonly string[] = [];

const drizzle = new URL("../../drizzle/meta/", import.meta.url);
const read = (name: string): unknown => JSON.parse(readFileSync(new URL(name, drizzle), "utf8"));

// The deployed database is made by the migrations and the queries by schema.ts: a change to one alone fails in production (T-1604).
it("has a migration for every change of schema.ts", async () => {
  const last = (read("_journal.json") as { entries: { tag: string }[] }).entries.at(-1)?.tag ?? "";
  const snapshot = read(`${last.slice(0, 4)}_snapshot.json`) as DrizzleSnapshotJSON;
  // A renamed table or column makes drizzle-kit ask, which it cannot do here: that is a change without a migration too.
  const missing = await generateMigration(snapshot, generateDrizzleJson(schema)).catch((error: unknown) => [String(error)]);
  expect(missing, "schema.ts and the migrations differ: run `pnpm --filter @pier/server db:generate`.").toEqual(DROPPED_LATER);
});
