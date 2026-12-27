/** One calendar day of the workspace for its owner: `GET /api/recap?day=&tz=` (recap/recap.ts, T-2175). */

import type { Hono } from "hono";

import type { DbPool } from "../db/client.ts";
import { getRecap } from "../recap/recap.ts";
import type { Env } from "./requestHelpers.ts";

export function serveRecap(app: Hono<Env>, { db, now }: { readonly db: DbPool; readonly now: () => Date }): void {
  app.get("/api/recap", async (c) => c.json(await getRecap(db, c.var.actor, { day: c.req.query("day") ?? "", tz: c.req.query("tz") }, now())));
}
