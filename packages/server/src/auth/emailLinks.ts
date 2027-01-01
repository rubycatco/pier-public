/**
 * The tokens in the links Pier emails (auth/email.ts): to verify an address, and to set a new password.
 * Nothing about a link is stored. A token is its contents and an HMAC-SHA256 of them:
 *
 *   <base64url of {"p": purpose, "a": actor id, "v": email link version, "x": expiry, "e": address}>.<base64url of the HMAC>
 *
 * The person's `email_link_version` (in `actors`) goes up when an address is verified or removed, when a password
 * is set, and when two-factor sign-in is turned on or off, in the same transaction, under the person's row lock that also checks a link. So a link
 * works once, and every link sent before such a change stops working, without a table of them.
 *
 * The HMAC key is derived (HKDF) from the key file in the data directory that two-factor sign-in already
 * keeps (twoFactorKey.ts): nothing more to configure. Losing it only ends the links sent so far.
 */

import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import type { TwoFactorKey } from "./twoFactorKey.ts";

export type EmailLinkPurpose = "verify" | "reset";

/** How long a link works. */
export const EMAIL_LINK_MINUTES: Record<EmailLinkPurpose, number> = { verify: 24 * 60, reset: 30 };

export interface EmailLink {
  readonly purpose: EmailLinkPurpose;
  readonly actorId: string;
  readonly version: number;
  /** The address to verify; only in a verify link. */
  readonly email?: string | undefined;
}

/** A token longer than this is not one of ours. */
export const MAX_EMAIL_LINK_TOKEN_LENGTH = 1_000;

const linkKey = (fileKey: Buffer): Buffer => Buffer.from(hkdfSync("sha256", fileKey, Buffer.alloc(0), "pier email links v1", 32));
const mac = (key: Buffer, body: string): Buffer => createHmac("sha256", key).update(body).digest();

export async function signEmailLink(key: TwoFactorKey, link: EmailLink, now = new Date()): Promise<string> {
  const expires = Math.floor(now.getTime() / 1_000) + EMAIL_LINK_MINUTES[link.purpose] * 60;
  const payload = { p: link.purpose, a: link.actorId, v: link.version, x: expires, ...(link.email === undefined ? {} : { e: link.email }) };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${mac(linkKey(await key.readOrCreate()), body).toString("base64url")}`;
}

/**
 * The link a token stands for, when this server signed it for `purpose` and it has not expired; otherwise undefined.
 * Whether it is still the person's current link (its version) is for the caller to check, under the row lock.
 */
export async function readEmailLink(key: TwoFactorKey, purpose: EmailLinkPurpose, token: string, now = new Date()): Promise<EmailLink | undefined> {
  if (token.length > MAX_EMAIL_LINK_TOKEN_LENGTH) return undefined;
  const [body, signature, extra] = token.trim().split(".");
  if (body === undefined || signature === undefined || extra !== undefined) return undefined;
  const fileKey = await key.read();
  if (fileKey === undefined) return undefined;
  const given = Buffer.from(signature, "base64url");
  const expected = mac(linkKey(fileKey), body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  let payload: { p?: unknown; a?: unknown; v?: unknown; x?: unknown; e?: unknown };
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof payload;
  } catch {
    return undefined;
  }
  const { p, a, v, x, e } = payload;
  if (p !== purpose || typeof a !== "string" || typeof v !== "number" || typeof x !== "number") return undefined;
  if (x * 1_000 <= now.getTime()) return undefined;
  if (purpose === "verify" && typeof e !== "string") return undefined;
  return { purpose, actorId: a, version: v, ...(typeof e === "string" ? { email: e } : {}) };
}
