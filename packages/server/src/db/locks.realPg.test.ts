import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "./client.ts";
import { lockConversationsInOrder } from "./locks.ts";
import { createRealPgDatabase, untilABackendWaitsForLock, type RealPgDatabase } from "./testing.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

describe("lockConversationsInOrder", () => {
  it("takes the lower id first whatever order the caller lists them in", async () => {
    const low = "11111111-1111-4111-8111-111111111111";
    const high = "99999999-9999-4999-8999-999999999999";
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const holder = database.db.transaction(async (tx) => {
      await lockConversationsInOrder(tx, [low]);
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    const waiter = database.db.transaction((tx) => lockConversationsInOrder(tx, [high, low]));

    try {
      await untilABackendWaitsForLock(observer, "advisory");
      // The waiter is stuck behind `low`. Had it taken locks in argument order it would
      // already hold `high`, which is the half of an AB-BA deadlock.
      const { rows } = await observer.query(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS free",
        [`conv:${high}`],
      );
      expect(rows).toEqual([{ free: true }]);
    } finally {
      await observer.query("SELECT pg_advisory_unlock_all()");
      release.resolve();
      await Promise.all([holder, waiter]);
    }
  });

  it("accepts the same conversation twice, in any letter case", async () => {
    const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";

    await expect(
      database.db.transaction(async (tx) => {
        await lockConversationsInOrder(tx, [id, id.toUpperCase(), id]);
        await lockConversationsInOrder(tx, [id]);
      }),
    ).resolves.toBeUndefined();
  });
});
