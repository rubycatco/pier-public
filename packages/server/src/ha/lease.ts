/**
 * The primary's lease (T-849, docs/DESIGN.md §1.1): one row of `server_leader`, read and written only here, through a
 * small pool of its own so that a busy application pool never holds up a renewal.
 *
 * - An election takes the row once it has expired, and moves `term` on by one. `term` is the row's key, so the
 *   election waits for every write still fenced on the term before it (writeFence.ts) and makes every later one fail.
 * - A renewal moves only `expires_at`, and only while the term is still this one's and unexpired: a lease that ran out
 *   is never brought back. It commits without waiting for the disk, so that a stalled write-ahead log does not cost
 *   the primary its place; one lost in a crash of the database only lets an election come sooner, and the fence
 *   refuses whatever the old primary writes after it.
 * - An election and a release wait for the disk.
 */

import pg from "pg";

export interface LeaseTimes {
  /** How long a lease lasts from the moment the database grants or renews it. */
  readonly ttlMs: number;
  /** How often the primary renews it. */
  readonly renewEveryMs: number;
  /** How often a standby looks at it, and tries to take it once it has run out. */
  readonly lookEveryMs: number;
  /** How long before the lease's end, by the primary's own clock, it stops acting as the primary. */
  readonly marginMs: number;
}

export const DEFAULT_LEASE_TIMES: LeaseTimes = { ttlMs: 20_000, renewEveryMs: 5_000, lookEveryMs: 1_000, marginMs: 2_000 };

export interface LeaseHolder {
  readonly term: number;
  readonly url: string;
  /** Whether the lease is still in force. */
  readonly live: boolean;
}

export interface LeaseStore {
  /** Takes the lease when it has run out; the new term, or undefined when someone holds it. */
  elect(url: string): Promise<number | undefined>;
  /** Renews this term's lease; false when it is no longer this one's, or has run out. */
  renew(term: number, url: string): Promise<boolean>;
  /** Gives the lease up at once, if it is still this term's. */
  release(term: number): Promise<void>;
  /** Who holds the lease. */
  read(): Promise<LeaseHolder>;
  /** Whether this term is still the one in force. */
  confirm(term: number): Promise<boolean>;
  close(): Promise<void>;
}

const intervalOf = (ms: number): string => `${Math.ceil(ms)} milliseconds`;

async function inTransaction<T>(pool: pg.Pool, settings: readonly string[], work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const setting of settings) await client.query(setting);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function leaseStore(databaseUrl: string, times: Pick<LeaseTimes, "ttlMs"> = DEFAULT_LEASE_TIMES): LeaseStore {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  // An idle connection that breaks must not end the process.
  pool.on("error", () => console.warn("A connection of the lease's pool was lost."));
  const ttl = intervalOf(times.ttlMs);
  // Bounded, so that a database that does not answer costs a renewal, not the loop.
  const bounded = "SET LOCAL statement_timeout = '4s'";

  return {
    elect: (url) =>
      inTransaction(pool, ["SET LOCAL statement_timeout = '15s'"], async (client) => {
        const { rows } = await client.query<{ term: string }>(
          `UPDATE server_leader SET term = term + 1, url = $1, expires_at = clock_timestamp() + $2::interval
           WHERE expires_at < clock_timestamp() RETURNING term`,
          [url, ttl],
        );
        return rows[0] === undefined ? undefined : Number(rows[0].term);
      }),

    renew: (term, url) =>
      inTransaction(pool, [bounded, "SET LOCAL synchronous_commit = off"], async (client) => {
        const { rowCount } = await client.query(
          `UPDATE server_leader SET expires_at = clock_timestamp() + $3::interval
           WHERE term = $1 AND url = $2 AND expires_at > clock_timestamp()`,
          [term, url, ttl],
        );
        return rowCount === 1;
      }),

    release: (term) =>
      inTransaction(pool, [bounded], async (client) => {
        await client.query("UPDATE server_leader SET expires_at = '-infinity' WHERE term = $1", [term]);
      }),

    async read() {
      const { rows } = await pool.query<{ term: string; url: string; live: boolean }>(
        "SELECT term, url, expires_at > clock_timestamp() AS live FROM server_leader",
      );
      const [row] = rows;
      if (row === undefined) throw new Error("The server_leader row is missing: run the migrations.");
      return { term: Number(row.term), url: row.url, live: row.live };
    },

    async confirm(term) {
      const { rowCount } = await pool.query("SELECT 1 FROM server_leader WHERE term = $1 AND expires_at > clock_timestamp()", [term]);
      return rowCount === 1;
    },

    close: () => pool.end(),
  };
}
