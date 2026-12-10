/**
 * Pausing a runner: the server gives it no new work until the pause is lifted, whether or not its daemon is
 * connected, across its reconnects and the server's restarts. A daemon's upgrade (`pier daemon upgrade`) pauses
 * its runner while the old version finishes what it has, and lifts the pause once the new one has said what it
 * is; an owner may pause one too, and may lift any pause, such as one an upgrade left behind when it died.
 *
 * A runner has one pause at a time. Whoever lifts it names it, so an upgrade that gives up never lifts a pause
 * an owner set, nor another upgrade's.
 *
 * The orchestrator applies a pause between the frames it sends (`Orchestrator.pauseRunner`), so the daemon learns
 * of it after everything it was given before; this module only keeps it.
 */

import { randomUUID } from "node:crypto";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { LEGACY_RUNNER_PROTOCOLS, RUNNER_PROTOCOLS, type RunnerPauseDto } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { runners } from "../db/schema.ts";

type Db = DbPool | DbTx;

/** What a request to pause came to: paused now (or already, by the same pause), or paused by another. */
export type PauseOutcome =
  | { readonly kind: "paused"; readonly pause: RunnerPauseDto }
  | { readonly kind: "paused_by_another"; readonly pause: RunnerPauseDto }
  | { readonly kind: "no_runner" };

/** What a request to lift a pause came to. */
export type LiftOutcome =
  | { readonly kind: "lifted" }
  /** There was none to lift: the request is done as asked. */
  | { readonly kind: "not_paused" }
  | { readonly kind: "paused_by_another"; readonly pause: RunnerPauseDto }
  | { readonly kind: "no_runner" };

interface PauseColumns {
  readonly pauseId: string | null;
  readonly pauseBy: RunnerPauseDto["by"] | null;
  readonly pauseReason: string | null;
  readonly pausedAt: Date | null;
}

export const pauseColumns = {
  pauseId: runners.pauseId,
  pauseBy: runners.pauseBy,
  pauseReason: runners.pauseReason,
  pausedAt: runners.pausedAt,
} as const;

export function pauseOf(row: PauseColumns): RunnerPauseDto | undefined {
  if (row.pauseId === null || row.pauseBy === null || row.pausedAt === null) return undefined;
  return { id: row.pauseId, by: row.pauseBy, reason: row.pauseReason ?? "", since: row.pausedAt.toISOString() };
}

export async function readPause(db: Db, runnerId: string): Promise<RunnerPauseDto | undefined | null> {
  const [row] = await db.select(pauseColumns).from(runners).where(eq(runners.id, runnerId));
  return row === undefined ? null : pauseOf(row);
}

/** Pauses the runner, unless another pause holds it. Asking again for the same pause changes nothing. */
export async function setPause(
  db: Db,
  runnerId: string,
  wanted: { readonly id: string; readonly by: RunnerPauseDto["by"]; readonly reason: string },
  now: Date,
): Promise<PauseOutcome> {
  const [set] = await db
    .update(runners)
    .set({ pauseId: wanted.id, pauseBy: wanted.by, pauseReason: wanted.reason, pausedAt: now })
    .where(and(eq(runners.id, runnerId), isNull(runners.pauseId)))
    .returning(pauseColumns);
  const created = set === undefined ? undefined : pauseOf(set);
  if (created !== undefined) return { kind: "paused", pause: created };
  const held = await readPause(db, runnerId);
  if (held === null) return { kind: "no_runner" };
  if (held === undefined) return setPause(db, runnerId, wanted, now);
  return held.id === wanted.id && held.by === wanted.by ? { kind: "paused", pause: held } : { kind: "paused_by_another", pause: held };
}

/** A pause set or lifted in a transaction, for the orchestrator to apply once it has committed. */
export type PauseChange =
  | { readonly runnerId: string; readonly kind: "paused"; readonly pause: RunnerPauseDto }
  | { readonly runnerId: string; readonly kind: "lifted" };

/** Which pause a request lifts: the one named, set by whom it says (a daemon lifts only its own), or any (an owner). */
export type PauseToLift = { readonly id: string; readonly by: RunnerPauseDto["by"] } | "any";

/** Lifts the runner's pause, if it is the one asked for. */
export async function liftPause(db: Db, runnerId: string, which: PauseToLift): Promise<LiftOutcome> {
  const [lifted] = await db
    .update(runners)
    .set({ pauseId: null, pauseBy: null, pauseReason: null, pausedAt: null })
    .where(
      and(
        eq(runners.id, runnerId),
        isNotNull(runners.pauseId),
        which === "any" ? undefined : and(eq(runners.pauseId, which.id), eq(runners.pauseBy, which.by)),
      ),
    )
    .returning({ id: runners.id });
  if (lifted !== undefined) return { kind: "lifted" };
  const held = await readPause(db, runnerId);
  if (held === null) return { kind: "no_runner" };
  if (held === undefined) return { kind: "not_paused" };
  return { kind: "paused_by_another", pause: held };
}

/** The protocol versions a daemon speaks, from what it said in `runner:ready`. */
export const protocolsOf = (said: readonly number[] | undefined | null): readonly number[] => said ?? LEGACY_RUNNER_PROTOCOLS;

/** Whether this server and a daemon that speaks these versions work together. */
export const speaksWith = (protocols: readonly number[]): boolean => protocols.some((version) => RUNNER_PROTOCOLS.includes(version));

type PauseControl = Pick<Orchestrator, "pauseRunner" | "resumeRunner">;

function ownerControl(pauses: PauseControl | undefined, actor: Actor, runnerId: string): PauseControl {
  requireOwner(actor);
  if (pauses === undefined) throw new RunnerUnavailableError("This server pauses no computers.");
  if (!isUuid(runnerId)) throw new RunnerNotFoundError("No such computer.");
  return pauses;
}

export function pauseAsOwner(pauses: PauseControl | undefined, actor: Actor, runnerId: string, reason?: string): Promise<PauseOutcome> {
  return ownerControl(pauses, actor, runnerId).pauseRunner(runnerId.toLowerCase(), {
    id: `owner-${randomUUID()}`, by: "owner", reason: reason ?? `Paused by @${actor.handle}`,
  });
}

export function resumeAsOwner(pauses: PauseControl | undefined, actor: Actor, runnerId: string): Promise<LiftOutcome> {
  return ownerControl(pauses, actor, runnerId).resumeRunner(runnerId.toLowerCase(), "any");
}
