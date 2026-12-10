/**
 * Adding a computer without carrying a token to it, as `gh auth login` does:
 * `pier daemon login` asks for a pairing and shows its person a code; an owner
 * enters the code in the web page, which adds the runner; the daemon, asking
 * all the while with the secret only it holds, then gets the runner's token.
 *
 * Starting and claiming a pairing are open to anyone (`/pair/*`, http/app.ts), as
 * a daemon has nothing to sign in with yet. Neither gives anything away without
 * an owner's approval, and only so many pairings may wait at once.
 */

import { randomBytes, randomInt } from "node:crypto";

import { and, count, eq, gt, isNull, lt, sql } from "drizzle-orm";

import type { ApprovePairingResponse, PairingClaimResponse, PairingResponse, PairingStartResponse } from "@pier/shared/protocol";

import { requireOwner } from "./permissions.ts";
import { createRunner } from "../admin.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { runnerPairings, runners } from "../db/schema.ts";
import { PairingNotFoundError } from "../errors.ts";
import { generateToken, hashToken, type Actor } from "./tokens.ts";

/** How long a code may be entered, and then how long its daemon has to collect the token. */
export const PAIRING_MINUTES = 10;
/** Pairings that may wait for approval at once, across everyone. */
export const MAX_OPEN_PAIRINGS = 10;

/** No 0/O, 1/I: a code is read off one screen and typed into another. 32 letters, 8 of them: 40 bits. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_MACHINE_LENGTH = 64;

const minutesFrom = (now: Date, minutes: number): Date => new Date(now.getTime() + minutes * 60_000);

/** `ABCD-EFGH`, typed in any case, with or without the dash. */
export function normalizeCode(code: string): string {
  const letters = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}

function newCode(): string {
  const letters = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  return normalizeCode(letters);
}

/** A computer asks to be added. Refused while too many are waiting. */
export async function startPairing(db: DbPool, machine: string, now: Date = new Date()): Promise<PairingStartResponse | undefined> {
  return db.transaction(async (tx) => {
    // One at a time, so that the count below holds until this one is in.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('runner_pairings'))`);
    await tx.delete(runnerPairings).where(lt(runnerPairings.expiresAt, now));
    const [open] = await tx
      .select({ n: count() })
      .from(runnerPairings)
      .where(and(isNull(runnerPairings.approvedBy), gt(runnerPairings.expiresAt, now)));
    if ((open?.n ?? 0) >= MAX_OPEN_PAIRINGS) return undefined;

    const code = newCode();
    const secret = randomBytes(32).toString("base64url");
    const expiresAt = minutesFrom(now, PAIRING_MINUTES);
    const [row] = await tx
      .insert(runnerPairings)
      .values({ codeHash: hashToken(code), secretHash: hashToken(secret), machine: machine.slice(0, MAX_MACHINE_LENGTH), expiresAt })
      .returning({ id: runnerPairings.id });
    if (row === undefined) throw new Error("Creating the pairing returned no row");
    return { pairing_id: row.id, secret, code, expires_at: expiresAt.toISOString() };
  });
}

/** The computer waiting with this code, for an owner to see before approving it. */
export async function findPairing(db: DbPool, actor: Actor, code: string, now: Date = new Date()): Promise<PairingResponse> {
  requireOwner(actor);
  const [pairing] = await db
    .select({ machine: runnerPairings.machine })
    .from(runnerPairings)
    .where(waitingWith(code, now));
  if (pairing === undefined) throw notWaiting();
  return pairing;
}

/** An owner approves the computer waiting with this code: it becomes the runner `name`, theirs. */
export async function approvePairing(
  tx: DbTx,
  actor: Actor,
  options: { readonly code: string; readonly name: string },
  now: Date = new Date(),
): Promise<ApprovePairingResponse> {
  requireOwner(actor);
  const [pairing] = await tx
    .select({ id: runnerPairings.id, machine: runnerPairings.machine })
    .from(runnerPairings)
    .where(waitingWith(options.code, now))
    .for("update");
  if (pairing === undefined) throw notWaiting();
  // The token made here is never shown: the daemon is given a new one when it collects it.
  const runner = await createRunner(tx, actor, { name: options.name });
  await tx
    .update(runnerPairings)
    .set({ approvedBy: actor.id, runnerId: runner.id, expiresAt: minutesFrom(now, PAIRING_MINUTES) })
    .where(eq(runnerPairings.id, pairing.id));
  return { machine: pairing.machine, runner: runner.name };
}

/** The daemon asks whether it was approved; the first time it was, it gets its runner's token. */
export async function claimPairing(
  db: DbPool,
  options: { readonly pairingId: string; readonly secret: string },
  now: Date = new Date(),
): Promise<PairingClaimResponse | undefined> {
  return db.transaction(async (tx) => {
    const [pairing] = await tx
      .select({
        id: runnerPairings.id,
        approved: runnerPairings.approvedBy,
        runnerId: runnerPairings.runnerId,
        claimedAt: runnerPairings.claimedAt,
        expiresAt: runnerPairings.expiresAt,
      })
      .from(runnerPairings)
      .where(and(eq(runnerPairings.id, options.pairingId), eq(runnerPairings.secretHash, hashToken(options.secret))))
      .for("update");
    if (pairing === undefined || pairing.claimedAt !== null || pairing.expiresAt <= now) return undefined;
    if (pairing.approved === null || pairing.runnerId === null) return { status: "waiting" };

    const token = generateToken("pier_rnr");
    const [runner] = await tx
      .update(runners)
      .set({ tokenHash: hashToken(token) })
      .where(eq(runners.id, pairing.runnerId))
      .returning({ name: runners.name });
    if (runner === undefined) return undefined;
    await tx.update(runnerPairings).set({ claimedAt: now }).where(eq(runnerPairings.id, pairing.id));
    return { status: "approved", runner_name: runner.name, runner_token: token };
  });
}

function waitingWith(code: string, now: Date) {
  return and(
    eq(runnerPairings.codeHash, hashToken(normalizeCode(code))),
    isNull(runnerPairings.approvedBy),
    gt(runnerPairings.expiresAt, now),
  );
}

const notWaiting = (): PairingNotFoundError =>
  new PairingNotFoundError(`No computer is waiting with that code. Codes last ${PAIRING_MINUTES} minutes: run pier daemon login again for a new one.`);
