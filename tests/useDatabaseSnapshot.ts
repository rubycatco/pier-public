import { inject } from "vitest";

import { testSnapshot } from "../packages/server/src/db/testSnapshot.ts";

declare module "vitest" {
  interface ProvidedContext {
    databaseSnapshot?: typeof testSnapshot;
  }
}

Object.assign(testSnapshot, inject("databaseSnapshot"));
