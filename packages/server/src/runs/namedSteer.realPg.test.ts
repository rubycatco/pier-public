import { createRealPgDatabase } from "../db/testing.ts";
import { describeNamedSteer } from "./namedSteer.scenarios.ts";

describeNamedSteer("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
