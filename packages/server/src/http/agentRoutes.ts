/**
 * The agents an owner sets up: listing and creating them (admin.ts), their settings (agentSettingsRoutes.ts, installed
 * here between the two, where it always was), and archiving one (actors/agentArchive.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { createAgentBodySchema, parseWith } from "@pier/shared/core";
import type { ArchiveAgentResponse } from "@pier/shared/protocol";

import { archiveAgent, unarchiveAgent } from "../actors/agentArchive.ts";
import { createAgent, listManagedAgents } from "../admin.ts";
import { requireOwner } from "../auth/permissions.ts";
import type { DbPool } from "../db/client.ts";
import { serveAgentSettings } from "./agentSettingsRoutes.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveAgents(
  app: Hono<Env>,
  { db, now, shownAccounts, onActorsChanged, onRunEnded }: {
    readonly db: DbPool;
    readonly now: () => Date;
    readonly shownAccounts: AppDependencies["shownAccounts"];
    readonly onActorsChanged: AppDependencies["onActorsChanged"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
  },
): void {
  app.get("/api/agents", async (c) => c.json(await listManagedAgents(db, c.var.actor, await shownAccounts?.())));
  app.post("/api/agents", beforeParsing(requireOwner), async (c) => {
    const body = valid(parseWith(createAgentBodySchema, await jsonBody(c.req)));
    const agent = await db.transaction((tx) => createAgent(tx, c.var.actor, body));
    return c.json({ agent }, 201);
  });
  serveAgentSettings(app, { db, shownAccounts, onActorsChanged, onRunEnded });
  // Archiving an agent: nothing wakes it until it is unarchived (actors/agentArchive.ts).
  app.post("/api/agents/:handle/archive", beforeParsing(requireOwner), async (c) => {
    const { response, endedRuns } = await db.transaction((tx) => archiveAgent(tx, c.var.actor, c.req.param("handle"), now()));
    for (const run of endedRuns) onRunEnded?.(run);
    // Every open page: its sidebar, mention list and composer go by whether the agent is archived.
    onActorsChanged?.();
    return c.json(response satisfies ArchiveAgentResponse);
  });
  app.post("/api/agents/:handle/unarchive", beforeParsing(requireOwner), async (c) => {
    const response = await db.transaction((tx) => unarchiveAgent(tx, c.var.actor, c.req.param("handle")));
    onActorsChanged?.();
    return c.json(response satisfies ArchiveAgentResponse);
  });
}
