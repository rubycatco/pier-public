import { createPgliteDatabase } from "../db/testing.ts";
import { describePeopleShadow } from "./peopleShadow.scenarios.ts";

describePeopleShadow("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
