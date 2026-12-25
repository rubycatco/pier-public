import { afterAll, beforeAll } from "vitest";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase } from "../db/testing.ts";
import { describeSeveralAsks } from "./severalAsks.scenarios.ts";
import { describeWaitingWakes } from "./waitingWakes.scenarios.ts";

// One database for both: starting one takes as long as many of the tests.
let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(() => database.close());
const open = async () => ({ database, close: async () => {} });

describeSeveralAsks("on PGlite", open, { concurrent: false });
describeWaitingWakes("on PGlite", open);
