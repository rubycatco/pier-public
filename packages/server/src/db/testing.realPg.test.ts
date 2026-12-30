import { it } from "vitest";

import { checkDatabaseIsolation } from "./databaseIsolation.ts";
import { createRealPgDatabase } from "./testing.ts";

it("keeps each Postgres database's schema, rows and sequences to itself", async () => {
  const first = await createRealPgDatabase();
  try {
    await checkDatabaseIsolation(first.connect().db);
    const second = await createRealPgDatabase();
    try {
      await checkDatabaseIsolation(second.connect().db);
    } finally {
      await second.drop();
    }
  } finally {
    await first.drop();
  }
});
