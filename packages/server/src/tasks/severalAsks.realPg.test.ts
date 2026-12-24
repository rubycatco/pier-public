import { createRealPgDatabase } from "../db/testing.ts";
import { describeSeveralAsks } from "./severalAsks.scenarios.ts";

describeSeveralAsks(
  "on a real Postgres server",
  async () => {
    const server = await createRealPgDatabase();
    return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
  },
  { concurrent: true },
);
