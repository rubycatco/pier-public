/**
 * Keeps searches from holding up everything else (T-1718).
 *
 * A search reads every text its actor can see, on the CPU all other queries share. On 2026-12-23 five at once held all
 * ten connections of the pool for minutes, long after whoever asked had left, and every other request waited. So:
 *
 * - One search runs at a time, on one connection and one CPU. Others wait for their turn without a connection.
 * - A search has `SEARCH_LIMIT_MS`, its wait included, and is then refused with what to do. The web page does not ask
 *   again by itself after a refusal (4xx), as it does after a 5xx.
 * - One whose caller has left, or whose time is up, stops in the database too. Its connection is closed, and
 *   `client_connection_check_interval` has Postgres look for that while it runs the query. Asking Postgres to cancel
 *   the query would need rights over the login role, which a managed Postgres does not give (Fly's does not), and this
 *   way a query also stops when the whole server goes away, as it does at each deployment.
 */

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

import type { DbPool } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { TryAgainError } from "../errors.ts";

/** The longest a search may take, waiting for its turn included. */
const SEARCH_LIMIT_MS = 10_000;
/** How often Postgres looks, while it runs a search's query, whether the connection is still there. */
const CONNECTION_CHECK_MS = 500;

/** Runs one search at a time, each with `limitMs` from when it was asked for until `left` says nobody waits for it. */
type SearchTurns = <T>(left: AbortSignal, search: (db: DbPool) => Promise<T>) => Promise<T>;

export function searchTurns(db: DbPool, limitMs = SEARCH_LIMIT_MS): SearchTurns {
  /** Settles when every search asked for so far is over. */
  let ahead: Promise<unknown> = Promise.resolve();
  return async (left, search) => {
    const stop = AbortSignal.any([left, AbortSignal.timeout(limitMs)]);
    const turn = ahead;
    const over = Promise.withResolvers<void>();
    ahead = turn.then(() => over.promise);
    try {
      await unlessStopped(turn, stop);
      return await onOneConnection(db, limitMs, stop, search);
    } catch (error) {
      if (!stop.aborted) throw error;
      // Whatever a query cut short failed with, this is why. Whoever left reads no answer.
      throw new TryAgainError(
        `The search was stopped after ${limitMs / 1000} seconds: the database is busy, or other searches were ahead of it. ` +
          "Try again in a minute, one search at a time; naming a conversation to search in (`--in`) makes it quicker.",
      );
    } finally {
      over.resolve();
    }
  };
}

/** What `work` settles with, or a rejection as soon as `stop` aborts. */
async function unlessStopped<T>(work: Promise<T>, stop: AbortSignal): Promise<T> {
  stop.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const onStop = () => stopped.reject(stop.reason);
  stop.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

/** Runs `search` in a read-only transaction on a connection of its own, which is closed at once when `stop` aborts. */
async function onOneConnection<T>(db: DbPool, limitMs: number, stop: AbortSignal, search: (db: DbPool) => Promise<T>): Promise<T> {
  const limited = (own: DbPool): Promise<T> =>
    own.transaction(
      async (tx) => {
        // For this transaction only: PgBouncer hands the connection to others after it. The JIT costs more than it saves here.
        await tx.execute(sql`SELECT set_config('statement_timeout', ${String(limitMs)}, true),
          set_config('client_connection_check_interval', ${String(CONNECTION_CHECK_MS)}, true),
          set_config('max_parallel_workers_per_gather', '0', true), set_config('jit', 'off', true)`);
        return search(tx);
      },
      { accessMode: "read only" },
    );
  const pool = (db as { readonly $client?: unknown }).$client;
  // PGlite, in tests, is one connection inside this process: there is none to close.
  if (!(pool instanceof pg.Pool)) return limited(db);

  const connecting = pool.connect();
  const client = await unlessStopped(connecting, stop).catch((error: unknown) => {
    connecting.then((late) => late.release(), () => {});
    throw error;
  });
  let closed = false;
  const close = () => {
    closed = true;
    client.release(true);
  };
  stop.addEventListener("abort", close, { once: true });
  try {
    return await limited(drizzle({ client, schema }));
  } finally {
    stop.removeEventListener("abort", close);
    if (!closed) client.release();
  }
}
