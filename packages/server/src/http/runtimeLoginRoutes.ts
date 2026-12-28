/**
 * Signing a computer's runtime in by a one-time code (T-2265), `/api/runners/:id/runtime-logins/:runtime` and below.
 * Only the owner may; runs/runtimeLogins.ts checks, and asks the computer's daemon. An answer may hold a code that can
 * still be used, so none is stored on the way.
 */

import type { Context, Hono } from "hono";

import type { RuntimeLoginResponse } from "@pier/shared/protocol";

import { RunnerUnavailableError } from "../errors.ts";
import type { RuntimeLogins } from "../runs/runtimeLogins.ts";
import type { Env } from "./requestHelpers.ts";

function answer(c: Context<Env>, response: RuntimeLoginResponse) {
  c.header("Cache-Control", "no-store");
  return c.json(response);
}

export function serveRuntimeLogins(app: Hono<Env>, logins: RuntimeLogins | undefined): void {
  const served = (): RuntimeLogins => {
    if (logins === undefined) throw new RunnerUnavailableError("This server signs no runtime in.");
    return logins;
  };
  app.post("/api/runners/:id/runtime-logins/:runtime", async (c) => answer(c, await served().start(c.var.actor, c.req.param("id"), c.req.param("runtime"))));
  app.get("/api/runners/:id/runtime-logins/:runtime", async (c) => answer(c, await served().read(c.var.actor, c.req.param("id"), c.req.param("runtime"))));
  app.delete("/api/runners/:id/runtime-logins/:runtime/:login", async (c) =>
    answer(c, await served().cancel(c.var.actor, c.req.param("id"), c.req.param("runtime"), c.req.param("login"))),
  );
}
