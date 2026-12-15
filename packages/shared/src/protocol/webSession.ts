// How the web page signs in: `POST /auth/login` and the two halves of a sign-in.
import type { MeResponse } from "./index.ts";

/**
 * `POST /auth/login`: a person signs the page in with their handle and
 * password, or with their API token. Either way the answer sets the session
 * cookie and is `LoginResponse`.
 */
export type LoginBody = ({ readonly handle: string; readonly password: string } | { readonly token: string }) & {
  /**
   * For a person with two-factor sign-in: the code their authenticator app shows, or one of their recovery codes.
   * Without it the server answers `SECOND_FACTOR_REQUIRED` once the password or token is right; send both again with it.
   */
  readonly code?: string | undefined;
  /** Keep this installation's notifications when the page's sign-in sent along (cookie and key) is the same person's and lasts. */
  readonly push_installation?: string | undefined;
};

/**
 * A page's sign-in is two random halves, both needed. The cookie holds one, HttpOnly. The page keeps the other
 * in its own storage and sends it in this header: a browser sends the cookie to every port of the host, so a
 * program on another port gets the cookie when the page there is opened, but never this half.
 */
export const SESSION_COOKIE = "pier_session";
export const SESSION_KEY_HEADER = "x-pier-session-key";

/** What `GET /api/me` adds for a request the page's sign-in made; absent for a request with a token. */
export interface WebSessionMe {
  /** When the page's sign-in ends (ISO 8601). */
  readonly session_expires_at?: string | undefined;
  /** Two-factor sign-in: how many recovery codes are left (0 when all are used), or null when it is off. */
  readonly two_factor_recovery_codes_left?: number | null | undefined;
}

/** `POST /auth/login`: who signed in, and the half of the sign-in the page keeps. */
export interface LoginResponse extends MeResponse {
  readonly session_key: string;
  /** True when the `push_installation`'s notifications moved to this sign-in. */
  readonly push_kept?: boolean | undefined;
}

// Two-factor sign-in, managed only from a signed-in page (`/api/me/two-factor/*`).

/** `POST /api/me/two-factor/setup`: a new secret for the authenticator app. Nothing is stored until it is turned on. */
export interface TwoFactorSetupResponse {
  /** Base32, for typing into the app by hand. */
  readonly secret: string;
  /** What the app scans, as a QR code. */
  readonly otpauth_uri: string;
}

/**
 * `POST /api/me/two-factor/enable`: the secret from setup, a code from the app, and the person's password
 * (or their API token, for a person without one). Signs out the person's other browsers.
 */
export type TwoFactorEnableBody = { readonly secret: string; readonly code: string } & ({ readonly password: string } | { readonly token: string });

/** `POST /api/me/two-factor/recovery-codes` and `POST /api/me/two-factor/disable`: a code from the app, or a recovery code. */
export interface TwoFactorCodeBody {
  readonly code: string;
}

/** The recovery codes, shown this once: `enable` and `recovery-codes` answer with them. */
export interface TwoFactorRecoveryCodesResponse {
  readonly recovery_codes: readonly string[];
}

// Email: a verified address, and setting a new password by a link sent to it. Offered only when the server sends email.

/** `GET /auth/options`, before signing in: what the sign-in page may offer. */
export interface AuthOptionsResponse {
  /** The server sends email: a person may add an address, and reset a forgotten password by it. */
  readonly email: boolean;
}

/** `GET /api/me/email`: the person's verified address, or null. */
export interface EmailResponse {
  readonly email: string | null;
}

/** How a person confirms a change to their address: their password, or their API token if they have no password. */
export type EmailConfirmation = { readonly password: string } | { readonly token: string };

/** `POST /api/me/email`: sends a link to the address; it becomes theirs once opened. Answers `{ sent_to }`. */
export type EmailChangeBody = { readonly email: string } & EmailConfirmation;

/** `POST /api/me/email/remove`: removes the address. Answers `EmailResponse`. */
export type EmailRemoveBody = EmailConfirmation;

/** `POST /auth/email/verify`: the token from the link. Answers `EmailResponse`. */
export interface VerifyEmailBody {
  readonly token: string;
}

/** `POST /auth/password/forgot`: a handle or an address. Always answers `{ ok: true }`, whoever it names. */
export interface ForgotPasswordBody {
  readonly login: string;
}

/** `POST /auth/password/reset`: the token from the link, and the new password. Signs out every browser; signs nobody in. */
export interface ResetPasswordBody {
  readonly token: string;
  readonly password: string;
}
