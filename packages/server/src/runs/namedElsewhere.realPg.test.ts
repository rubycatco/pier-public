import { createRealPgDatabase } from "../db/testing.ts";
import { describeNamedElsewhere } from "./namedElsewhere.scenarios.ts";

describeNamedElsewhere("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
