/**
 * `pier exec`: calling models by their full names, calling them off, and what can be called now (execs/service.ts). The
 * pictures an executor is given are fetched by its computer's daemon (runnerControl.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { execRequestBodySchema, execStopBodySchema, parseWith } from "@pier/shared/core";
import type { ExecNamesResponse, ExecResponse, ExecStopResponse } from "@pier/shared/protocol";

import { RunnerUnavailableError } from "../errors.ts";
import type { AppDependencies } from "./app.ts";
import { jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveExecs(app: Hono<Env>, { execs }: { readonly execs: AppDependencies["execs"] }): void {
  const need = () => {
    if (execs === undefined) throw new RunnerUnavailableError("This server calls no executors.");
    return execs;
  };

  app.get("/api/execs", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json((await need().names(c.var.actor)) satisfies ExecNamesResponse);
  });

  app.post("/api/execs", async (c) => {
    const body = valid(parseWith(execRequestBodySchema, await jsonBody(c.req)));
    const result = await need().call(c.var.actor, body);
    return c.json(result satisfies ExecResponse, result.replayed === true ? 200 : 202);
  });

  app.post("/api/execs/stop", async (c) => {
    const { line } = valid(parseWith(execStopBodySchema, await jsonBody(c.req)));
    return c.json((await need().stop(c.var.actor, line)) satisfies ExecStopResponse);
  });
}
