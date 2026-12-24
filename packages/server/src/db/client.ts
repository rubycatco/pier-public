import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { limitClientQueries } from "./limits.ts";
import { surviveLostConnections } from "./lostConnections.ts";
import { TimedPool, timeClientQueries } from "./timedPool.ts";

import * as schema from "./schema.ts";

export type Schema = typeof schema;

/**
 * A handle that draws connections from the pool. Use it to read and to open
 * transactions; it is not accepted where a `DbTx` is required.
 */
export type DbPool = PgDatabase<PgQueryResultHKT, Schema>;

/**
 * An open transaction. Every function that writes, or that reads under a lock,
 * takes one as its first argument and uses nothing else to reach the database.
 * Code running inside a transaction therefore cannot ask the pool for a second
 * connection, which is how a pool deadlocks against itself.
 */
export type DbTx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export interface Database {
  readonly db: DbPool;
  close(): Promise<void>;
}

/** `limitMs`: how long anything asked of the database may take (limits.ts); without one, as long as it takes. */
export function connectDatabase(databaseUrl: string, options: { readonly maxConnections?: number; readonly limitMs?: number } = {}): Database {
  const { maxConnections, limitMs } = options;
  const pool = new TimedPool({ connectionString: databaseUrl, max: maxConnections, connectionTimeoutMillis: limitMs });
  if (limitMs !== undefined) pool.on("connect", (client) => limitClientQueries(client, limitMs));
  pool.on("connect", timeClientQueries);
  surviveLostConnections(pool, "A database connection");
  return {
    db: drizzle({ client: pool, schema }),
    close: () => pool.end(),
  };
}
