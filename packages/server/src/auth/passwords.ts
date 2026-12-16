/**
 * Passwords for the web page. Unlike API tokens they are chosen by people, so
 * they get a slow hash: scrypt, which Node ships, with a random salt each.
 * Stored as `scrypt$N$r$p$salt$hash`, so the cost can be raised later and old
 * hashes still check.
 */

import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { actorNamed } from "../actors/handles.ts";

const COST = { N: 2 ** 15, r: 8, p: 1 } as const;
const KEY_BYTES = 32;
/** A password longer than this is refused rather than hashed: nobody types it, and it costs. */
export const MAX_PASSWORD_LENGTH = 1_000;
export const MIN_PASSWORD_LENGTH = 8;

const derive = (password: string, salt: Buffer, cost: { N: number; r: number; p: number }): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options: ScryptOptions = { ...cost, maxmem: 256 * cost.N * cost.r };
    scrypt(password.normalize("NFC"), salt, KEY_BYTES, options, (error, key) => (error === null ? resolve(key) : reject(error)));
  });

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** True when the password is the one the hash was made from. A hash in another shape matches nothing. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (password.length > MAX_PASSWORD_LENGTH) return false;
  const [scheme, n, r, p, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || salt === undefined || key === undefined) return false;
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  if (![cost.N, cost.r, cost.p].every(Number.isSafeInteger)) return false;
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), cost);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Gives the person with this handle a new password for the web page, and signs out every browser they were signed in on.
 * Links already emailed to them stop working (auth/emailLinks.ts).
 */
export async function setPassword(tx: DbTx, handle: string, password: string): Promise<void> {
  if ([...password].length < MIN_PASSWORD_LENGTH) throw new InvalidRequestError(`A password has at least ${MIN_PASSWORD_LENGTH} characters.`);
  if (password.length > MAX_PASSWORD_LENGTH) throw new InvalidRequestError(`A password has at most ${MAX_PASSWORD_LENGTH} characters.`);
  const [person] = await tx
    .update(actors)
    .set({ passwordHash: await hashPassword(password), emailLinkVersion: sql`${actors.emailLinkVersion} + 1` })
    .where(and(actorNamed(handle.replace(/^@/, "").toLowerCase()), eq(actors.kind, "human")))
    .returning({ id: actors.id });
  if (person === undefined) throw new InvalidRequestError(`No person has the handle @${handle.replace(/^@/, "")}. Agents sign in with tokens only.`);
  await tx.delete(webSessions).where(eq(webSessions.actorId, person.id));
}
