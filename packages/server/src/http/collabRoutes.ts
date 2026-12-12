/**
 * The collaboration map's routes (T-251), `/api/collab` and below: who reached whom, read on request from what the
 * reader may read. The reading lives in `collab/collab.ts`.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { collabItemsQuerySchema, collabQuerySchema, parseWith } from "@pier/shared/core";

import { getCollab, getCollabItems } from "../collab/collab.ts";
import type { DbPool } from "../db/client.ts";
import { valid, type Env } from "./requestHelpers.ts";

export function serveCollab(app: Hono<Env>, { db, now }: { readonly db: DbPool; readonly now: () => Date }): void {
  app.get("/api/collab", async (c) => c.json(await getCollab(db, c.var.actor, valid(parseWith(collabQuerySchema, c.req.query())), now())));
  app.get("/api/collab/items", async (c) =>
    c.json(await getCollabItems(db, c.var.actor, valid(parseWith(collabItemsQuerySchema, c.req.query())), now())),
  );
}
