/**
 * Fences every write of the primary on its term (T-849): a transaction that wrote checks, just before it commits and
 * in the same transaction, that the lease row still has this term and has not run out, and takes `FOR KEY SHARE` on it.
 *
 * - Checked before the election: the election (lease.ts), which changes the row's key, waits for this commit, so a
 *   new primary sees everything the old one wrote.
 * - Checked after it: the row has another term, nothing is found, and the transaction is rolled back.
 *
 * So a write the old primary had sent before it stopped, stalled or lost the database can never land after a new
 * primary started, which its own clock cannot promise (T-849:14). A write outside a transaction is put in one.
 *
 * Only for a process that runs with others (`PIER_INTERNAL_URL`); a single server installs none of this.
 */

import type pg from "pg";

import { ApiError } from "../errors.ts";

/** This process is not the primary any more: what it was writing was not written. */
export class LeadershipLostError extends ApiError {
  override readonly name = "LeadershipLostError";
  readonly code = "NOT_READY";
  readonly status = 503;
  constructor() {
    super("The server is handing over to another. Nothing was changed: try again.");
  }
}

/** The error, or the error it was raised for (Drizzle wraps what the driver throws). */
export function leadershipLostIn(error: unknown): LeadershipLostError | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; current = current.cause, depth += 1) {
    if (current instanceof LeadershipLostError) return current;
  }
  return undefined;
}

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/i;
const COMMIT = /^\s*(?:commit|end)\s*;?\s*$/i;
const ROLLBACK = /^\s*(?:rollback|abort)\s*;?\s*$/i;
/** Statements that change rows, also as the body of a `WITH`. Reads, locks and settings are not. */
const WRITE = /^\s*(?:insert|update|delete|merge|truncate)\b|^\s*with\b[\s\S]*\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|merge\s+into)\b/i;

/** Whether the statement changes rows: the fence's own rule, exported for its tests. */
export const isWrite = (text: string): boolean => WRITE.test(text);

export interface FenceOptions {
  /** The term this process holds now, or undefined when it holds none. */
  readonly term: () => number | undefined;
  /** A fence found the term gone: the process is told, once per refusal. */
  readonly refused?: () => void;
  /** How long the check may wait for an election in progress, and how long the transaction may then sit idle. */
  readonly lockTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

type Query = string | pg.QueryConfig;
type Callback = (err: Error | undefined, result: pg.QueryResult) => void;
interface Client {
  query(query: Query, values?: unknown, callback?: Callback): Promise<pg.QueryResult> | void;
}

/** Installs the fence on a client of the application's pool (`pool.on("connect")`). */
export function fenceClientWrites(client: Client, options: FenceOptions): void {
  const query = client.query.bind(client) as (query: Query, values?: unknown) => Promise<pg.QueryResult | pg.QueryResult[]>;
  const lockTimeout = options.lockTimeoutMs ?? 2_000;
  const idleTimeout = options.idleTimeoutMs ?? 5_000;
  let inTransaction = false;
  let wrote = false;

  const check = async (): Promise<void> => {
    const term = options.term();
    if (term !== undefined) {
      // One round trip; the term is a number this process holds, never input.
      const results = (await query(
        `SET LOCAL lock_timeout = '${lockTimeout}ms'; SET LOCAL idle_in_transaction_session_timeout = '${idleTimeout}ms'; ` +
          `SELECT 1 FROM server_leader WHERE term = ${Math.trunc(term)} AND expires_at > clock_timestamp() FOR KEY SHARE`,
      )) as pg.QueryResult[];
      if (results.at(-1)?.rowCount === 1) return;
    }
    await query("ROLLBACK").catch(() => {});
    inTransaction = false;
    wrote = false;
    options.refused?.();
    throw new LeadershipLostError();
  };

  const fenced = async (config: Query, values: unknown): Promise<pg.QueryResult> => {
    const text = typeof config === "string" ? config : config.text;
    if (COMMIT.test(text)) {
      if (inTransaction && wrote) await check();
      inTransaction = false;
      wrote = false;
      return (await query(config, values)) as pg.QueryResult;
    }
    if (inTransaction) {
      wrote = true;
      return (await query(config, values)) as pg.QueryResult;
    }
    // A write on its own: in a transaction of its own, fenced like any other.
    await query("BEGIN");
    try {
      const result = (await query(config, values)) as pg.QueryResult;
      inTransaction = true;
      wrote = true;
      await check();
      await query("COMMIT");
      return result;
    } catch (error) {
      if (inTransaction || !(error instanceof LeadershipLostError)) await query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      inTransaction = false;
      wrote = false;
    }
  };

  client.query = ((config: Query, values?: unknown, callback?: Callback) => {
    if (typeof values === "function") [values, callback] = [undefined, values as Callback];
    const text = typeof config === "string" ? config : (config as { text?: unknown } | undefined)?.text;
    // Cursors and other submittables pass as they are: the server reads with none.
    if (typeof text !== "string") return query(config, values);
    let intercepted = false;
    if (BEGIN.test(text)) {
      inTransaction = true;
      wrote = false;
    } else if (ROLLBACK.test(text)) {
      inTransaction = false;
      wrote = false;
    } else if (COMMIT.test(text)) {
      intercepted = inTransaction && wrote;
      if (!intercepted) inTransaction = false;
    } else if (WRITE.test(text)) {
      intercepted = true;
    }
    const result = intercepted ? fenced(config, values) : (query(config, values) as Promise<pg.QueryResult>);
    if (callback === undefined) return result;
    result.then(
      (value) => callback(undefined, value),
      (error: Error) => callback(error, undefined as unknown as pg.QueryResult),
    );
    return undefined;
  }) as Client["query"];
}
