import pg from "pg";
import { operations } from "../slowOperations.ts";

type Checkout = Parameters<pg.Pool["connect"]>[0];

// pool.query uses callback checkout internally. Under contention that callback runs in
// the context of whoever released a client, so restore the caller before client.query.
export class TimedPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Checkout): void;
  override connect(callback?: Checkout): Promise<pg.PoolClient> | void {
    if (!callback) return super.connect();
    const op = operations.getStore();
    return super.connect((...args) => operations.run(op, callback, ...args));
  }
}

type Query = string | pg.QueryConfig;
type Callback = (err: Error | undefined, result: pg.QueryResult) => void;

// The two client calls made by this private pool: Drizzle awaits queries on a checked-out
// transaction client, and pg-pool supplies a callback for ordinary pool.query calls.
interface DrizzleClient {
  query(query: Query, values: unknown[], callback?: Callback): Promise<pg.QueryResult> | void;
}

export function timeClientQueries(client: DrizzleClient): void {
  const query = client.query.bind(client);
  client.query = (config, values, callback) => {
    const op = operations.getStore();
    if (!op?.active) return query(config, values, callback);
    op.queries++;
    op.pending++;
    op.queryMs -= performance.now();
    const done = () => {
      op.pending--;
      op.queryMs += performance.now();
    };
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
