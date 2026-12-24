/**
 * How long the server waits for its database (T-1748). Without a limit, one statement that waits for a lock, or one
 * transaction whose work hangs, holds a pooled connection for as long as that lasts, and with a few of them every
 * other request waits for a connection just as long.
 *
 * - In a transaction Postgres keeps the time: `statement_timeout` for each statement, waiting for locks included, and
 *   `idle_in_transaction_session_timeout` between two. Both are set as the transaction begins, for it alone: behind
 *   PgBouncer in transaction mode the next transaction on a connection may be anyone's, so nothing may be set for the
 *   session, and PgBouncer refuses such settings as connection parameters. A statement stopped this way rolls the
 *   transaction back, and the connection goes back to the pool.
 * - Outside one there is nothing to set them on without another round trip, so the client keeps the time
 *   (`query_timeout`). It closes the connection, since the answer may still come: the pool opens another.
 * - Whoever waits that long for a connection gives up (`connectionTimeoutMillis`).
 *
 * Each fails what asked for it, and nothing is sent again by itself: a write outside a transaction whose time ran out
 * may still have been made.
 *
 * Only the server's own pool has these limits (main.ts). Migrations and the commands that go through every row, such
 * as the ones on attachments, take the time they take.
 */

import type pg from "pg";

import type { DrizzleClient } from "./timedPool.ts";

/** Well past the longest that anything the server does has taken: a limit for what hangs, not for what is slow. */
export const SERVER_DATABASE_LIMIT_MS = 60_000;

/** Holds what the client is asked to `limitMs`. Call it before `timeClientQueries`, which tells a statement by its text. */
export function limitClientQueries(client: DrizzleClient, limitMs: number): void {
  const query = client.query.bind(client);
  const local = `SET LOCAL statement_timeout = ${limitMs}; SET LOCAL idle_in_transaction_session_timeout = ${limitMs}`;
  client.query = (config, values, callback) => {
    const asked: pg.QueryConfig = typeof config === "string" ? { text: config } : config;
    // The pool passes a callback, and a transaction awaits (timedPool.ts `DrizzleClient`).
    if (callback) return query({ ...asked, query_timeout: limitMs } as pg.QueryConfig, values, callback);
    // With `begin` in one round trip: several statements may be sent at once where none has parameters.
    return query(/^begin\b/i.test(asked.text) ? { ...asked, text: `${asked.text}; ${local}` } : config, values);
  };
}
