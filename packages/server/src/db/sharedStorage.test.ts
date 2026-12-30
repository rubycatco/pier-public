/** A database or a server with something left of shared storage is refused, and says what to do (T-1511). */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { refuseSharedSettings, refuseSharedStorage, SharedStorageError } from "./sharedStorage.ts";
import type { Database } from "./client.ts";
import { createPgliteDatabase } from "./testing.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase({ fromEmpty: true });
});
afterAll(async () => {
  await database.close();
});

/** The two tables as migration 0049 made them, less the foreign key, whether or not the schema still has them. */
beforeEach(async () => {
  await database.db.execute(sql`DROP TABLE IF EXISTS "memory_bundles", "shared_storage"`);
  await database.db.execute(sql`CREATE TABLE "shared_storage" ("singleton" boolean PRIMARY KEY DEFAULT true NOT NULL, "key_digest" text NOT NULL)`);
  await database.db.execute(sql`CREATE TABLE "memory_bundles" ("agent_id" uuid PRIMARY KEY NOT NULL, "bundle" bytea NOT NULL)`);
});
const mark = () => database.db.execute(sql`INSERT INTO "shared_storage" ("key_digest") VALUES ('digest')`);
const bundle = () => database.db.execute(sql`INSERT INTO "memory_bundles" VALUES (gen_random_uuid(), '\\x00')`);

describe("a database", () => {
  it("passes with both tables empty, and without them", async () => {
    await refuseSharedStorage(database.db);
    await database.db.execute(sql`DROP TABLE "memory_bundles", "shared_storage"`);
    await refuseSharedStorage(database.db);
  });

  it("in shared storage is refused, and told to export with the version before", async () => {
    await mark();
    await bundle();
    await expect(refuseSharedStorage(database.db)).rejects.toThrow(/"Return to local storage" in that version's docs\/fly\.md/);
  });

  it("in shared storage is refused also before the first push", async () => {
    await mark();
    await expect(refuseSharedStorage(database.db)).rejects.toThrow(SharedStorageError);
  });

  it("with memory but no marker is refused, and not told to export: the old tool needs the marker", async () => {
    await bundle();
    const refused = refuseSharedStorage(database.db);
    await expect(refused).rejects.toThrow(SharedStorageError);
    await expect(refused).rejects.toThrow(/look for a backup that has both/);
    await expect(refused).rejects.not.toThrow(/Return to local storage/);
  });
});

describe("a server's settings", () => {
  it("pass without either variable, or with them empty", () => {
    refuseSharedSettings({});
    refuseSharedSettings({ PIER_SHARED_KEY: "", PIER_INTERNAL_URL: " " });
  });

  it("are refused with the key still set, which is not printed", () => {
    const value = "not-a-real-one";
    const refused = (): void => refuseSharedSettings({ PIER_SHARED_KEY: value });
    expect(refused).toThrow(/Check that PIER_DATA_DIR is the directory you exported to/);
    expect(refused).not.toThrow(value);
  });

  it("are refused with the address of one of several servers still set", () => {
    expect(() => refuseSharedSettings({ PIER_INTERNAL_URL: "http://[::1]:3000" })).toThrow(/Keep one server/);
  });
});
