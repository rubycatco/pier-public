import { createPgliteDatabase } from "../db/testing.ts";
import { describeObligations } from "./obligations.scenarios.ts";

describeObligations("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
