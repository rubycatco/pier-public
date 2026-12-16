/**
 * What an agent is for: `actors.description`, which `pier actors`, channel member lists, Manage and the agent's
 * details show (T-746). The owner sets any agent's, an agent its own, and an admin agent another agent's. It is no
 * permission and changes nothing an agent does, so it needs no approval and leaves no event; the caller tells open
 * pages with `onActorsChanged` once the transaction commits.
 */
import { and, eq } from "drizzle-orm";

import type { AgentDescriptionResponse } from "@pier/shared/protocol";

import { isAdminAgent, isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { AgentNotFoundError, ForbiddenError } from "../errors.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { actorNamed } from "./handles.ts";

const bare = (handle: string): string => handle.trim().replace(/^@/, "").toLowerCase();

/**
 * Sets the agent's description, already normalized by `agentDescriptionSchema` (null clears it). From a Run, the Run
 * is held live first (docs/DESIGN.md §6 item 4), so a Run that has ended writes nothing.
 */
export async function setAgentDescription(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role" | "run">,
  handle: string,
  description: string | null,
): Promise<AgentDescriptionResponse> {
  if (caller.run !== undefined) await holdRunLive(tx, caller.run.id);
  const [agent] = await tx
    .select({ id: actors.id, handle: actors.handle })
    .from(actors)
    .where(and(actorNamed(bare(handle)), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(`@${bare(handle)}`);
  if (!isOwner(caller) && caller.id !== agent.id && !isAdminAgent(caller)) {
    throw new ForbiddenError(
      `Only @${agent.handle} itself, an admin agent or the owner may set its description. Ask one of them (pier actors marks admin agents).`,
    );
  }
  await tx.update(actors).set({ description }).where(eq(actors.id, agent.id));
  return { agent: { handle: agent.handle, description } };
}
