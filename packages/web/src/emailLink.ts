/**
 * The pages an emailed link opens: `/#reset-password=<token>` and `/#verify-email=<token>` (server: auth/email.ts).
 * The token is after `#`, so it never reaches the server's logs or another site's `Referer`.
 */

export interface EmailLink {
  readonly kind: "reset" | "verify";
  readonly token: string;
}

const LINK = /^#(reset-password|verify-email)=([A-Za-z0-9_.-]{1,1000})$/;

/** The link a location's hash opens, or undefined for any other page. */
export function emailLinkOf(hash: string): EmailLink | undefined {
  const match = LINK.exec(hash);
  if (match === null) return undefined;
  return { kind: match[1] === "reset-password" ? "reset" : "verify", token: match[2]! };
}
