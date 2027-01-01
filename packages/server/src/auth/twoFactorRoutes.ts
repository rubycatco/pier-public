/**
 * Settings for two-factor sign-in (twoFactor.ts), for a person signed in on the page, both
 * halves of the sign-in: an API token cannot change them, so a token that leaked cannot turn
 * two-factor sign-in on and keep its owner out of the page. Wrong passwords and codes count
 * against the same limits as signing in (loginThrottle.ts).
 *
 *   POST /api/me/two-factor/setup           -> { secret, otpauth_uri }   nothing stored yet
 *   POST /api/me/two-factor/enable          { secret, code, password | token } -> { recovery_codes }
 *   POST /api/me/two-factor/recovery-codes  { code } -> { recovery_codes }
 *   POST /api/me/two-factor/disable         { code } -> { two_factor: false }
 *
 * Whether it is on, and how many recovery codes are left: `GET /api/me`.
 */

import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { getCookie } from "hono/cookie";

import { parseWith } from "@pier/shared/core";
import {
  SESSION_COOKIE, SESSION_KEY_HEADER, type TwoFactorCodeBody, type TwoFactorEnableBody, type TwoFactorRecoveryCodesResponse, type TwoFactorSetupResponse,
} from "@pier/shared/protocol";
import { z } from "zod";

import type { DbPool } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import type { KnownBrowsers } from "./knownBrowsers.ts";
import type { LoginThrottle } from "./loginThrottle.ts";
import { verifyPassword } from "./passwords.ts";
import type { Actor } from "./tokens.ts";
import { replaceRecoveryCodes, setUpSecret, turnOffTwoFactor, turnOnTwoFactor, type TwoFactorChange } from "./twoFactor.ts";

export { recoveryCodesLeft } from "./twoFactor.ts";
import { noTwoFactorKey, type TwoFactorKey } from "./twoFactorKey.ts";
import { tooManyAttempts } from "./webLogin.ts";
import { sessionHash } from "./webSessions.ts";

/** An authenticator code (six digits) or a recovery code (sixteen characters, with dashes or spaces). */
const code = z.string().trim().min(1).max(64);
const twoFactorEnableBodySchema: z.ZodType<TwoFactorEnableBody> = z.union([
  z.strictObject({ secret: z.string().trim().min(1).max(100), code, password: z.string().min(1).max(1_000) }),
  z.strictObject({ secret: z.string().trim().min(1).max(100), code, token: z.string().trim().min(1).max(500) }),
]);
const twoFactorCodeBodySchema: z.ZodType<TwoFactorCodeBody> = z.strictObject({ code });

/** The hash of the page's sign-in that made this request; refuses a request a token made. */
function pageSignIn(c: Context<{ Variables: { actor: Actor } }>): string {
  const [cookie, key] = [getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER)];
  if (c.var.actor.kind !== "human" || c.var.actor.webSession !== true || !cookie || !key) {
    throw new ForbiddenError("Change two-factor sign-in on the web page, signed in there: an API token cannot.");
  }
  return sessionHash({ cookie, key });
}

async function bodyOf(c: Context): Promise<unknown> {
  return c.req.json().catch(() => {
    throw new InvalidRequestError("The request body is not valid JSON.");
  });
}

export function serveTwoFactor(
  app: Hono<{ Variables: { actor: Actor } }>,
  { db, throttle, browsers, twoFactorKey: key = noTwoFactorKey }: { db: DbPool; throttle: LoginThrottle; browsers: KnownBrowsers; twoFactorKey?: TwoFactorKey | undefined },
): void {
  /** Runs a change under the sign-in limits, and answers with what it returns. */
  async function limited<T>(c: Context, change: () => Promise<TwoFactorChange<T>>, answer: (value: T) => Response): Promise<Response> {
    let result: TwoFactorChange<T> | undefined;
    const { handle } = (c.var as { actor: Actor }).actor;
    const retryAfterSeconds = await throttle.attempt(handle, async () => {
      result = await change();
      return result.ok ? undefined : result.failed ? false : undefined;
    }, await browsers.idOf(c, handle));
    if (retryAfterSeconds !== undefined) return tooManyAttempts(c, retryAfterSeconds, false);
    if (!result!.ok) throw new InvalidRequestError(result!.message);
    return answer(result!.value);
  }

  app.post("/api/me/two-factor/setup", (c) => {
    pageSignIn(c);
    c.header("Cache-Control", "no-store");
    return c.json<TwoFactorSetupResponse>(setUpSecret(c.var.actor.handle, c.req.header("host") ?? "pier"));
  });

  app.post("/api/me/two-factor/enable", async (c) => {
    const currentSessionHash = pageSignIn(c);
    const parsed = parseWith(twoFactorEnableBodySchema, await bodyOf(c));
    if (!parsed.ok) throw new InvalidRequestError(parsed.message);
    const body = parsed.value;
    const actorId = c.var.actor.id;
    c.header("Cache-Control", "no-store");
    return limited(
      c,
      async () => {
        let firstFactor: { passwordHash: string } | { token: string };
        if ("password" in body) {
          const [person] = await db.select({ passwordHash: actors.passwordHash }).from(actors).where(eq(actors.id, actorId));
          if (!person?.passwordHash) return { ok: false, failed: false, message: "You have no password: confirm with your API token instead." };
          if (!(await verifyPassword(body.password, person.passwordHash))) return { ok: false, failed: true, message: "Wrong password." };
          firstFactor = { passwordHash: person.passwordHash };
        } else {
          firstFactor = { token: body.token };
        }
        return turnOnTwoFactor(db, { actorId, currentSessionHash, secret: body.secret, code: body.code, firstFactor, key });
      },
      (codes) => c.json<TwoFactorRecoveryCodesResponse>({ recovery_codes: codes }),
    );
  });

  app.post("/api/me/two-factor/recovery-codes", async (c) => {
    pageSignIn(c);
    const parsed = parseWith(twoFactorCodeBodySchema, await bodyOf(c));
    if (!parsed.ok) throw new InvalidRequestError(parsed.message);
    c.header("Cache-Control", "no-store");
    return limited(
      c,
      () => replaceRecoveryCodes(db, c.var.actor.id, parsed.value.code, key),
      (codes) => c.json<TwoFactorRecoveryCodesResponse>({ recovery_codes: codes }),
    );
  });

  app.post("/api/me/two-factor/disable", async (c) => {
    pageSignIn(c);
    const parsed = parseWith(twoFactorCodeBodySchema, await bodyOf(c));
    if (!parsed.ok) throw new InvalidRequestError(parsed.message);
    return limited(c, () => turnOffTwoFactor(db, c.var.actor.id, parsed.value.code, key), () => c.json({ two_factor: false }));
  });
}
