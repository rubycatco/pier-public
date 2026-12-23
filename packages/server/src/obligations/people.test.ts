import { createPgliteDatabase } from "../db/testing.ts";
import { describePeople } from "./people.scenarios.ts";

describePeople("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
