import { createHash, randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, runners, runs } from "../db/schema.ts";
import { RunFencedError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { isLive } from "../runs/liveRun.ts";

/** Who a request acts as. */
export type Actor = Pick<typeof actors.$inferSelect, "id" | "kind" | "handle" | "role"> & {
  /** Custom deterministic avatar seed; null when using the handle default. Present on authenticated requests. */
  readonly avatarSeed?: string | null;
  /** Present when a daemon made the request for one of its Runs; the actor is then that Run's agent. */
  readonly run?: { readonly id: string; readonly runnerId: string };
  /** True only when authenticated through the browser's two-half web session (`actorOfSession`). */
  readonly webSession?: boolean;
};

/** `usr` tokens authenticate an actor's API requests, `rnr` tokens a runner's daemon connection, `ses` tokens a signed-in browser. */
export type TokenPrefix = "pier_usr" | "pier_rnr" | "pier_ses" | "pier_sky";

/** A new random token: 256 bits, shown to its owner once and never stored. */
export function generateToken(prefix: TokenPrefix): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

/**
 * What is stored in place of a token. Tokens are random and long, so a plain
 * SHA-256 is enough and lets a request be authenticated by one indexed lookup.
 * A slow password hash would add nothing here; passwords get one (`passwords.ts`).
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Gives the actor a new API token, replacing any earlier one. */
export async function issueActorToken(tx: DbTx, actorId: string): Promise<string> {
  const token = generateToken("pier_usr");
  await tx
    .update(actors)
    .set({ authHash: hashToken(token) })
    .where(eq(actors.id, actorId));
  return token;
}

/**
 * Who a request acts as, if its credentials are good.
 *
 * - An actor's API token alone: that actor.
 * - A runner token together with the id of a Run on that runner: the Run's agent.
 *   The agent's process never holds the runner token; the daemon's loopback proxy
 *   adds it. Throws `RunFencedError` when that Run is no longer live.
 */
export async function authenticate(
  db: DbPool,
  authorization: string | undefined,
  runId: string | undefined,
): Promise<Actor | undefined> {
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
  if (token === undefined) return undefined;

  if (runId === undefined) {
    const [actor] = await db
      .select({ id: actors.id, kind: actors.kind, handle: actors.handle, role: actors.role, avatarSeed: actors.avatarSeed })
      .from(actors)
      .where(eq(actors.authHash, hashToken(token)));
    return actor;
  }

  if (!isUuid(runId)) return undefined;
  const [run] = await db
    .select({
      id: actors.id,
      kind: actors.kind,
      handle: actors.handle,
      role: actors.role,
      avatarSeed: actors.avatarSeed,
      // As stored, not as sent: Runs are compared and locked in order by this id.
      runId: runs.id,
      runnerId: runs.runnerId,
      status: runs.status,
    })
    .from(runs)
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(and(eq(runs.id, runId), eq(runners.tokenHash, hashToken(token))));
  if (run === undefined) return undefined;
  if (!isLive(run.status)) throw new RunFencedError(run.runId);
  return {
    id: run.id,
    kind: run.kind,
    handle: run.handle,
    role: run.role,
    avatarSeed: run.avatarSeed,
    run: { id: run.runId, runnerId: run.runnerId },
  };
}

/** The runner whose daemon holds this token, as sent in an `Authorization` header. */
export async function authenticateRunner(db: DbPool, authorization: string | undefined): Promise<string | undefined> {
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
  if (token === undefined) return undefined;
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.tokenHash, hashToken(token)));
  return runner?.id;
}
