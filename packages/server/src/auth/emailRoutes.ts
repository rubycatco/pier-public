/**
 * The routes of email addresses and forgotten passwords (email.ts). Without a way to send email only
 * `GET /auth/options` is served, and says so.
 *
 *   GET  /auth/options              -> { email }                          before signing in
 *   GET  /api/me/email              -> { email }
 *   POST /api/me/email              { email, password | token } -> { sent_to }
 *   POST /api/me/email/remove       { password | token } -> { email: null }
 *   POST /auth/email/verify         { token } -> { email }               from the link
 *   POST /auth/password/forgot      { login } -> { ok: true }            always, whoever it names
 *   POST /auth/password/reset       { token, password } -> { ok: true }  from the link
 *
 * Changing the address takes the page's sign-in, both halves, and the password or token again, counted
 * against the sign-in limits (loginThrottle.ts). A forgotten-password request is answered before anything
 * about the person is looked at; what follows happens after the answer and has limits of its own, so the
 * answer is the same for a person who exists, one who does not, and one who asked too often.
 */

import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { z } from "zod";

import { parseWith } from "@pier/shared/core";
import {
  SESSION_COOKIE, SESSION_KEY_HEADER, type ApiErrorResponse, type AuthOptionsResponse, type EmailChangeBody, type EmailConfirmation,
  type EmailRemoveBody, type EmailResponse, type ForgotPasswordBody, type ResetPasswordBody, type VerifyEmailBody,
} from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import type { EmailSender } from "../email/sender.ts";
import { ForbiddenError, InvalidRequestError } from "../errors.ts";
import {
  emailOf, linkOrigin, normalizeEmail, personToReset, removeEmail, resetPassword, sendPasswordReset, sendVerification, verifyEmail,
  type Confirmation, type EmailContext,
} from "./email.ts";
import { MAX_EMAIL_LINK_TOKEN_LENGTH } from "./emailLinks.ts";
import type { KnownBrowsers } from "./knownBrowsers.ts";
import { loginThrottle, type LoginThrottle } from "./loginThrottle.ts";
import { verifyPassword } from "./passwords.ts";
import { hashToken, type Actor } from "./tokens.ts";
import type { TwoFactorKey } from "./twoFactorKey.ts";
import { requireOwnOrigin, tooManyAttempts } from "./webLogin.ts";

/** Emails one person may be sent in an hour, of each kind; and reset emails the whole server sends. */
export const EMAIL_LIMITS: EmailLimits = { perPerson: 3, overall: 30, windowMs: 60 * 60_000 };
export interface EmailLimits {
  readonly perPerson: number;
  readonly overall: number;
  readonly windowMs: number;
}

const MAX_BODY_BYTES = 8 * 1024;
const confirmation = z.union([z.strictObject({ password: z.string().min(1).max(1_000) }), z.strictObject({ token: z.string().trim().min(1).max(500) })]);
const token = z.string().trim().min(1).max(MAX_EMAIL_LINK_TOKEN_LENGTH);
const changeSchema: z.ZodType<EmailChangeBody> = z.union([
  z.strictObject({ email: z.string().max(1_000), password: z.string().min(1).max(1_000) }),
  z.strictObject({ email: z.string().max(1_000), token: z.string().trim().min(1).max(500) }),
]);
const removeSchema: z.ZodType<EmailRemoveBody> = confirmation;
const verifySchema: z.ZodType<VerifyEmailBody> = z.strictObject({ token });
const forgotSchema: z.ZodType<ForgotPasswordBody> = z.strictObject({ login: z.string().trim().min(1).max(300) });
const resetSchema: z.ZodType<ResetPasswordBody> = z.strictObject({ token, password: z.string().max(10_000) });

/** The same answer to every forgotten-password request that is well formed. */
const ACCEPTED = { ok: true } as const;

function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = parseWith(schema, body);
  if (!result.ok) throw new InvalidRequestError(result.message);
  return result.value;
}

async function bodyOf(c: Context): Promise<unknown> {
  return c.req.json().catch(() => {
    throw new InvalidRequestError("The request body is not valid JSON.");
  });
}

/** Refuses a request that the page's sign-in did not make: an API token cannot change where password resets go. */
function requirePageSignIn(c: Context<{ Variables: { actor: Actor } }>): void {
  if (c.var.actor.kind !== "human" || c.var.actor.webSession !== true || !getCookie(c, SESSION_COOKIE) || !c.req.header(SESSION_KEY_HEADER)) {
    throw new ForbiddenError("Change your email address on the web page, signed in there: an API token cannot.");
  }
}

