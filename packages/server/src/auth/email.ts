/**
 * A person's email address, and setting a new password by a link sent to it. Only when the server sends
 * email (email/sender.ts); otherwise none of this is offered.
 *
 * - An address is stored only once its owner opened the link sent to it; until then the old one, if any, stays.
 *   Adding, changing or removing it takes the password (or the API token) again, as turning on two-factor
 *   sign-in does: a browser left signed in is not enough to point password resets at someone else's mailbox.
 * - Forgot the password: the sign-in page takes a handle or an address and always answers the same, whether
 *   such a person exists, has a verified address, or asked too often (emailRoutes.ts); a link goes only to
 *   a verified address. Opening it sets a new password and signs out every browser of the person.
 * - It is no way around two-factor sign-in: it sets the password and nothing else, signs nobody in, and the
 *   next sign-in asks for the code as before.
 *
 * Each link works once, until 24 hours (verify) or 30 minutes (reset): see emailLinks.ts for why no table.
 * What a link changes it changes under the person's row lock, the same lock sign-in and two-factor
 * sign-in take (twoFactor.ts), after checking the link's version there.
 */

import { and, eq, sql } from "drizzle-orm";

import { actorNamed } from "../actors/handles.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, webSessions } from "../db/schema.ts";
import type { EmailSender } from "../email/sender.ts";
import { readEmailLink, signEmailLink, type EmailLinkPurpose } from "./emailLinks.ts";
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./passwords.ts";
import { hashToken } from "./tokens.ts";
import type { TwoFactorKey } from "./twoFactorKey.ts";

const MAX_EMAIL_LENGTH = 254;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** The address as stored: trimmed and lowercased; undefined when it does not look like one. */
export function normalizeEmail(raw: string): string | undefined {
  const email = raw.trim().toLowerCase();
  return email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email) ? email : undefined;
}

/** Where the links in emails point: this server, by the name the request came under (already one it answers to). */
export function linkOrigin(host: string): string {
  const name = new URL(`http://${host}`).hostname;
  return name === "localhost" || name === "127.0.0.1" || name === "[::1]" ? `http://${host}` : `https://${host}`;
}

const linkTo = (origin: string, purpose: EmailLinkPurpose, token: string): string =>
  `${origin}/#${purpose === "verify" ? "verify-email" : "reset-password"}=${token}`;

/** One more for `email_link_version`: every link sent before stops working. */
export const NEXT_LINK_VERSION = { emailLinkVersion: sql`${actors.emailLinkVersion} + 1` } as const;

interface LockedPerson {
  readonly id: string;
  readonly handle: string;
  readonly passwordHash: string | null;
  readonly authHash: string | null;
  readonly email: string | null;
  readonly emailLinkVersion: number;
}

async function lockPerson(tx: DbTx, actorId: string): Promise<LockedPerson | undefined> {
  const [person] = await tx
    .select({
      id: actors.id, handle: actors.handle, passwordHash: actors.passwordHash, authHash: actors.authHash,
      email: actors.email, emailLinkVersion: actors.emailLinkVersion,
    })
    .from(actors)
    .where(and(eq(actors.id, actorId), eq(actors.kind, "human")))
    .for("update");
  return person;
}

/** What confirmed it was the person: their password's hash as verified (`verifyPassword`), or the API token given. */
export type Confirmation = { readonly passwordHash: string } | { readonly token: string };

const confirmed = (person: LockedPerson, by: Confirmation): boolean =>
  "passwordHash" in by ? person.passwordHash === by.passwordHash : person.authHash === hashToken(by.token);

/** How a change went: `failed` counts against the sign-in limits, `refused` does not. */
export type EmailChange<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failed: boolean; readonly message: string };

const refused = (message: string): EmailChange<never> => ({ ok: false, failed: false, message });
const WRONG = (by: Confirmation): EmailChange<never> => ({ ok: false, failed: true, message: "passwordHash" in by ? "Wrong password." : "That is not your API token." });

export async function emailOf(db: DbPool, actorId: string): Promise<string | null> {
  const [person] = await db.select({ email: actors.email }).from(actors).where(eq(actors.id, actorId));
  return person?.email ?? null;
}

export interface EmailContext {
  readonly sender: EmailSender;
  readonly key: TwoFactorKey;
  /** Where links point (`linkOrigin`), and the name the emails call this server by. */
  readonly origin: string;
}

const serverName = (origin: string): string => new URL(origin).host;

/**
 * Sends a link to verify `email` as the person's address, once their password or token is confirmed again.
 * Nothing is stored: the address is the link's, until it is opened.
 */
export async function sendVerification(
  db: DbPool, context: EmailContext, input: { readonly actorId: string; readonly email: string; readonly by: Confirmation },
): Promise<EmailChange<string>> {
  const prepared = await db.transaction(async (tx): Promise<EmailChange<{ handle: string; version: number }>> => {
    const person = await lockPerson(tx, input.actorId);
    if (person === undefined) return refused("Only a person has an email address here.");
    if (!confirmed(person, input.by)) return WRONG(input.by);
    if (person.email === input.email) return refused("That is already your address.");
    return { ok: true, value: { handle: person.handle, version: person.emailLinkVersion } };
  });
  if (!prepared.ok) return prepared;
  const token = await signEmailLink(context.key, { purpose: "verify", actorId: input.actorId, version: prepared.value.version, email: input.email });
  await context.sender.send({
    to: input.email,
    subject: "Confirm your email address for Pier",
    text: [
      `@${prepared.value.handle} on the Pier server at ${serverName(context.origin)} asked to use this address.`,
      "",
      "To confirm it, open this link within 24 hours:",
      linkTo(context.origin, "verify", token),
      "",
      "If that was not you, ignore this email: the address is not added.",
    ].join("\n"),
  });
  return { ok: true, value: input.email };
}

