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

import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { Context } from "hono";

import { SESSION_COOKIE } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, pushSubscriptions, webSessions } from "../db/schema.ts";
import { activeSubscription, installedIn } from "../push/subscriptions.ts";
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

/**
 * This device's sign-in, still valid, that a new sign-in replaces, and the installation whose
 * notifications it keeps: signing in again before the old sign-in ends keeps them on.
 */
export interface RenewedSignIn {
  readonly previous: WebSession;
  readonly installation: string;
}

/** A new sign-in, and whether it kept the notifications of the installation it renewed. */
export interface StartedWebSession extends WebSession {
  readonly pushKept: boolean;
}

/**
 * Moves one installation's live subscription from the person's still valid previous sign-in on this
 * device to the new one. Only that installation: up to four can share a sign-in (DESIGN §4.7), and the
 * others are other installations' to renew. The previous sign-in itself stays until it ends, so its
 * requests still in flight are not refused.
 */
async function keepPushOf(tx: DbTx, actorId: string, sessionId: string, renewed: RenewedSignIn): Promise<boolean> {
  // The same order as the push settings route: the sign-in's row, then the person's push lock, under which
  // `subscribe` counts and replaces this person's subscriptions.
  const [previous] = await tx.select({ id: webSessions.id }).from(webSessions)
    .where(and(eq(webSessions.tokenHash, sessionHash(renewed.previous)), eq(webSessions.actorId, actorId), gt(webSessions.expiresAt, sql`now()`)))
    .for("update");
  if (!previous) return false;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push:${actorId}`}, 0))`);
  const moved = await tx.update(pushSubscriptions).set({ sessionId })
    .where(and(installedIn(previous.id, renewed.installation), activeSubscription())).returning({ id: pushSubscriptions.id });
  return moved.length > 0;
}

/**
 * Starts a session for the actor and returns its two halves. Expired sessions of anyone are dropped on the way.
 * With `renewed`, the installation's notifications move over when that sign-in is the same person's and still valid.
 */
export async function startWebSession(tx: DbTx, actorId: string, now = new Date(), renewed?: RenewedSignIn): Promise<StartedWebSession> {
  const session = { cookie: generateToken("pier_ses"), key: generateToken("pier_sky") };
  await tx.delete(webSessions).where(lt(webSessions.expiresAt, now));
  const [started] = await tx.insert(webSessions)
    .values({ actorId, tokenHash: sessionHash(session), expiresAt: new Date(now.getTime() + SESSION_MS) }).returning({ id: webSessions.id });
  const pushKept = renewed === undefined ? false : await keepPushOf(tx, actorId, started!.id, renewed);
  return { ...session, pushKept };
}

export async function endWebSession(db: DbPool, session: WebSession): Promise<void> {
  await db.delete(webSessions).where(eq(webSessions.tokenHash, sessionHash(session)));
}

/** The person a sign-in belongs to, while it lasts: both halves, or nobody. */
export async function actorOfSession(db: DbPool, cookie: string | undefined, key: string | undefined): Promise<Actor | undefined> {
  if (cookie === undefined || cookie === "" || key === undefined || key === "") return undefined;
  const [actor] = await db
    .select({ id: actors.id, kind: actors.kind, handle: actors.handle, role: actors.role, avatarSeed: actors.avatarSeed, expiresAt: webSessions.expiresAt })
    .from(webSessions)
    .innerJoin(actors, eq(actors.id, webSessions.actorId))
    .where(and(eq(webSessions.tokenHash, sessionHash({ cookie, key })), gt(webSessions.expiresAt, new Date())));
  if (actor === undefined) return undefined;
  const { expiresAt, ...who } = actor;
  return { ...who, webSession: true, sessionExpiresAt: expiresAt };
}

/** Which of these stand, each the hash stored of a person's sign-in or of an actor's API token: not one ended, expired or replaced. */
export async function signInsStanding(db: DbPool, hashes: readonly string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const rows = await db.select({ hash: webSessions.tokenHash }).from(webSessions)
    .where(and(inArray(webSessions.tokenHash, [...hashes]), gt(webSessions.expiresAt, new Date())))
    .unionAll(db.select({ hash: sql<string>`${actors.authHash}` }).from(actors).where(inArray(actors.authHash, [...hashes])));
  return new Set(rows.map(({ hash }) => hash));
}

/** How the server's own cookies are set: for this site's pages alone, out of reach of their scripts, and over HTTPS only where the page is. */
export const cookieAttributes = (c: Context) => ({
  httpOnly: true,
  sameSite: "Strict",
  path: "/",
  secure: new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https",
}) as const;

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