export function serveEmail(
  app: Hono<{ Variables: { actor: Actor } }>,
  deps: { db: DbPool; sender: EmailSender | undefined; key: TwoFactorKey | undefined; throttle: LoginThrottle; browsers: KnownBrowsers; limits?: EmailLimits | undefined },
): void {
  const { db, sender, key, throttle, browsers, limits = EMAIL_LIMITS } = deps;
  const on = sender !== undefined && key !== undefined;
  app.get("/auth/options", (c) => c.json<AuthOptionsResponse>({ email: on }));
  if (!on) return;

  const throttleOf = (overall: number): LoginThrottle =>
    loginThrottle({ concurrent: 4, perHandle: limits.perPerson, overall, windowMs: limits.windowMs });
  const verifySends = throttleOf(Number.MAX_SAFE_INTEGER);
  const resetSends = throttleOf(limits.overall);
  const context = (c: Context): EmailContext => ({ sender, key, origin: linkOrigin(c.req.header("host") ?? "localhost") });
  const small = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json<ApiErrorResponse>({ error: { code: "INVALID_REQUEST", message: "The request is too large." } }, 413),
  });

  /** Checks the password or token again, against the sign-in limits; answers 429 or throws when it is wrong. */
  async function confirm(c: Context<{ Variables: { actor: Actor } }>, given: EmailConfirmation): Promise<Confirmation | Response> {
    const actor = c.var.actor;
    let result: Confirmation | string | undefined;
    const retryAfterSeconds = await throttle.attempt(actor.handle, async () => {
      const [person] = await db.select({ passwordHash: actors.passwordHash, authHash: actors.authHash }).from(actors).where(eq(actors.id, actor.id));
      if ("password" in given) {
        if (!person?.passwordHash) {
          result = "You have no password: confirm with your API token instead.";
          return undefined;
        }
        if (!(await verifyPassword(given.password, person.passwordHash))) {
          result = "Wrong password.";
          return false;
        }
        result = { passwordHash: person.passwordHash };
        return undefined;
      }
      if (person?.authHash !== hashToken(given.token)) {
        result = "That is not your API token.";
        return false;
      }
      result = { token: given.token };
      return undefined;
    }, await browsers.idOf(c, actor.handle));
    if (retryAfterSeconds !== undefined) return tooManyAttempts(c, retryAfterSeconds, false);
    if (typeof result === "string" || result === undefined) throw new InvalidRequestError(result ?? "Confirm with your password.");
    return result;
  }

  app.get("/api/me/email", async (c) => c.json<EmailResponse>({ email: await emailOf(db, c.var.actor.id) }));

  app.post("/api/me/email", small, async (c) => {
    requirePageSignIn(c);
    const body = parsed(changeSchema, await bodyOf(c));
    const email = normalizeEmail(body.email);
    if (email === undefined) throw new InvalidRequestError("That does not look like an email address.");
    const by = await confirm(c, body);
    if (by instanceof Response) return by;
    let outcome: Awaited<ReturnType<typeof sendVerification>> | undefined;
    const retryAfterSeconds = await verifySends.attempt(c.var.actor.id, async () => {
      outcome = await sendVerification(db, context(c), { actorId: c.var.actor.id, email, by });
      return outcome.ok ? false : undefined;
    });
    if (retryAfterSeconds !== undefined) return tooManyAttempts(c, retryAfterSeconds, false);
    if (!outcome!.ok) throw new InvalidRequestError(outcome!.message);
    return c.json({ sent_to: outcome!.value });
  });

  app.post("/api/me/email/remove", small, async (c) => {
    requirePageSignIn(c);
    const by = await confirm(c, parsed(removeSchema, await bodyOf(c)));
    if (by instanceof Response) return by;
    const outcome = await removeEmail(db, { actorId: c.var.actor.id, by });
    if (!outcome.ok) throw new InvalidRequestError(outcome.message);
    return c.json<EmailResponse>({ email: null });
  });

  app.post("/auth/email/verify", small, async (c) => {
    requireOwnOrigin(c);
    const outcome = await verifyEmail(db, context(c), parsed(verifySchema, await bodyOf(c)).token);
    if (!outcome.ok) throw new InvalidRequestError(outcome.message);
    return c.json<EmailResponse>({ email: outcome.value });
  });

  app.post("/auth/password/forgot", small, async (c) => {
    requireOwnOrigin(c);
    const { login } = parsed(forgotSchema, await bodyOf(c));
    const sending = context(c);
    // After the answer: nothing in it, nor in how long it took, depends on who `login` names.
    setImmediate(() => {
      void (async () => {
        const person = await personToReset(db, login);
        if (person === undefined) return;
        await resetSends.attempt(person.id, async () => {
          await sendPasswordReset(db, sending, person.id);
          return false;
        });
      })().catch((error: unknown) => console.error("email: a password reset email was not sent:", error instanceof Error ? error.message : error));
    });
    return c.json(ACCEPTED);
  });

  app.post("/auth/password/reset", small, async (c) => {
    requireOwnOrigin(c);
    const body = parsed(resetSchema, await bodyOf(c));
    const outcome = await resetPassword(db, key, body.token, body.password);
    if (!outcome.ok) throw new InvalidRequestError(outcome.message);
    return c.json({ ok: true });
  });
}
