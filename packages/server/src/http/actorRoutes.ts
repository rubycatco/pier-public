/**
 * Who is here: the caller's own profile (`/api/me`), the people and agents (`GET /api/actors`), one agent's details,
 * its memory read only (memory/memoryBrowser.ts) and its usage, and the workspace's usage (`GET /api/usage`).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono, MiddlewareHandler } from "hono";

import { actorsQuerySchema, parseWith } from "@pier/shared/core";
import type { MeResponse } from "@pier/shared/protocol";

import { getAgentDetails } from "../actors/agentDetails.ts";
import { listActors } from "../actors/listActors.ts";
import { updateMyProfile } from "../actors/updateProfile.ts";
import type { KnownBrowsers } from "../auth/knownBrowsers.ts";
import { recoveryCodesLeft } from "../auth/twoFactorRoutes.ts";
import type { DbPool } from "../db/client.ts";
import { getAgentMemory, getAgentMemoryCommit, getAgentMemoryFile, getAgentMemoryLog } from "../memory/memoryBrowser.ts";
import { getAgentUsage } from "../usage/agentUsage.ts";
import { getWorkspaceUsage } from "../usage/workspaceUsage.ts";
import { apiV1 } from "./apiV1.ts";
import type { AppDependencies } from "./app.ts";
import { jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveActors(
  app: Hono<Env>,
  { db, browsers, smallBody, onActorsChanged, memoryRoot, now }: {
    readonly db: DbPool;
    readonly browsers: KnownBrowsers;
    /** The body limit `createApp` made for its short requests: the same one the pairing routes use. */
    readonly smallBody: MiddlewareHandler;
    readonly onActorsChanged: AppDependencies["onActorsChanged"];
    readonly memoryRoot: AppDependencies["memoryRoot"];
    readonly now: () => Date;
  },
): void {
  app.on(...apiV1.getMe.route, async (c) => {
    const { id, handle, kind, role, avatarSeed, sessionExpiresAt: ends } = c.var.actor;
    const body: MeResponse = { actor: { id, handle, kind, role, avatar_seed: avatarSeed ?? null }, ...(ends && { session_expires_at: ends.toISOString(), two_factor_recovery_codes_left: await recoveryCodesLeft(db, id) }) };
    await browsers.keep(c, c.var.actor);
    return c.json(body);
  });
  app.on(...apiV1.updateMe.route, smallBody, async (c) => {
    const body = valid(parseWith(apiV1.updateMe.body, await jsonBody(c.req)));
    const updated = await db.transaction((tx) => updateMyProfile(tx, c.var.actor, body));
    onActorsChanged?.();
    return c.json(updated);
  });
  app.get("/api/actors", async (c) => {
    const { target, archived } = valid(parseWith(actorsQuerySchema, c.req.query()));
    return c.json(await listActors(db, c.var.actor, target, { archived }));
  });
  app.get("/api/agents/:handle", async (c) => c.json(await getAgentDetails(db, c.var.actor, c.req.param("handle"))));
  // An agent's memory, read only, for the agent and the workspace's owner (memoryBrowser.ts).
  app.get("/api/agents/:handle/memory", async (c) => c.json(await getAgentMemory(db, c.var.actor, c.req.param("handle"), memoryRoot)));
  app.get("/api/agents/:handle/memory/file", async (c) =>
    c.json(await getAgentMemoryFile(db, c.var.actor, c.req.param("handle"), memoryRoot, { path: c.req.query("path"), rev: c.req.query("rev") })),
  );
  app.get("/api/agents/:handle/memory/log", async (c) =>
    c.json(await getAgentMemoryLog(db, c.var.actor, c.req.param("handle"), memoryRoot, { path: c.req.query("path"), rev: c.req.query("rev") })),
  );
  app.get("/api/agents/:handle/memory/commits/:sha", async (c) =>
    c.json(await getAgentMemoryCommit(db, c.var.actor, c.req.param("handle"), memoryRoot, c.req.param("sha"))),
  );
  app.get("/api/agents/:handle/usage", async (c) =>
    c.json(await getAgentUsage(db, c.var.actor, c.req.param("handle"), { period: c.req.query("period"), group: c.req.query("group") }, now())),
  );
  app.get("/api/usage", async (c) =>
    c.json(await getWorkspaceUsage(db, c.var.actor, { period: c.req.query("period"), tz: c.req.query("tz") }, now())),
  );
}
