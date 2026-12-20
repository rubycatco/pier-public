/**
 * HTTP routes for identity-free multi-model discussions (`POST /api/conversations/:target/discuss`), Task reviews
 * (`POST /api/tasks/:ref/review`), and panel status/long-poll reads (`GET /api/panels/:id`) (T-1229).
 */

import type { Hono } from "hono";

import {
  discussRequestBodySchema,
  panelWaitQuerySchema,
  parseWith,
  taskReviewRequestBodySchema,
} from "@pier/shared/core";
import type { PanelResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import { loadPanelDto } from "../panels/panelView.ts";
import type { AppDependencies } from "./app.ts";
import { valid, type Env } from "./requestHelpers.ts";

export function servePanels(
  app: Hono<Env>,
  { db, panels }: {
    readonly db: DbPool;
    readonly panels: AppDependencies["panels"];
  },
): void {
  app.post("/api/conversations/:target/discuss", async (c) => {
    const body = valid(parseWith(discussRequestBodySchema, await optionalJsonBody(c.req)));
    if (panels === undefined) throw new RunnerUnavailableError("This server runs no isolated panels.");
    const result = await panels.discuss(c.var.actor, c.req.param("target"), body);
    return c.json(result satisfies PanelResponse, result.replayed === true ? 200 : 202);
  });

  app.post("/api/tasks/:ref/review", async (c) => {
    const body = valid(parseWith(taskReviewRequestBodySchema, await optionalJsonBody(c.req)));
    if (panels === undefined) throw new RunnerUnavailableError("This server runs no isolated panels.");
    const result = await panels.reviewTask(c.var.actor, c.req.param("ref"), body);
    return c.json(result satisfies PanelResponse, result.replayed === true ? 200 : 202);
  });

  app.get("/api/panels/:id", async (c) => {
    c.header("Cache-Control", "no-store");
    const { wait } = valid(parseWith(panelWaitQuerySchema, c.req.query()));
    if (panels === undefined) {
      return c.json({ panel: await loadPanelDto(db, c.var.actor.id, c.req.param("id")) } satisfies PanelResponse);
    }
    return c.json((await panels.read(c.var.actor, c.req.param("id"), wait ?? 0)) satisfies PanelResponse);
  });
}

async function optionalJsonBody(request: { text(): Promise<string> }): Promise<unknown> {
  const raw = (await request.text()).trim();
  if (raw === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidRequestError("The request body is not valid JSON.");
  }
}
