/**
 * Time-based one-time codes (RFC 6238), as authenticator apps make them: HMAC-SHA1 of the
 * 30-second step since the Unix epoch, cut to six digits. A code is accepted for the step
 * either side of now as well, for a phone whose clock is a little off.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Steps either side of now a code is still accepted for. */
const DRIFT_STEPS = 1;
/** 160 bits, as RFC 4226 recommends. */
const SECRET_BYTES = 20;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** The bytes of a base32 text, spaces and padding ignored, any case; undefined when it is not base32. */
export function base32Decode(text: string): Buffer | undefined {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const character of clean) {
    const index = BASE32.indexOf(character);
    if (index === -1) return undefined;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random secret, base32 as authenticator apps take it. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(SECRET_BYTES));
}

/** True when the text is a secret this server could have made: base32 of exactly SECRET_BYTES bytes. */
export function isTotpSecret(text: string): boolean {
  return /^[A-Z2-7]{32}$/.test(text) && base32Decode(text)?.length === SECRET_BYTES;
}

export const stepAt = (now: Date): number => Math.floor(now.getTime() / 1_000 / STEP_SECONDS);

/** The code for one step. */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, "0");
}

/** True when the text has the shape of a code: six digits, spaces ignored. */
export const looksLikeTotpCode = (text: string): boolean => /^\d{6}$/.test(text.replace(/\s/g, ""));

/**
 * The step the code is right for, near `now`, and later than `lastStep`: a code for a step
 * already used is refused, so a code seen over someone's shoulder cannot be used again.
 * Undefined when it is right for none.
 */
export function matchTotpStep(secret: Buffer, code: string, now: Date, lastStep: number | null): number | undefined {
  const typed = Buffer.from(code.replace(/\s/g, ""));
  if (typed.length !== DIGITS) return undefined;
  const current = stepAt(now);
  let matched: number | undefined;
  // Every step is checked, so the time taken says nothing about which one matched.
  for (let step = current - DRIFT_STEPS; step <= current + DRIFT_STEPS; step += 1) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), typed) && (lastStep === null || step > lastStep)) matched ??= step;
  }
  return matched;
}

/** What an authenticator app scans: the secret, and the names it shows the account under. */
export function otpauthUri(issuer: string, account: string, secret: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}
