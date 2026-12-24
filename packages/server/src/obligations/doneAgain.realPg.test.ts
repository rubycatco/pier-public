import { createRealPgDatabase } from "../db/testing.ts";
import { describeDoneAgain } from "./doneAgain.scenarios.ts";

describeDoneAgain("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 4 }), close: () => server.drop() };
});
