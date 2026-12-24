/**
 * A daemon's word that a Run is alive, and the lease it renews (docs/DESIGN.md §4.2 item 2).
 *
 * A Run at work gives a sign of life every few seconds, and most of the rows ever updated in the database were these
 * renewals (T-1742). So the lease is written ahead: a sign of life leaves it at least as long as it has to be, and only
 * when it is shorter is it written, a fifth longer than that. Until that fifth is used up, the next ones only read.
 */

import { and, eq, inArray, sql } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, type RunStatus } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { runs } from "../db/schema.ts";

/**
 * How often a daemon reports a Run between turns, as `runner:welcome` tells it to. The lease of an idle Run is that
 * much longer, so that one whose daemon loses its connection just before the next report lasts no shorter for it.
 */
export const IDLE_REPORT_MS = 2 * 60_000;

/**
 * How much longer than it has to be a renewed lease is, as a share of the lease: 2 min of its 10. A Run stuck in a turn
 * is ended up to this much later.
 */
const AHEAD = 1 / 5;

export interface SignOfLife {
  /** The Run was `starting`: it is at work from now on. */
  readonly started: boolean;
  readonly status: RunStatus;
  readonly conversationId: string | null;
}

/** Takes a sign of life of the runner's Run: renews its lease when due. Undefined when the runner has no such live Run. */
export async function signOfLife(db: DbPool, runnerId: string, runId: string, now: Date, leaseMs: number): Promise<SignOfLife | undefined> {
  const alive = and(eq(runs.id, runId), eq(runs.runnerId, runnerId), inArray(runs.status, ACTIVE_RUN_STATUSES));
  const [run] = await db
    .select({ status: runs.status, leaseExpiresAt: runs.leaseExpiresAt, conversationId: runs.targetConversationId })
    .from(runs)
    .where(alive);
  if (run === undefined) return undefined;
  const { status, conversationId } = run;
  const started = status === "starting";
  // The lease must not end before this.
  const least = now.getTime() + leaseMs + (status === "idle" ? IDLE_REPORT_MS : 0);
  if (!started && run.leaseExpiresAt !== null && run.leaseExpiresAt.getTime() >= least) return { started, status, conversationId };

  // It may have ended since it was read: the same condition again, so that no Run comes back to life.
  const [renewed] = await db
    .update(runs)
    .set({
      status: sql`CASE WHEN ${runs.status} = 'starting' THEN 'running' ELSE ${runs.status} END`,
      leaseExpiresAt: new Date(least + leaseMs * AHEAD),
      lastEventAt: now,
    })
    .where(alive)
    .returning({ status: runs.status });
  return renewed === undefined ? undefined : { started, status: renewed.status, conversationId };
}
