import type pg from "pg";

/**
 * Keeps a database connection that breaks from ending the process (T-630, T-1005).
 *
 * `pg` reports a connection the server or PgBouncer drops as an `error` event on its Client whenever no query is
 * running to take the error, and Node ends the process on an `error` event nobody listens for. pg-pool listens only
 * while a client lies idle in the pool. A client checked out for a transaction has no listener between two of its
 * statements: that is how a failover's `08P01 server conn crashed?` ended the server (T-1005).
 *
 * With a listener on every client the pool makes, a lost client only stops being queryable: the operation that holds
 * it fails on its next statement, the pool discards it when it comes back, and the next checkout connects anew.
 */
export function surviveLostConnections(pool: pg.Pool, what: string): void {
  pool.on("connect", (client) => warnOnceWhenLost(client, what));
  // pg-pool passes an idle client's error on to the pool as well; the client's own listener has already warned.
  pool.on("error", () => {});
}

/** Listens for a client's `error` for as long as it lives, and warns once: a dropped connection reports twice. */
export function warnOnceWhenLost(client: pg.Client, what: string): void {
  let warned = false;
  client.on("error", (error) => {
    if (warned) return;
    warned = true;
    console.warn(`${what} was lost: ${error.message}`);
  });
}
