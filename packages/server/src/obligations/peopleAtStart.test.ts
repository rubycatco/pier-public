import { createPgliteDatabase } from "../db/testing.ts";
import { describePeopleAtStart } from "./peopleAtStart.scenarios.ts";

describePeopleAtStart(
  "on PGlite",
  async () => {
    const database = await createPgliteDatabase();
    return { database, close: () => database.close() };
  },
  { concurrent: false },
);
