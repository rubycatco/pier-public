import { createPgliteDatabase } from "../db/testing.ts";
import { describePassToTask } from "./passToTask.scenarios.ts";

describePassToTask("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
