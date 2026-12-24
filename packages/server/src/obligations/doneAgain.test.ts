import { createPgliteDatabase } from "../db/testing.ts";
import { describeDoneAgain } from "./doneAgain.scenarios.ts";

describeDoneAgain("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
