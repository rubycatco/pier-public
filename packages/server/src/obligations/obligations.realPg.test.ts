import { createRealPgDatabase } from "../db/testing.ts";
import { describeObligations } from "./obligations.scenarios.ts";

describeObligations("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
