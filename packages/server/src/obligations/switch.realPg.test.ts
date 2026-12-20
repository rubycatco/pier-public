import { createRealPgDatabase } from "../db/testing.ts";
import { describeSwitch } from "./switch.scenarios.ts";

describeSwitch("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
