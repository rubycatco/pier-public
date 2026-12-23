/**
 * Refuses to go on where the agents' memory is, or was, in shared storage: Pier had it for a while from v0.20, with
 * several servers on one database (`PIER_SHARED_KEY`, `PIER_INTERNAL_URL`; T-848, T-849), and no longer does (T-1511).
 * The disk of such a server holds no memory or an old copy, so going on would show the agents an empty or an old past.
 *
 * The database is asked before migrating, so that a deploy stops while the old server still runs, and before serving,
 * for whoever starts a server without migrating: migration 0067, which drops the tables, refuses too but is then not run.
 * The settings are looked at before serving.
 */

import { sql, type SQL } from "drizzle-orm";

/** Something of shared storage is left. The message says what to do, for whoever runs the server. */
export class SharedStorageError extends Error {
  override readonly name = "SharedStorageError";
}

const EXPORT_FIRST =
  "This database keeps the agents' memory in shared storage (PIER_SHARED_KEY), which this version of Pier no longer has. " +
  "Nothing was changed. Go back to the version you ran before and follow \"Return to local storage\" in that version's " +
  "docs/fly.md: it moves the memory and the sign-in key to the server's disk. Attachments kept on a disk are copied and " +
  "checked separately. Then update again.";

const BUNDLES_ALONE =
  "This database holds agents' memory in the table memory_bundles, but not the row of shared_storage that belongs with it, " +
  "so no version of Pier can export it as it is. Nothing was changed. Keep this database, and look for a backup that has " +
  "both before you go on.";

interface Queryable {
  execute(query: SQL): PromiseLike<unknown>;
}

async function firstRow(db: Queryable, query: SQL): Promise<Record<string, unknown> | undefined> {
  return ((await db.execute(query)) as { readonly rows: readonly Record<string, unknown>[] }).rows[0];
}

/** Whether the table is there and has a row. */
async function hasRows(db: Queryable, table: string): Promise<boolean> {
  const found = await firstRow(db, sql`SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS "there"`);
  if (found?.there !== true) return false;
  const row = await firstRow(db, sql`SELECT EXISTS (SELECT 1 FROM "public".${sql.identifier(table)}) AS "used"`);
  return row?.used === true;
}

/** Throws `SharedStorageError` when the database holds anything of shared storage. One without its tables passes. */
export async function refuseSharedStorage(db: Queryable): Promise<void> {
  if (await hasRows(db, "shared_storage")) throw new SharedStorageError(EXPORT_FIRST);
  if (await hasRows(db, "memory_bundles")) throw new SharedStorageError(BUNDLES_ALONE);
}

/** Throws `SharedStorageError` when a setting of shared storage, or of several servers, is still there. Never prints the key. */
export function refuseSharedSettings(env: NodeJS.ProcessEnv): void {
  const isSet = (name: string): boolean => (env[name]?.trim() ?? "") !== "";
  if (isSet("PIER_SHARED_KEY")) {
    throw new SharedStorageError(
      "PIER_SHARED_KEY is set, but Pier no longer has shared storage. Check that PIER_DATA_DIR is the directory you exported " +
        "to, with memory/ and two-factor.key in it: another one would give the agents an old memory or none. Then unset " +
        "PIER_SHARED_KEY and start the server again.",
    );
  }
  if (isSet("PIER_INTERNAL_URL")) {
    // Each of several servers would take itself for the only one and start the same Runs.
    throw new SharedStorageError(
      "PIER_INTERNAL_URL is set, but Pier no longer runs as several servers on one database. Keep one server, unset " +
        "PIER_INTERNAL_URL on it, and start it again.",
    );
  }
}
