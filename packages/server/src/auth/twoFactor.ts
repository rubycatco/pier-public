/**
 * Two-factor sign-in for the web page: an authenticator app's codes (totp.ts), with ten
 * single-use recovery codes for when the phone is gone. A person turns it on in Settings;
 * from then on signing the page in takes a code as well as the password or the API token,
 * so knowing one of those is not enough. Agents' and daemons' tokens are not affected:
 * they never sign the page in.
 *
 * Signing in has no state between its two steps: the page sends the password (or token)
 * again with the code, and both are checked again (webLogin.ts). What a sign-in checks it
 * checks under the person's row lock, the same lock a password change, turning two-factor
 * sign-in on or off and the server command take, so it sees one state of all of them: the
 * first factor still the one it verified, the code checked against the secret of that
 * moment and used up (a code's step, or a recovery code) in the same transaction that
 * makes the session.
 *
 * Turning it on or off also raises the person's `email_link_version`: the marks of browsers they signed in with
 * before (knownBrowsers.ts) and the links emailed to them stop working.
 *
 * Losing both the phone and the recovery codes: `pier-server two-factor off <handle>`.
 */

import { createHash, randomBytes } from "node:crypto";

import { and, eq, ne } from "drizzle-orm";

import { actorNamed } from "../actors/handles.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { NEXT_LINK_VERSION } from "./email.ts";
import { hashToken } from "./tokens.ts";
import { base32Decode, base32Encode, generateTotpSecret, isTotpSecret, looksLikeTotpCode, matchTotpStep, otpauthUri } from "./totp.ts";
import { decryptSecret, encryptSecret, type TwoFactorKey } from "./twoFactorKey.ts";
import { startWebSession, type RenewedSignIn, type StartedWebSession } from "./webSessions.ts";

const RECOVERY_CODE_COUNT = 10;
/** 80 bits each: random enough that a plain SHA-256 of it is as safe to store as a token's. */
const RECOVERY_CODE_BYTES = 10;

/** A new recovery code: sixteen base32 characters in four groups, `ABCD-EFGH-JKLM-NPQR`. */
function newRecoveryCode(): string {
  const raw = base32Encode(randomBytes(RECOVERY_CODE_BYTES));
  return raw.match(/.{4}/g)!.join("-");
}

/** What is stored for a recovery code: dashes, spaces and case do not matter when it is typed. */
const recoveryCodeHash = (code: string): string => createHash("sha256").update(code.replace(/[^0-9a-z]/gi, "").toUpperCase()).digest("hex");

function newRecoveryCodes(): { readonly codes: string[]; readonly hashes: string[] } {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  return { codes, hashes: codes.map(recoveryCodeHash) };
}

/** The person's row as a sign-in checks it, locked. */
interface LockedPerson {
  readonly id: string;
  readonly passwordHash: string | null;
  readonly authHash: string | null;
  readonly totpSecret: string | null;
  readonly totpLastStep: number | null;
  readonly recoveryCodeHashes: string[] | null;
}

async function lockPerson(tx: DbTx, actorId: string): Promise<LockedPerson | undefined> {
  const [person] = await tx
    .select({
      id: actors.id,
      passwordHash: actors.passwordHash,
      authHash: actors.authHash,
      totpSecret: actors.totpSecret,
      totpLastStep: actors.totpLastStep,
      recoveryCodeHashes: actors.recoveryCodeHashes,
    })
    .from(actors)
    .where(and(eq(actors.id, actorId), eq(actors.kind, "human")))
    .for("update");
  return person;
}

/**
 * Checks a code, an authenticator code or a recovery code, against the locked person, and uses it
 * up when it is right. "off" when the person has no two-factor sign-in.
 */
