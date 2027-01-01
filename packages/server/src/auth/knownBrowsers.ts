/**
 * Browsers a person has signed in with before. Wrong passwords and codes sent from one are counted apart from
 * everybody else's (loginThrottle.ts), so that what others type for the person's handle does not keep the person out.
 *
 * Such a browser holds a mark, an HttpOnly cookie: `<id>.<when it ends, in seconds>.<HMAC-SHA256>`. The mark only
 * chooses the count. It signs nobody in, and a sign-in with it takes the password and the code as any other.
 *
 * - A browser gets it with a complete sign-in, or from `GET /api/me` while its sign-in stands. The id is made of that
 *   sign-in, so asking again gives the same one, with the same count, and never a fresh count.
 * - It names one person: the HMAC covers their id, which the cookie does not say, and their `email_link_version`.
 *   That goes up, never down, when a password is set (which also signs out every browser), when two-factor sign-in is
 *   turned on or off, and when the email address changes. So every mark from before such a change is void for good,
 *   also when the setting is put back. A browser still signed in gets a new one the next time it asks who it is.
 * - Signing out leaves it: signing in again on the same browser is what it is for.
 *
 * Without a mark, or with one that does not check, a browser is like any other: the limits for everybody hold. So it
 * is too when the server cannot read or make its key, which is derived from the key file two-factor sign-in keeps
 * (twoFactorKey.ts). Nothing is stored about marks.
 */

import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { and, eq, gt } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

import { SESSION_COOKIE, SESSION_KEY_HEADER } from "@pier/shared/protocol";

import { actorNamed } from "../actors/handles.ts";
import type { DbPool } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import type { Actor } from "./tokens.ts";
import type { TwoFactorKey } from "./twoFactorKey.ts";
import { cookieAttributes, sessionHash, type WebSession } from "./webSessions.ts";

export const BROWSER_COOKIE = "pier_browser";
/** Longer than a sign-in lasts (`SESSION_DAYS`), as it is needed once that has ended. */
export const KNOWN_BROWSER_DAYS = 180;
const KNOWN_BROWSER_SECONDS = KNOWN_BROWSER_DAYS * 24 * 60 * 60;

const MARK = /^([\w-]{22})\.(\d{1,12})\.([\w-]{43})$/;

export interface KnownBrowsers {
  /** The id of the browser that sent the request, when the person with this handle has signed in with it before. */
  idOf(c: Context, handle: string): Promise<string | undefined>;
  /** Marks the browser the answer goes to as one the person signed in with, while that sign-in stands. */
  remember(c: Context, session: WebSession): Promise<void>;
  /** The same for a request the page's sign-in made, unless the browser has a mark that checks. */
  keep(c: Context, actor: Actor): Promise<void>;
}

const browserKey = (fileKey: Buffer): Buffer => Buffer.from(hkdfSync("sha256", fileKey, Buffer.alloc(0), "pier known browsers v1", 32));
const browserIdOf = (session: WebSession): string => createHash("sha256").update(`pier browser:${sessionHash(session)}`).digest("base64url").slice(0, 22);
const macOf = (fileKey: Buffer, person: { readonly id: string; readonly version: number }, browser: string, ends: string): Buffer =>
  createHmac("sha256", browserKey(fileKey)).update(JSON.stringify([person.id, person.version, browser, ends])).digest();

/** Without a key, as on a server that keeps no data directory, every browser is like any other. */
export function knownBrowsers(db: DbPool, key: TwoFactorKey | undefined): KnownBrowsers {
  const idOf: KnownBrowsers["idOf"] = async (c, handle) => {
    const mark = MARK.exec(getCookie(c, BROWSER_COOKIE) ?? "");
    if (key === undefined || mark === null) return undefined;
    const [, browser, ends, mac] = mark as unknown as [string, string, string, string];
    if (Number(ends) * 1_000 <= Date.now()) return undefined;
    try {
      const fileKey = await key.read();
      if (fileKey === undefined) return undefined;
      const [person] = await db.select({ id: actors.id, version: actors.emailLinkVersion }).from(actors)
        .where(and(actorNamed(handle), eq(actors.kind, "human")));
      if (person === undefined) return undefined;
      const [given, expected] = [Buffer.from(mac, "base64url"), macOf(fileKey, person, browser, ends)];
      return given.length === expected.length && timingSafeEqual(given, expected) ? browser : undefined;
    } catch (error) {
      console.error("Whether a browser signed in before could not be checked; the limits for everybody hold for it.", error);
      return undefined;
    }
  };

  const remember: KnownBrowsers["remember"] = async (c, session) => {
    if (key === undefined) return;
    try {
      // One statement: a sign-in that a new password has just ended gets no mark under the version that came with it.
      const [person] = await db.select({ id: actors.id, version: actors.emailLinkVersion }).from(webSessions)
        .innerJoin(actors, eq(actors.id, webSessions.actorId))
        .where(and(eq(webSessions.tokenHash, sessionHash(session)), gt(webSessions.expiresAt, new Date())));
      if (person === undefined) return;
      const [browser, ends] = [browserIdOf(session), String(Math.floor(Date.now() / 1_000) + KNOWN_BROWSER_SECONDS)];
      const mac = macOf(await key.readOrCreate(), person, browser, ends).toString("base64url");
      setCookie(c, BROWSER_COOKIE, `${browser}.${ends}.${mac}`, { ...cookieAttributes(c), maxAge: KNOWN_BROWSER_SECONDS });
    } catch (error) {
      console.error("A browser could not be marked as signed in before; its sign-in stands.", error);
    }
  };

  return {
    idOf,
    remember,
    async keep(c, actor) {
      const [cookie, sessionKey] = [getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER)];
      if (actor.webSession !== true || !cookie || !sessionKey) return;
      if ((await idOf(c, actor.handle)) === undefined) await remember(c, { cookie, key: sessionKey });
    },
  };
}
