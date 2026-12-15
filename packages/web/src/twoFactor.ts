/**
 * Two-factor sign-in on the page (server: auth/twoFactor.ts): what the sign-in forms and
 * Settings decide, apart from how they look.
 */

import { ApiError } from "./api/client.ts";

/** True when the server checked the password or token and now wants the code as well. */
export const asksForCode = (error: unknown): boolean => error instanceof ApiError && error.code === "SECOND_FACTOR_REQUIRED";

/** What to say when the code step failed: the server says whether the code was wrong or a limit was hit. */
export function codeProblem(error: unknown, fallback: (error: unknown) => string): string {
  if (error instanceof ApiError && (error.code === "UNAUTHENTICATED" || error.code === "TOO_MANY_ATTEMPTS")) return error.message;
  return fallback(error);
}

/** A typed code as sent: spaces inside an authenticator code dropped, a recovery code kept as typed. */
export function typedCode(text: string): string {
  const trimmed = text.trim();
  return /^[\d\s]+$/.test(trimmed) ? trimmed.replace(/\s/g, "") : trimmed;
}

/** True when the typed text could be sent: six digits, or something long enough to be a recovery code. */
export const codeReady = (text: string): boolean => /^\d{6}$/.test(typedCode(text)) || typedCode(text).replace(/[^0-9a-z]/gi, "").length >= 16;

/** The recovery codes as a text file to keep. */
export function recoveryCodesFile(handle: string, host: string, codes: readonly string[]): string {
  return [
    `Pier recovery codes for @${handle} on ${host}`,
    "",
    "Each code signs you in once instead of a code from your authenticator app.",
    "Keep them somewhere safe, apart from your phone.",
    "",
    ...codes,
    "",
  ].join("\n");
}

/** What Settings says about the recovery codes left; undefined while two-factor sign-in is off. */
export function recoveryCodesNote(left: number | null | undefined): string | undefined {
  if (left === null || left === undefined) return undefined;
  if (left === 0) return "No recovery codes left. Make new ones, or a lost phone keeps you out.";
  return `${left} recovery ${left === 1 ? "code" : "codes"} left.${left <= 3 ? " Make new ones soon." : ""}`;
}

/** The secret in groups of four, easier to type into an app by hand. */
export const groupedSecret = (secret: string): string => secret.match(/.{1,4}/g)?.join(" ") ?? secret;

/** An SVG path that draws the dark modules of a QR code, one unit square each. */
export function qrPath(modules: readonly (readonly boolean[])[]): string {
  const parts: string[] = [];
  modules.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
  }));
  return parts.join("");
}
