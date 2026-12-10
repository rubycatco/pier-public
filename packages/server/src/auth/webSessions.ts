/**
 * Signed-in browsers. A person signs the page in
 * with their password or their API token, and gets a sign-in of two random
 * halves: a cookie, HttpOnly, so no script on the page can read it, and
 * SameSite=Strict; and a key the page keeps in its own storage and sends in a
 * header. Only the SHA-256 of the two together is stored.
 *
 * A browser sends a cookie to every port of its host, so another program on
 * this machine gets the cookie when its own page is opened; the key, kept per
 * origin, it never sees, and the cookie alone signs in nobody.
 *
 * A cookie is sent by the browser whoever asks it to, so a request that a
 * cookie authenticates must also come from this server's own page: changes
 * and WebSocket upgrades are refused unless their `Origin` is this server's.
 * SameSite alone does not cover it, because another program on a different
 * port of the same host is the same site.
 */

import { and, eq, gt, lt } from "drizzle-orm";

import { SESSION_COOKIE } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import { generateToken, hashToken, type Actor } from "./tokens.ts";

/** How long a sign-in lasts. */
export const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1_000;

/** The two halves of a sign-in: the cookie's and the page's. */
export interface WebSession {
  readonly cookie: string;
  readonly key: string;
}

export const sessionHash = ({ cookie, key }: WebSession): string => hashToken(`${cookie}:${key}`);

/** Starts a session for the actor and returns its two halves. Expired sessions of anyone are dropped on the way. */
export async function startWebSession(tx: DbTx, actorId: string, now = new Date()): Promise<WebSession> {
  const session = { cookie: generateToken("pier_ses"), key: generateToken("pier_sky") };
  await tx.delete(webSessions).where(lt(webSessions.expiresAt, now));
  await tx.insert(webSessions).values({ actorId, tokenHash: sessionHash(session), expiresAt: new Date(now.getTime() + SESSION_MS) });
  return session;
}

/**
 * Starts a session for a person who signed in with the password whose hash is
 * `verifiedHash`, unless that password has changed since it was checked.
 * Locks the person's row, so a password change, which deletes their sessions,
 * comes wholly before or wholly after: it never misses the session made here.
 * Undefined when the password changed.
 */
export async function startPasswordSession(db: DbPool, actorId: string, verifiedHash: string): Promise<WebSession | undefined> {
  return db.transaction(async (tx) => {
    const [person] = await tx.select({ passwordHash: actors.passwordHash }).from(actors).where(eq(actors.id, actorId)).for("update");
    return person?.passwordHash === verifiedHash ? startWebSession(tx, actorId) : undefined;
  });
}

export async function endWebSession(db: DbPool, session: WebSession): Promise<void> {
  await db.delete(webSessions).where(eq(webSessions.tokenHash, sessionHash(session)));
}

/** The person a sign-in belongs to, while it lasts: both halves, or nobody. */
export async function actorOfSession(db: DbPool, cookie: string | undefined, key: string | undefined): Promise<Actor | undefined> {
  if (cookie === undefined || cookie === "" || key === undefined || key === "") return undefined;
  const [actor] = await db
    .select({ id: actors.id, kind: actors.kind, handle: actors.handle, role: actors.role, avatarSeed: actors.avatarSeed })
    .from(webSessions)
    .innerJoin(actors, eq(actors.id, webSessions.actorId))
    .where(and(eq(webSessions.tokenHash, sessionHash({ cookie, key })), gt(webSessions.expiresAt, new Date())));
  return actor === undefined ? undefined : { ...actor, webSession: true };
}

/** The session cookie's value in a `Cookie` header, as a WebSocket upgrade request carries it. */
export function sessionCookieOf(header: string | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === SESSION_COOKIE) return part.slice(at + 1).trim();
  }
  return undefined;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether the server answers to this name: a loopback name, or one listed in
 * `PIER_ALLOWED_HOSTS` (comma-separated host names, for a server behind a proxy
 * on its own domain). Without it, a page whose name was rebound to 127.0.0.1
 * would send a `Host` and an `Origin` that agree, both its own.
 */
export function isTrustedHost(host: string, allowed = process.env.PIER_ALLOWED_HOSTS ?? ""): boolean {
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  return LOOPBACK.has(name) || allowed.split(",").some((entry) => entry.trim().toLowerCase() === name);
}

/** True when `Origin` names the host the request was sent to, and that host is this server's: it came from this server's own page. */
export function isOwnOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || host === undefined || !isTrustedHost(host)) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
