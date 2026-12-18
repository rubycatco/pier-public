import { createRealPgDatabase } from "../db/testing.ts";
import { describePassToTask } from "./passToTask.scenarios.ts";

describePassToTask("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
