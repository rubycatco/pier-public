import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { fenceClientWrites, type FenceOptions } from "../ha/writeFence.ts";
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

export interface ConnectOptions {
  readonly maxConnections?: number;
  /** Fence every write on the primary's term: only for a server that runs with others (ha/writeFence.ts). */
  readonly fence?: FenceOptions;
}

export function connectDatabase(databaseUrl: string, options: ConnectOptions = {}): Database {
  const pool = new TimedPool({ connectionString: databaseUrl, max: options.maxConnections });
  const { fence } = options;
  pool.on("connect", (client) => {
    timeClientQueries(client);
    if (fence !== undefined) fenceClientWrites(client, fence);
  });
  // pg-pool has already removed the idle client. An unhandled error would exit the process.
  pool.on("error", () => console.warn("An idle database connection was lost."));
  return {
    db: drizzle({ client: pool, schema }),
    close: () => pool.end(),
  };
}