async function useSecondFactor(
  tx: DbTx, person: LockedPerson, code: string | undefined, key: TwoFactorKey, now: Date,
): Promise<"off" | "used" | "required" | "wrong"> {
  if (person.totpSecret === null) return "off";
  if (code === undefined || code.trim() === "") return "required";
  if (looksLikeTotpCode(code)) {
    const keyBytes = await key.read();
    const secret = keyBytes === undefined ? undefined : decryptSecret(keyBytes, person.id, person.totpSecret);
    if (secret === undefined) {
      console.error("two-factor: an authenticator code cannot be checked: the key file in the data directory is missing, or is not the one from when two-factor sign-in was turned on. Recovery codes still sign in.");
      return "wrong";
    }
    const bytes = base32Decode(secret);
    const step = bytes === undefined ? undefined : matchTotpStep(bytes, code, now, person.totpLastStep);
    if (step === undefined) return "wrong";
    await tx.update(actors).set({ totpLastStep: step }).where(eq(actors.id, person.id));
    return "used";
  }
  const hash = recoveryCodeHash(code);
  const hashes = person.recoveryCodeHashes ?? [];
  if (!hashes.includes(hash)) return "wrong";
  await tx.update(actors).set({ recoveryCodeHashes: hashes.filter((each) => each !== hash) }).where(eq(actors.id, person.id));
  return "used";
}

/** What signed in the first step, as stored when it was verified. */
export type FirstFactor = { readonly passwordHash: string } | { readonly authHash: string };

export type CheckedSignIn =
  | { readonly kind: "session"; readonly session: StartedWebSession }
  /** The password or token changed since it was verified: it signs nobody in now. */
  | { readonly kind: "changed" }
  | { readonly kind: "second_factor_required" }
  | { readonly kind: "wrong_code" };

/**
 * Starts a session for a person whose password or token was verified, when that is still their
 * password or token and, if they have two-factor sign-in, the code is right; the code is then used up.
 */
export async function startCheckedSession(
  db: DbPool,
  input: { readonly actorId: string; readonly firstFactor: FirstFactor; readonly code: string | undefined; readonly key: TwoFactorKey; readonly renewed?: RenewedSignIn | undefined },
  now = new Date(),
): Promise<CheckedSignIn> {
  return db.transaction(async (tx) => {
    const person = await lockPerson(tx, input.actorId);
    if (person === undefined) return { kind: "changed" };
    const same = "passwordHash" in input.firstFactor ? person.passwordHash === input.firstFactor.passwordHash : person.authHash === input.firstFactor.authHash;
    if (!same) return { kind: "changed" };
    const second = await useSecondFactor(tx, person, input.code, input.key, now);
    if (second === "required") return { kind: "second_factor_required" };
    if (second === "wrong") return { kind: "wrong_code" };
    return { kind: "session", session: await startWebSession(tx, input.actorId, now, input.renewed) };
  });
}

/** True when the person has two-factor sign-in on. */
export async function hasTwoFactor(db: DbPool | DbTx, actorId: string): Promise<boolean> {
  const [person] = await db.select({ totpSecret: actors.totpSecret }).from(actors).where(eq(actors.id, actorId));
  return person?.totpSecret !== null && person?.totpSecret !== undefined;
}

/** How many recovery codes the person has left, or null when two-factor sign-in is off. */
export async function recoveryCodesLeft(db: DbPool, actorId: string): Promise<number | null> {
  const [person] = await db.select({ hashes: actors.recoveryCodeHashes }).from(actors).where(eq(actors.id, actorId));
  return person?.hashes?.length ?? null;
}

/** A new secret to scan, not stored: turning two-factor sign-in on sends it back with a code from it. */
export function setUpSecret(handle: string, host: string): { readonly secret: string; readonly otpauth_uri: string } {
  const secret = generateTotpSecret();
  return { secret, otpauth_uri: otpauthUri("Pier", `${handle}@${host}`, secret) };
}

/** How a change to two-factor sign-in went: `failed` counts against the sign-in limits, `refused` does not. */
export type TwoFactorChange<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failed: boolean; readonly message: string };

const failed = (message: string): TwoFactorChange<never> => ({ ok: false, failed: true, message });
const refused = (message: string): TwoFactorChange<never> => ({ ok: false, failed: false, message });

/**
 * Turns two-factor sign-in on: the secret from `setUpSecret`, a code from it to show the app has it,
 * and the person's password or API token, checked again here, so that a browser left signed in is
 * not enough to bind someone else's phone. Signs out every other browser of the person, since those
 * signed in with one factor. Returns the recovery codes, shown this once.
 */
