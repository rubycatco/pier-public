import { createPgliteDatabase } from "../db/testing.ts";
import { describeSeveralAsks } from "./severalAsks.scenarios.ts";

describeSeveralAsks(
  "on PGlite",
  async () => {
    const database = await createPgliteDatabase();
    return { database, close: () => database.close() };
  },
  { concurrent: false },
);
