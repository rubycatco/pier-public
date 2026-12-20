import { createPgliteDatabase } from "../db/testing.ts";
import { describeSwitch } from "./switch.scenarios.ts";

describeSwitch("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
