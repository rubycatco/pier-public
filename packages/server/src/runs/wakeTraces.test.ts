import { createPgliteDatabase } from "../db/testing.ts";
import { describeWakeTraces } from "./wakeTraces.scenarios.ts";

describeWakeTraces("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
