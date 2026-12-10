import { eq } from "drizzle-orm";

import type { MeResponse, UpdateMeBody } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { ForbiddenError } from "../errors.ts";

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
