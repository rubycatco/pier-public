import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { warnOnceWhenLost } from "./lostConnections.ts";
import { refuseSharedStorage } from "./sharedStorage.ts";

/** SQL migrations written by `pnpm db:generate`. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Applies every pending migration, in one transaction, over a connection of its own. Refuses, changing nothing, while memory is in shared storage. */
export async function migrateDatabase(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  // A connection lost mid-migration fails the migration, not the process with an unhandled error.
  warnOnceWhenLost(client, "The migration's database connection");
  await client.connect();
  try {
    const db = drizzle({ client });
    await refuseSharedStorage(db);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end();
  }
}