/** How opening a link went. */
export type LinkOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const EXPIRED = "This link has expired or was already used. Ask for a new one.";

/** Makes the address in a verify link the person's, once. Tells the address it replaces. */
export async function verifyEmail(db: DbPool, context: EmailContext, token: string): Promise<LinkOutcome<string>> {
  const link = await readEmailLink(context.key, "verify", token);
  if (link?.email === undefined) return { ok: false, message: EXPIRED };
  const email = link.email;
  const outcome = await db.transaction(async (tx): Promise<LinkOutcome<{ previous: string | null; handle: string }>> => {
    const person = await lockPerson(tx, link.actorId);
    if (person === undefined || person.emailLinkVersion !== link.version) return { ok: false, message: EXPIRED };
    const [taken] = await tx.select({ id: actors.id }).from(actors).where(eq(actors.email, email));
    if (taken !== undefined && taken.id !== person.id) return { ok: false, message: "Another account on this server already uses this address." };
    await tx.update(actors).set({ email, ...NEXT_LINK_VERSION }).where(eq(actors.id, person.id));
    return { ok: true, value: { previous: person.email, handle: person.handle } };
  });
  if (!outcome.ok) return outcome;
  const { previous, handle } = outcome.value;
  if (previous !== null && previous !== email) {
    void context.sender.send({
      to: previous,
      subject: "Your Pier email address was changed",
      text: [
        `@${handle} on the Pier server at ${serverName(context.origin)} now uses another email address, and no longer this one.`,
        "",
        "If you did not change it, sign in and check your account in Settings.",
      ].join("\n"),
    }).catch((error: unknown) => console.error("email: could not tell the previous address of a change:", error instanceof Error ? error.message : error));
  }
  return { ok: true, value: email };
}

/** Removes the person's address, once their password or token is confirmed again. Links sent before stop working. */
export async function removeEmail(db: DbPool, input: { readonly actorId: string; readonly by: Confirmation }): Promise<EmailChange<null>> {
  return db.transaction(async (tx): Promise<EmailChange<null>> => {
    const person = await lockPerson(tx, input.actorId);
    if (person === undefined) return refused("Only a person has an email address here.");
    if (!confirmed(person, input.by)) return WRONG(input.by);
    if (person.email === null) return refused("You have no email address here.");
    await tx.update(actors).set({ email: null, ...NEXT_LINK_VERSION }).where(eq(actors.id, person.id));
    return { ok: true, value: null };
  });
}

/** The person a forgotten-password request names, by handle or address, when they have a verified address. */
export async function personToReset(db: DbPool, login: string): Promise<{ readonly id: string } | undefined> {
  const name = login.trim().toLowerCase();
  const byEmail = name.includes("@") && !name.startsWith("@");
  const [person] = await db.select({ id: actors.id, email: actors.email }).from(actors)
    .where(and(byEmail ? eq(actors.email, name) : actorNamed(name.replace(/^@/, "")), eq(actors.kind, "human")));
  return person?.email ? { id: person.id } : undefined;
}

/** Sends the person a link to set a new password, to their verified address. Nothing changes until it is opened. */
export async function sendPasswordReset(db: DbPool, context: EmailContext, actorId: string): Promise<void> {
  const [person] = await db.select({ handle: actors.handle, email: actors.email, version: actors.emailLinkVersion }).from(actors).where(eq(actors.id, actorId));
  if (!person?.email) return;
  const token = await signEmailLink(context.key, { purpose: "reset", actorId, version: person.version });
  await context.sender.send({
    to: person.email,
    subject: "Set a new Pier password",
    text: [
      `Someone asked to set a new password for @${person.handle} on the Pier server at ${serverName(context.origin)}.`,
      "",
      "To choose one, open this link within 30 minutes. It works once:",
      linkTo(context.origin, "reset", token),
      "",
      "If that was not you, ignore this email: your password stays as it is.",
      "With two-factor sign-in, signing in still takes your code after the new password.",
    ].join("\n"),
  });
}

/** Problems with a new password, as `setPassword` words them; undefined when it will do. */
export function passwordProblem(password: string): string | undefined {
  if ([...password].length < MIN_PASSWORD_LENGTH) return `A password has at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `A password has at most ${MAX_PASSWORD_LENGTH} characters.`;
  return undefined;
}

/**
 * Sets the password a reset link was sent for, once, and signs out every browser of the person. Two-factor
 * sign-in, recovery codes and the API token stay as they were; nobody is signed in.
 */
export async function resetPassword(db: DbPool, key: TwoFactorKey, token: string, password: string): Promise<LinkOutcome<true>> {
  const problem = passwordProblem(password);
  if (problem !== undefined) return { ok: false, message: problem };
  const link = await readEmailLink(key, "reset", token);
  if (link === undefined) return { ok: false, message: EXPIRED };
  const passwordHash = await hashPassword(password);
  return db.transaction(async (tx): Promise<LinkOutcome<true>> => {
    const person = await lockPerson(tx, link.actorId);
    if (person === undefined || person.emailLinkVersion !== link.version || person.email === null) return { ok: false, message: EXPIRED };
    await tx.update(actors).set({ passwordHash, ...NEXT_LINK_VERSION }).where(eq(actors.id, person.id));
    await tx.delete(webSessions).where(eq(webSessions.actorId, person.id));
    return { ok: true, value: true };
  });
}
