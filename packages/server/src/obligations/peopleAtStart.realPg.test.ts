import { createRealPgDatabase } from "../db/testing.ts";
import { describePeopleAtStart } from "./peopleAtStart.scenarios.ts";

describePeopleAtStart(
  "on a real Postgres server",
  async () => {
    const server = await createRealPgDatabase();
    return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
  },
  { concurrent: true },
);
