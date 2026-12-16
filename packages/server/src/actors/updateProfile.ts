import { and, eq } from "drizzle-orm";

import type { AgentPortrait, MeResponse, UpdateMeBody } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import { actorNamed } from "./handles.ts";

/** Updates the authenticated person's own self-service profile fields (`avatar_seed`). */
export async function updateMyProfile(
  tx: DbTx,
  actor: Pick<Actor, "id" | "kind">,
  body: UpdateMeBody,
): Promise<MeResponse> {
  if (actor.kind !== "human") {
    throw new ForbiddenError("Only people can update their own avatar seed.");
  }
  const [updated] = await tx
    .update(actors)
    .set({ avatarSeed: body.avatar_seed })
    .where(eq(actors.id, actor.id))
    .returning({
      id: actors.id,
      handle: actors.handle,
      kind: actors.kind,
      role: actors.role,
      avatar_seed: actors.avatarSeed,
    });
  if (updated === undefined) {
    throw new Error("Updating the authenticated actor returned no row");
  }
  return { actor: updated };
}

/** Changing an agent's portrait is independent of its runtime and any active Runs. */
export async function setAgentPortrait(tx: DbTx, caller: Actor, handle: string, portrait: AgentPortrait | null): Promise<void> {
  requireOwner(caller);
  const name = handle.replace(/^@/, "");
  const [updated] = await tx
    .update(actors)
    .set({ avatarSeed: portrait })
    .where(and(actorNamed(name), eq(actors.kind, "agent")))
    .returning({ id: actors.id });
  if (updated === undefined) throw new InvalidRequestError(`No agent is called @${name}.`);
}
