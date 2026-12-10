import { createRealPgDatabase } from "../db/testing.ts";
import { describeWakeTraces } from "./wakeTraces.scenarios.ts";

describeWakeTraces("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
