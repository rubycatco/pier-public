/**
 * What refers to what, read when asked; registered after the `/api/*` sign-in. Both only read: nothing is marked
 * read, and no thread is made.
 *
 * - `GET /api/refs`: the places that refer to a Task, a Doc or a message (T-212), read in `refs/refs.ts`.
 * - `GET /api/links?center=<T-n or a thread>`: the work around one Task or thread (T-591), read in `links/links.ts`.
 */

import type { Hono } from "hono";
import { z } from "zod";

import { parseWith } from "@pier/shared/core";
import { LINKS_PATH, REFS_PATH } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { getLinks } from "../links/links.ts";
import { findRefs, refsQuerySchema } from "../refs/refs.ts";
import type { LiveReleases } from "../release.ts";
import { valid, type Env } from "./requestHelpers.ts";

const linksQuerySchema = z.strictObject({
  center: z.string().trim().min(1, "Name a Task, a Doc or a thread with ?center=, such as T-42, D-12 or #general:12.").max(200),
});

export function serveRefs(app: Hono<Env>, { db, liveReleases }: { readonly db: DbPool; readonly liveReleases: () => LiveReleases }): void {
  app.get(REFS_PATH, async (c) => c.json(await findRefs(db, c.var.actor, valid(parseWith(refsQuerySchema, c.req.query())))));
  app.get(LINKS_PATH, async (c) => c.json(await getLinks(db, c.var.actor, valid(parseWith(linksQuerySchema, c.req.query())).center, { releases: liveReleases() })));
}