export async function turnOnTwoFactor(
  db: DbPool,
  input: {
    readonly actorId: string;
    readonly currentSessionHash: string;
    readonly secret: string;
    readonly code: string;
    /** The password's hash as verified (`verifyPassword`), or the token given. */
    readonly firstFactor: { readonly passwordHash: string } | { readonly token: string };
    readonly key: TwoFactorKey;
  },
  now = new Date(),
): Promise<TwoFactorChange<string[]>> {
  if (!isTotpSecret(input.secret)) return refused("Set up two-factor sign-in again: that secret is not one this server made.");
  const keyBytes = await input.key.readOrCreate();
  return db.transaction(async (tx): Promise<TwoFactorChange<string[]>> => {
    const person = await lockPerson(tx, input.actorId);
    if (person === undefined) return refused("Only a person signs in with two factors.");
    const first = input.firstFactor;
    const confirmed = "passwordHash" in first ? person.passwordHash === first.passwordHash : person.authHash === hashToken(first.token);
    if (!confirmed) return failed("passwordHash" in first ? "Wrong password." : "That is not your API token.");
    if (person.totpSecret !== null) return refused("Two-factor sign-in is already on.");
    const step = matchTotpStep(base32Decode(input.secret)!, input.code, now, null);
    if (step === undefined) return refused("That code is not right. Check the time on your phone, then type the code the app shows now.");
    const { codes, hashes } = newRecoveryCodes();
    await tx
      .update(actors)
      .set({ totpSecret: encryptSecret(keyBytes, person.id, input.secret), totpLastStep: step, recoveryCodeHashes: hashes, ...NEXT_LINK_VERSION })
      .where(eq(actors.id, person.id));
    await tx.delete(webSessions).where(and(eq(webSessions.actorId, person.id), ne(webSessions.tokenHash, input.currentSessionHash)));
    return { ok: true, value: codes };
  });
}

/** Checks the person's current second factor, then changes their two-factor sign-in with `change`. */
async function withSecondFactor<T>(
  db: DbPool, actorId: string, code: string, key: TwoFactorKey, now: Date, change: (tx: DbTx, person: LockedPerson) => Promise<T>,
): Promise<TwoFactorChange<T>> {
  return db.transaction(async (tx): Promise<TwoFactorChange<T>> => {
    const person = await lockPerson(tx, actorId);
    if (person === undefined) return refused("Only a person signs in with two factors.");
    const second = await useSecondFactor(tx, person, code, key, now);
    if (second === "off") return refused("Two-factor sign-in is off.");
    if (second !== "used") return failed("That code is not right. Type the code your app shows now, or a recovery code.");
    return { ok: true, value: await change(tx, person) };
  });
}

/** Replaces the person's recovery codes with ten new ones, after a code. */
export async function replaceRecoveryCodes(db: DbPool, actorId: string, code: string, key: TwoFactorKey, now = new Date()): Promise<TwoFactorChange<string[]>> {
  return withSecondFactor(db, actorId, code, key, now, async (tx, person) => {
    const { codes, hashes } = newRecoveryCodes();
    await tx.update(actors).set({ recoveryCodeHashes: hashes }).where(eq(actors.id, person.id));
    return codes;
  });
}

const OFF = { totpSecret: null, totpLastStep: null, recoveryCodeHashes: null, ...NEXT_LINK_VERSION } as const;

/** Turns the person's two-factor sign-in off, after a code. */
export async function turnOffTwoFactor(db: DbPool, actorId: string, code: string, key: TwoFactorKey, now = new Date()): Promise<TwoFactorChange<true>> {
  return withSecondFactor(db, actorId, code, key, now, async (tx, person) => {
    await tx.update(actors).set(OFF).where(eq(actors.id, person.id));
    return true as const;
  });
}

/**
 * `pier-server two-factor off <handle>`: for whoever runs the server, when the person has lost both
 * their phone and their recovery codes. True when it was on.
 */
export async function turnOffTwoFactorByHandle(tx: DbTx, handle: string): Promise<boolean> {
  const name = handle.replace(/^@/, "").toLowerCase();
  const [person] = await tx.select({ id: actors.id, totpSecret: actors.totpSecret }).from(actors)
    .where(and(actorNamed(name), eq(actors.kind, "human"))).for("update");
  if (person === undefined) throw new InvalidRequestError(`No person has the handle @${name}.`);
  if (person.totpSecret === null) return false;
  await tx.update(actors).set(OFF).where(eq(actors.id, person.id));
  return true;
}
