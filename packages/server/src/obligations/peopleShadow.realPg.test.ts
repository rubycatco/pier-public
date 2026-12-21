import { createRealPgDatabase } from "../db/testing.ts";
import { describePeopleShadow } from "./peopleShadow.scenarios.ts";

describePeopleShadow("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
