/**
 * Pier listed the accounts that the tool magpie kept for a runtime, and switched between them, under
 * `/api/runners/:id/runtime-accounts/:runtime` until T-2390. A page from before that still offers it, and shows this
 * refusal. This can go once no such page is open any more.
 */

import type { Hono } from "hono";

import { InvalidRequestError } from "../errors.ts";
import type { Env } from "./requestHelpers.ts";

const refuse = (): never => {
  throw new InvalidRequestError("Pier no longer lists accounts or switches between them with magpie. Reload this page: Account limits says how to use another account.");
};

export function refuseRuntimeAccounts(app: Hono<Env>): void {
  app.get("/api/runners/:id/runtime-accounts/:runtime", refuse);
  app.post("/api/runners/:id/runtime-accounts/:runtime/switch", refuse);
}
