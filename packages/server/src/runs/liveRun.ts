import { eq, sql } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, type ActiveRunStatus, type ActorKind, type RunStatus } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, runs } from "../db/schema.ts";
import { RunFencedError } from "../errors.ts";
import { withActiveTarget } from "./activeTarget.ts";

/** A live Run has a runtime process; an `idle` one is waiting for its next delivery. */
export function isLive(status: RunStatus): status is ActiveRunStatus {
  return (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

/**
 * The runtime a Run uses, with `runs` and `actors` in scope: the one it was started with, whatever its agent is set to
 * since. Its agent's, for a Run from before that was kept.
 */
export const runtimeOfRun = sql<string | null>`coalesce(${runs.runtime}, ${actors.runtime})`;

/** The model it was started with, likewise; null for one left to the runtime. Its agent's, for a Run from before that was kept. */
export const modelOfRun = sql<string | null>`CASE WHEN ${runs.askedByTask} IS NULL THEN ${actors.model} ELSE ${runs.askedModel} END`;

/**
 * Whether a turn began in the Run, as was noted when it did (`turn_began`). Only a Run from before that was kept tells it by what
 * it left when a turn ended: tokens spent, or a session that is new. One that goes on in a session has its id from the start,
 * also when it did nothing.
 */
export const turnBeganInRun = sql<boolean>`coalesce(${runs.turnBegan}, ${runs.outputTokens} > 0 OR (${runs.runtimeSessionId} IS NOT NULL AND ${runs.sessionStart} IS DISTINCT FROM 'resumed'))`;

/**
 * Refuses to go on unless the Run is live, and keeps it from being ended until
 * this transaction finishes: ending a Run updates its row, which waits for the
 * share lock taken here. Every write made for a Run goes through this, so an
 * ended Run can never have a write land after its end.
 */
export async function holdRunLive(
  tx: DbTx,
  runId: string,
): Promise<{ readonly wakeDepth: number; readonly targetConversationId: string; readonly taskId: string | null }> {
  const [run] = await tx
    .select({ status: runs.status, wakeDepth: runs.wakeDepth, targetConversationId: runs.targetConversationId, taskId: runs.taskId })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("share");
  if (run === undefined || !isLive(run.status)) throw new RunFencedError(runId);
  return withActiveTarget(run);
}

/**
 * How deep in a chain of agents waking agents what the actor writes now is:
 * a person starts a chain over, and what a Run writes is one hop further than
 * what woke it (docs/DESIGN.md §4.5).
 */
export const wakeDepthOf = (actor: { readonly kind: ActorKind }, run: { readonly wakeDepth: number } | undefined): number =>
  actor.kind === "human" ? 0 : (run?.wakeDepth ?? 0) + 1;
