/**
 * `POST /auth/login` and `POST /auth/logout`: how the web page signs in and out.
 * The page holds half of its sign-in, the session cookie the other half (see webSessions.ts).
 * A person with two-factor sign-in (twoFactor.ts) sends a code too.
 */

import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { loginBodySchema, parseWith } from "@pier/shared/core";
import { SESSION_COOKIE, SESSION_KEY_HEADER, type ApiErrorResponse, type LoginBody, type LoginResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import type { KnownBrowsers } from "./knownBrowsers.ts";
import { loginThrottle, type LoginThrottle } from "./loginThrottle.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { authenticate, hashToken, type Actor } from "./tokens.ts";
import { hasTwoFactor, startCheckedSession, type CheckedSignIn } from "./twoFactor.ts";
import { noTwoFactorKey, type TwoFactorKey } from "./twoFactorKey.ts";
import { cookieAttributes, endWebSession, isOwnOrigin, SESSION_DAYS, type RenewedSignIn, type StartedWebSession } from "./webSessions.ts";
import { actorNamed } from "../actors/handles.ts";

/** A sign-in is a handle and a password, or a token, and maybe a code: far less than this. Anyone may send one, so it is read no further. */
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

/** How a sign-in went. */
type SignInOutcome =
  | { readonly kind: "session"; readonly actor: Actor; readonly session: StartedWebSession }
  | { readonly kind: "refused" }
  | { readonly kind: "second_factor_required" }
  | { readonly kind: "wrong_code" }
  | { readonly kind: "throttled"; readonly retryAfterSeconds: number; readonly tokenHelps: boolean };

/** How much a checked sign-in counts against the limits: a wrong code is a failure, a missing one neither. */
const counted = (checked: CheckedSignIn): boolean | undefined => (checked.kind === "session" ? true : checked.kind === "wrong_code" ? false : undefined);

function outcomeOf(checked: CheckedSignIn, actor: Actor): SignInOutcome {
  switch (checked.kind) {
    case "session":
      return { kind: "session", actor, session: checked.session };
    case "changed":
      // The password or token changed while it was being checked: the old one signs nobody in.
      return { kind: "refused" };
    default:
      return { kind: checked.kind };
  }
}

const throttled = (retryAfterSeconds: number, tokenHelps: boolean): SignInOutcome => ({ kind: "throttled", retryAfterSeconds, tokenHelps });

/**
 * Signs the person in whom the body names, by password or token, and by a code when they have two-factor
 * sign-in. Codes are counted against the person's handle whichever way in, so a token is no way around them.
 * `browserOf` says which browser this is, when the person with that handle has signed in with it before.
 */
async function signIn(
  db: DbPool, throttle: LoginThrottle, key: TwoFactorKey, login: LoginBody, renewed: RenewedSignIn | undefined, browserOf: (handle: string) => Promise<string | undefined>,
): Promise<SignInOutcome> {
  if ("token" in login) {
    const actor = await authenticate(db, `Bearer ${login.token}`, undefined);
    if (actor?.kind !== "human") return { kind: "refused" };
    const finish = () => startCheckedSession(db, { actorId: actor.id, firstFactor: { authHash: hashToken(login.token) }, code: login.code, key, renewed });
    // Without a code nothing is guessed: a token alone is not limited, as before two-factor sign-in.
    if (login.code === undefined) return outcomeOf(await finish(), actor);
    let outcome: SignInOutcome = { kind: "refused" };
    const retryAfterSeconds = await throttle.attempt(actor.handle, async () => {
      const checked = await finish();
      outcome = outcomeOf(checked, actor);
      return counted(checked);
    }, await browserOf(actor.handle));
    return retryAfterSeconds === undefined ? outcome : throttled(retryAfterSeconds, false);
  }
  const handle = login.handle.replace(/^@/, "").toLowerCase();
  let outcome: SignInOutcome = { kind: "refused" };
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
      .where(actorNamed(handle));
    const matches = await verifyPassword(login.password, found?.passwordHash ?? (await NO_SUCH_PASSWORD));
    if (found === undefined || found.passwordHash === null || found.kind !== "human" || !matches) return false;
    const { passwordHash, ...actor } = found;
    const checked = await startCheckedSession(db, { actorId: found.id, firstFactor: { passwordHash }, code: login.code, key, renewed });
    outcome = outcomeOf(checked, actor);
    return counted(checked);
  }, await browserOf(handle));
  if (retryAfterSeconds === undefined) return outcome;
  // A token gets past the password's limit, not past a code's.
  const [person] = await db.select({ id: actors.id }).from(actors).where(actorNamed(handle));
  return throttled(retryAfterSeconds, person === undefined || !(await hasTwoFactor(db, person.id)));
}

/** The answer to an attempt the limits refused. */
export function tooManyAttempts(c: Context, retryAfterSeconds: number, tokenHelps: boolean): Response {
  c.header("retry-after", String(retryAfterSeconds));
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = `Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  const tooMany: ApiErrorResponse = {
    error: { code: "TOO_MANY_ATTEMPTS", message: `Too many sign-in attempts. ${wait}${tokenHelps ? ", or sign in with your API token" : ""}.` },
  };
  return c.json(tooMany, 429);
}

/** Serves signing in and out; returns the sign-in limits, which changing two-factor sign-in shares (twoFactorRoutes.ts). */
export function serveWebLogin(
  app: Hono<{ Variables: { actor: Actor } }>,
  { db, browsers, twoFactorKey = noTwoFactorKey }: { db: DbPool; browsers: KnownBrowsers; twoFactorKey?: TwoFactorKey | undefined },
): LoginThrottle {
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
    const parsed = parseWith(loginBodySchema, body);
    if (!parsed.ok) throw new InvalidRequestError(parsed.message);
    // Signing in again on this device, before its sign-in ends, keeps this installation's notifications on.
    const [previousCookie, previousKey, installation] = [getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER), parsed.value.push_installation];
    const renewed = previousCookie && previousKey && installation ? { previous: { cookie: previousCookie, key: previousKey }, installation } : undefined;
    const outcome = await signIn(db, throttle, twoFactorKey, parsed.value, renewed, (handle) => browsers.idOf(c, handle));
    switch (outcome.kind) {
      case "throttled":
        return tooManyAttempts(c, outcome.retryAfterSeconds, outcome.tokenHelps);
      case "refused":
        return c.json(refused("Wrong handle or password, or a token that is not a person's."), 401);
      case "second_factor_required":
        return c.json<ApiErrorResponse>(
          { error: { code: "SECOND_FACTOR_REQUIRED", message: "Type the code your authenticator app shows, or one of your recovery codes." } },
          401,
        );
      case "wrong_code":
        return c.json(refused("That code is not right. Type the code your authenticator app shows now, or one of your recovery codes."), 401);
    }
    const { actor, session } = outcome;
    setCookie(c, SESSION_COOKIE, session.cookie, { ...cookieAttributes(c), maxAge: SESSION_DAYS * 24 * 60 * 60 });
    await browsers.remember(c, session);
    const response: LoginResponse = {
      actor: { id: actor.id, handle: actor.handle, kind: actor.kind, role: actor.role, avatar_seed: actor.avatarSeed ?? null },
      session_key: session.key,
      ...(renewed === undefined ? {} : { push_kept: session.pushKept }),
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
  return throttle;
}
