/**
 * `POST /auth/login` and `POST /auth/logout`: how the web page signs in and out.
 * The page holds half of its sign-in, the session cookie the other half (see webSessions.ts).
 */

import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { loginBodySchema, parseWith } from "@pier/shared/core";
import { SESSION_COOKIE, SESSION_KEY_HEADER, type ApiErrorResponse, type LoginResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import { loginThrottle, type LoginThrottle } from "./loginThrottle.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { authenticate, type Actor } from "./tokens.ts";
import { endWebSession, isOwnOrigin, SESSION_DAYS, startPasswordSession, startWebSession } from "./webSessions.ts";

/** A sign-in is a handle and a password, or a token: far less than this. Anyone may send one, so it is read no further. */
const MAX_LOGIN_BODY_BYTES = 8 * 1024;

/** Checked against when the handle has no password, so a wrong handle takes as long as a wrong password. */
const NO_SUCH_PASSWORD = hashPassword("pier: nobody has this password");

const refused = (message: string): ApiErrorResponse => ({ error: { code: "UNAUTHENTICATED", message } });

/** Refuses a request that a cookie would authenticate unless it came from this server's own page. */
export function requireOwnOrigin(c: Context): void {
  if (!isOwnOrigin(c.req.header("origin"), c.req.header("host"))) {
    throw new ForbiddenError("Only this server's own page may do that with the sign-in cookie.");
  }
}

/**
 * Refuses a read by sign-in cookie that the browser says another site asked for. Another site on the same
 * machine (another port of localhost) is the same site, so the cookie goes along, and some reads have an effect:
 * reading unread messages marks them read. The page itself, or the person typing the address, may read.
 */
export function requireOwnPageRead(c: Context): void {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  if ((site !== undefined && site !== "same-origin" && site !== "none") || (origin !== undefined && !isOwnOrigin(origin, c.req.header("host")))) {
    throw new ForbiddenError("Only this server's own page may read that with the sign-in cookie.");
  }
}

/** A person signed in, with the hash of the password they used when they used one. */
type SignedIn = Actor & { readonly verifiedHash?: string };

/** The person the body signs in, undefined when it signs in nobody, or in how many seconds to try a password again. */
async function personSignedInBy(db: DbPool, throttle: LoginThrottle, body: unknown): Promise<SignedIn | undefined | { readonly retryAfterSeconds: number }> {
  const parsed = parseWith(loginBodySchema, body);
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  const login = parsed.value;
  if ("token" in login) {
    const actor = await authenticate(db, `Bearer ${login.token}`, undefined);
    return actor?.kind === "human" ? actor : undefined;
  }
  const handle = login.handle.replace(/^@/, "").toLowerCase();
  let person: SignedIn | undefined;
  const retryAfterSeconds = await throttle.attempt(handle, async () => {
    const [found] = await db
      .select({
        id: actors.id,
        kind: actors.kind,
        handle: actors.handle,
        role: actors.role,
        avatarSeed: actors.avatarSeed,
        passwordHash: actors.passwordHash,
      })
      .from(actors)
      .where(eq(actors.handle, handle));
    const matches = await verifyPassword(login.password, found?.passwordHash ?? (await NO_SUCH_PASSWORD));
    if (found === undefined || found.passwordHash === null || found.kind !== "human" || !matches) return false;
    person = {
      id: found.id,
      kind: found.kind,
      handle: found.handle,
      role: found.role,
      avatarSeed: found.avatarSeed,
      verifiedHash: found.passwordHash,
    };
    return true;
  });
  return retryAfterSeconds === undefined ? person : { retryAfterSeconds };
}

export function serveWebLogin(app: Hono<{ Variables: { actor: Actor } }>, { db }: { db: DbPool }): void {
  const throttle = loginThrottle();
  const small = bodyLimit({
    maxSize: MAX_LOGIN_BODY_BYTES,
    onError: (c) => c.json<ApiErrorResponse>({ error: { code: "INVALID_REQUEST", message: "The sign-in request is too large." } }, 413),
  });
  app.post("/auth/login", small, async (c) => {
    requireOwnOrigin(c);
    const body: unknown = await c.req.json().catch(() => {
      throw new InvalidRequestError("The request body is not valid JSON.");
    });
    const actor = await personSignedInBy(db, throttle, body);
    if (actor !== undefined && "retryAfterSeconds" in actor) {
      c.header("retry-after", String(actor.retryAfterSeconds));
      const minutes = Math.ceil(actor.retryAfterSeconds / 60);
      const tooMany: ApiErrorResponse = {
        error: {
          code: "TOO_MANY_ATTEMPTS",
          message: `Too many sign-in attempts. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}, or sign in with your API token.`,
        },
      };
      return c.json(tooMany, 429);
    }
    if (actor === undefined) {
      return c.json(refused("Wrong handle or password, or a token that is not a person's."), 401);
    }
    const session =
      actor.verifiedHash === undefined
        ? await db.transaction((tx) => startWebSession(tx, actor.id))
        : await startPasswordSession(db, actor.id, actor.verifiedHash);
    // The password changed while it was being checked: the old one signs nobody in.
    if (session === undefined) return c.json(refused("Wrong handle or password, or a token that is not a person's."), 401);
    setCookie(c, SESSION_COOKIE, session.cookie, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_DAYS * 24 * 60 * 60,
      secure: new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto") === "https",
    });
    const response: LoginResponse = {
      actor: { id: actor.id, handle: actor.handle, kind: actor.kind, role: actor.role, avatar_seed: actor.avatarSeed ?? null },
      session_key: session.key,
    };
    return c.json(response);
  });

  app.post("/auth/logout", async (c) => {
    requireOwnOrigin(c);
    const [cookie, key] = [getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER)];
    if (cookie !== undefined && key !== undefined) await endWebSession(db, { cookie, key });
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ signed_out: true });
  });
}
