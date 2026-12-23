import { createRealPgDatabase } from "../db/testing.ts";
import { describePeople } from "./people.scenarios.ts";

describePeople("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
