/**
 * Seven days of Tasks done, pull requests merged and requests made of the owner, for the Board's figures (T-422,
 * T-1192): `GET /api/tasks/day/trends?day=&tz=`. The reading lives in `tasks/taskTrends.ts`.
 *
 * Registered before `GET /api/tasks/:ref`, which would take `day` for a reference, and after the `/api/*` sign-in.
 */

import type { Hono } from "hono";

import type { DbPool } from "../db/client.ts";
import { getTaskTrends } from "../tasks/taskTrends.ts";
import type { Env } from "./requestHelpers.ts";

export function serveTaskTrends(app: Hono<Env>, { db, now }: { readonly db: DbPool; readonly now: () => Date }): void {
  app.get("/api/tasks/day/trends", async (c) =>
    c.json(await getTaskTrends(db, c.var.actor, c.req.query("day") ?? "", c.req.query("tz"), now())),
  );
}
