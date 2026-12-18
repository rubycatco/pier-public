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

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { ForbiddenError, RunNotFoundError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { acknowledgeDeliveries, endRun, type EndedRun } from "./runLifecycle.ts";

export async function stopRunAsked(tx: DbTx, actor: Actor, runId: string, now = new Date()): Promise<EndedRun> {
  // The person Pier serves, whichever machine the Run is on: never an agent.
  if (!isOwner(actor)) throw new ForbiddenError("Only the owner can stop a Run. To have one stopped, ask the owner: pier manual owner says how.");
  if (!isUuid(runId)) throw new RunNotFoundError(runId);
  const [run] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId.toLowerCase()), inArray(runs.status, ACTIVE_RUN_STATUSES)));
  if (run === undefined) throw new RunNotFoundError(runId);

  const ended = await endRun(tx, runId.toLowerCase(), "stopped", now);
  if (ended === undefined) throw new RunNotFoundError(runId);
  await acknowledgeDeliveries(tx, ended.agentId, ended.pending, { markRead: false, runId: ended.id });
  return ended;
}
