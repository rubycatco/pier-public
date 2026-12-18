import { createPgliteDatabase } from "../db/testing.ts";
import { describePreviewSend } from "./previewSend.scenarios.ts";

describePreviewSend("on PGlite", async () => {
  const database = await createPgliteDatabase();
  return { database, close: () => database.close() };
});
