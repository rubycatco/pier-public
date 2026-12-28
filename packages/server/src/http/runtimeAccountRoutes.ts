/**
 * Listing a machine's accounts of a runtime and switching it to another (T-649), `/api/runners/:id/runtime-accounts/:runtime`
 * and below. Only the owner may; runs/runtimeAccounts.ts checks, and asks the machine's daemon.
 */

import type { Hono } from "hono";

import { parseWith, runtimeAccountSwitchBodySchema } from "@pier/shared/core";

import { RunnerUnavailableError } from "../errors.ts";
import type { RuntimeAccounts } from "../runs/runtimeAccounts.ts";
import { jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveRuntimeAccounts(app: Hono<Env>, accounts: RuntimeAccounts | undefined): void {
  const served = (): RuntimeAccounts => {
    if (accounts === undefined) throw new RunnerUnavailableError("This server switches no accounts.");
    return accounts;
  };
  app.get("/api/runners/:id/runtime-accounts/:runtime", async (c) => c.json(await served().list(c.var.actor, c.req.param("id"), c.req.param("runtime"))));
  app.post("/api/runners/:id/runtime-accounts/:runtime/switch", async (c) => {
    const body = valid(parseWith(runtimeAccountSwitchBodySchema, await jsonBody(c.req)));
    return c.json(await served().switchTo(c.var.actor, c.req.param("id"), c.req.param("runtime"), body));
  });
}
