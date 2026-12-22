/**
 * What the server says of itself to whoever is signed in: `GET /api/changelog` (release.ts) and the manual,
 * `GET /api/manual` and `GET /api/manual/:id` (manual/manual.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Context, Hono } from "hono";

import { parseWith } from "@pier/shared/core";

import { loadManual, manualIndex, MERGED_TOPICS, type ManualTopic } from "../manual/manual.ts";
import { readChangelog } from "../release.ts";
import { apiV1 } from "./apiV1.ts";
import type { AppDependencies } from "./app.ts";
import { errorBody, valid, type Env } from "./requestHelpers.ts";

export function serveManual(app: Hono<Env>, { release }: { readonly release: AppDependencies["release"] }): void {
  app.on(...apiV1.getChangelog.route, (c) => {
    const { since, audience } = valid(parseWith(apiV1.getChangelog.query, c.req.query()));
    return c.json(readChangelog(release, since, audience));
  });
  // The manual (manual/manual.ts): Markdown, as written, so that `curl` from an older runner reads it too.
  app.get("/api/manual", (c) => markdown(c, manualIndex(manual())));
  app.get("/api/manual/:id", (c) => {
    const id = c.req.param("id");
    const topic = manual().find((entry) => entry.id === (MERGED_TOPICS.get(id) ?? id));
    if (topic === undefined) return c.json(errorBody("NOT_FOUND", `The manual has no topic "${id}". \`pier manual\` lists the topics.`), 404);
    return markdown(c, topic.body);
  });
}

/** The manual's topics, read on the first request: a deployment never changes them. */
let manualTopics: readonly ManualTopic[] | undefined;
const manual = (): readonly ManualTopic[] => (manualTopics ??= loadManual());

const markdown = (c: Context<Env>, text: string): Response => c.body(text, 200, { "content-type": "text/markdown; charset=utf-8" });
