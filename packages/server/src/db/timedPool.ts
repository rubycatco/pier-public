import pg from "pg";
import { operations, timeCheckout, timeQuery } from "../slowOperations.ts";
import { queryPhase } from "./queryPhase.ts";

type Checkout = Parameters<pg.Pool["connect"]>[0];

// pool.query uses callback checkout internally. Under contention that callback runs in
// the context of whoever released a client, so restore the caller before client.query.
// Either way, the time until a connection is there counts as the caller's checkout time.
export class TimedPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Checkout): void;
  override connect(callback?: Checkout): Promise<pg.PoolClient> | void {
    const checkedOut = timeCheckout(this.waitingCount);
    if (!callback) return super.connect().finally(checkedOut);
    const op = operations.getStore();
    return super.connect((...args) => {
      checkedOut();
      operations.run(op, callback, ...args);
    });
  }
}

type Query = string | pg.QueryConfig;
type Callback = (err: Error | undefined, result: pg.QueryResult) => void;

// The two client calls made by this private pool: Drizzle awaits queries on a checked-out
// transaction client, and pg-pool supplies a callback for ordinary pool.query calls.
export interface DrizzleClient {
  query(query: Query, values: unknown[], callback?: Callback): Promise<pg.QueryResult> | void;
}

export function timeClientQueries(client: DrizzleClient): void {
  const query = client.query.bind(client);
  client.query = (config, values, callback) => {
    const op = operations.getStore();
    if (!op?.active) return query(config, values, callback);
    const done = timeQuery(op, queryPhase(typeof config === "string" ? config : config.text));
    try {
      if (callback) {
        return query(config, values, (err, result) => {
          done();
          callback(err, result);
        });
      }
      return query(config, values)!.finally(done);
    } catch (error) {
      done();
      throw error;
    }
  };
}
