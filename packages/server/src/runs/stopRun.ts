/**
 * A person stops a Run: the emergency stop of the web page's Runs panel and of
 * `pier runs stop` (docs/DESIGN.md §1.1, Step 4).
 *
 * The Run ends at once, as `stopped`; its daemon is then told to clean up its
 * processes. What the Run had been given counts as delivered, so the next pass
 * does not wake the agent again for the same messages: a stop would otherwise
 * be undone within seconds. Anything said after the stop wakes the agent as
 * usual.
 */

import { and, eq, inArray } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES } from "@pier/shared/protocol";

import { canManageRunner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { runners, runs } from "../db/schema.ts";
import { ForbiddenError, RunNotFoundError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { acknowledgeDeliveries, endRun, type EndedRun } from "./runLifecycle.ts";

export async function stopRunAsked(tx: DbTx, actor: Actor, runId: string, now = new Date()): Promise<EndedRun> {
  if (actor.kind !== "human") throw new ForbiddenError("Only a person can stop a Run.");
  if (!isUuid(runId)) throw new RunNotFoundError(runId);
  const [run] = await tx
    .select({ runnerOwnerId: runners.ownerActorId })
    .from(runs)
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .where(and(eq(runs.id, runId.toLowerCase()), inArray(runs.status, ACTIVE_RUN_STATUSES)));
  if (run === undefined) throw new RunNotFoundError(runId);
  // The machine's owner, and whoever runs the workspace.
  if (!canManageRunner(actor, run.runnerOwnerId)) {
    throw new ForbiddenError("Only the owner of the machine it runs on, or an admin, can stop this Run.");
  }

  const ended = await endRun(tx, runId.toLowerCase(), "stopped", now);
  if (ended === undefined) throw new RunNotFoundError(runId);
  await acknowledgeDeliveries(tx, ended.agentId, ended.pending, { markRead: false });
  return ended;
}
