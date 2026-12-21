import { createPgliteDatabase } from "../db/testing.ts";
import { describeNamedSteer } from "./namedSteer.scenarios.ts";

describeNamedSteer("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
