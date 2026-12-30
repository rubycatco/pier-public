/**
 * The owner's Edit form and portrait picker use `PATCH /api/agents/:handle`, which also renames an agent (T-752). All supplied settings are saved
 * in one transaction. The separate `PUT /api/agents/:handle/description` route only changes what an agent is for.
 * An owner can set any description, an agent its own and an admin agent another's (`actors/agentDescription.ts`, T-746).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { parseWith, setAgentDescriptionBodySchema, updateAgentBodySchema } from "@pier/shared/core";
import type { AgentDescriptionResponse } from "@pier/shared/protocol";

import { setAgentDescription } from "../actors/agentDescription.ts";
import { lockActorHandles, renameAgent } from "../actors/handles.ts";
import { setAgentPortrait } from "../actors/updateProfile.ts";
import { listManagedAgents, moveAgent, setAgentModel, setAgentRole, setAgentRuntime } from "../admin.ts";
import { requireOwner } from "../auth/permissions.ts";
import type { DbPool } from "../db/client.ts";
import { setAgentClaudeAccounts } from "../runs/claudeAccounts.ts";
import type { EndedRun } from "../runs/runLifecycle.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveAgentSettings(
  app: Hono<Env>,
  {
    db,
    shownAccounts,
    onActorsChanged,
    onRunEnded,
  }: {
    readonly db: DbPool;
    readonly shownAccounts: AppDependencies["shownAccounts"];
    readonly onActorsChanged?: ((actorId?: string) => void) | undefined;
    readonly onRunEnded?: ((run: EndedRun) => void) | undefined;
  },
): void {
  app.patch("/api/agents/:handle", beforeParsing(requireOwner), async (c) => {
    const { handle: to, runtime, if_runtime, model, effort, runner, role, description, avatar_seed, claude_accounts } = valid(parseWith(updateAgentBodySchema, await jsonBody(c.req)));
    const handle = c.req.param("handle");
    const ended = await db.transaction(async (tx) => {
      // Renaming decides who has which handle: its lock before any row (actors/handles.ts).
      if (to !== undefined) await lockActorHandles(tx);
      // The move and the runtime first: they lock the agent's Runs before the agent, and changing the model locks the agent.
      const moved = runner === undefined ? [] : (await moveAgent(tx, c.var.actor, { handle, runner })).ended;
      const switched = runtime === undefined ? [] : await setAgentRuntime(tx, c.var.actor, { handle, runtime, model, effort });
      if (runtime === undefined && (model !== undefined || effort !== undefined)) await setAgentModel(tx, c.var.actor, { handle, model, effort, ifRuntime: if_runtime });
      // After the move: chosen among those of the computer it works on from now on.
      if (claude_accounts !== undefined) await setAgentClaudeAccounts(tx, c.var.actor, handle, claude_accounts);
      if (role !== undefined) await setAgentRole(tx, c.var.actor, { handle, role });
      // Saved with the rest or not at all: one Save of the Edit form is one change.
      if (description !== undefined) await setAgentDescription(tx, c.var.actor, handle, description);
      if (avatar_seed !== undefined) await setAgentPortrait(tx, c.var.actor, handle, avatar_seed);
      // The rename last: the steps before find the agent by the handle asked, which names it after too (actors/handles.ts).
      if (to !== undefined) await renameAgent(tx, { handle, to });
      return [...moved, ...switched];
    });
    for (const run of ended) onRunEnded?.(run);
    // The profile, agent settings and channel rosters can all be open on another page.
    if ([to, description, avatar_seed, runtime, model, effort, role, claude_accounts].some(value => value !== undefined)) onActorsChanged?.();
    return c.json(await listManagedAgents(db, c.var.actor, await shownAccounts?.()));
  });
  app.put("/api/agents/:handle/description", async (c) => {
    const { description } = valid(parseWith(setAgentDescriptionBodySchema, await jsonBody(c.req)));
    const response = await db.transaction((tx) => setAgentDescription(tx, c.var.actor, c.req.param("handle"), description));
    // After the commit, every open page: member lists, Manage and the agent's details show it.
    onActorsChanged?.();
    return c.json(response satisfies AgentDescriptionResponse);
  });
}
