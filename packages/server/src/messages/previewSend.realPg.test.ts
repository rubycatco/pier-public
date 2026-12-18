import { createRealPgDatabase } from "../db/testing.ts";
import { describePreviewSend } from "./previewSend.scenarios.ts";

describePreviewSend("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});
