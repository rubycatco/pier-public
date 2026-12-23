import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { warnOnceWhenLost } from "./lostConnections.ts";
import { refuseSharedStorage } from "./sharedStorage.ts";

/** SQL migrations written by `pnpm db:generate`. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** The database was last migrated by a newer version. The message says what to do, for whoever runs the server. */
export class NewerDatabaseError extends Error {
  override readonly name = "NewerDatabaseError";

  constructor() {
    super(
      "This database was last migrated by a newer version of Pier than this one. Nothing was changed. Start the newer version " +
        "again, or restore the backup taken before that update, the database and /data together: docs/self-hosting.md, " +
        "\"Go back to an earlier version\".",
    );
  }
}

/**
 * Throws `NewerDatabaseError` when the newest migration applied is newer than the newest here (T-1734). Drizzle finds
 * nothing pending then and calls it done, and the server would start on tables it may not know. Compared by time, as
 * Drizzle does to find what is pending.
 *
 * Only migrating asks this. `serve` must not: a Fly deploy migrates while the old server still runs, and that server has
 * to come up again if it restarts before the new one replaces it.
 */
async function refuseNewerDatabase(db: NodePgDatabase): Promise<void> {
  const table = await db.execute<{ there: boolean }>(sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS "there"`);
  if (table.rows[0]?.there !== true) return;
  const applied = await db.execute<{ newest: string | null }>(sql`SELECT max("created_at") AS "newest" FROM "drizzle"."__drizzle_migrations"`);
  const known = Math.max(...readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map((migration) => migration.folderMillis));
  if (Number(applied.rows[0]?.newest ?? 0) > known) throw new NewerDatabaseError();
}

/**
 * Applies every pending migration, in one transaction, over a connection of its own. Refuses, changing nothing, a
 * database a newer version migrated, and one that keeps memory in shared storage.
 */
export async function migrateDatabase(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  // A connection lost mid-migration fails the migration, not the process with an unhandled error.
  warnOnceWhenLost(client, "The migration's database connection");
  await client.connect();
  try {
    const db = drizzle({ client });
    await refuseNewerDatabase(db);
    await refuseSharedStorage(db);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end();
  }
}
