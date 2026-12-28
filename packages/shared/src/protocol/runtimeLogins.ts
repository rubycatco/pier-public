/**
 * Signing a runtime on a machine in to an account by a one-time code (T-2265): the owner starts it in Pier, opens the
 * link on any device and confirms the code there, and the runtime on that machine is signed in, in place of the account
 * it was on. The runtime itself runs the sign-in (OAR's `Runtime.login`); Pier passes the link and the code on to the
 * owner and stores neither, nor any credential. The machine's daemon keeps the sign-in while it waits, so a page that
 * closes, a connection that drops and a server that restarts do not end it. There is one at a time for a runtime on a
 * machine.
 *
 * `runtime:login_request` starts or cancels one, and `runtime:login` says how it stands: `waiting` with the link and the
 * code, again on every later connection while it waits, then how it ended, without them. A daemon that says
 * `RUNTIME_LOGIN_FEATURE` understands them. Another runtime that signs in by a code is an entry in `LOGIN_RUNTIMES`, and
 * the daemon must drive it (daemon/src/runtime/oarSignIn.ts).
 */

/** The daemon says it understands `runtime:login_request`. */
export const RUNTIME_LOGIN_FEATURE = "runtime_login";

/** What Pier knows of a runtime's sign-in by code. */
export interface LoginRuntime {
  /** Where its vendor's page for the code is: a link to anywhere else is not shown to the owner. */
  readonly origin: string;
  /** How long a code can be used, where the runtime does not say. */
  readonly codeLastsMs: number;
}

/** The runtimes Pier signs in by a code. */
export const LOGIN_RUNTIMES: Readonly<Record<string, LoginRuntime>> = {
  codex: { origin: "https://auth.openai.com", codeLastsMs: 15 * 60_000 },
  // Grok does not say how long its code lasts: this is how long OAR waits for it to be confirmed.
  grok: { origin: "https://accounts.x.ai", codeLastsMs: 15 * 60_000 },
};

export const loginRuntime = (runtime: string): LoginRuntime | undefined => (Object.hasOwn(LOGIN_RUNTIMES, runtime) ? LOGIN_RUNTIMES[runtime] : undefined);

/** Whether `url` is a page of the vendor's that signs the runtime in: https, and at the origin Pier knows. */
export function isLoginUrl(runtime: string, url: string): boolean {
  const known = loginRuntime(runtime);
  if (known === undefined || !URL.canParse(url)) return false;
  const { origin, username, password } = new URL(url);
  return origin === known.origin && username === "" && password === "";
}

/** What one report may hold. */
export const RUNTIME_LOGIN_LIMITS = {
  url: 500,
  code: 50,
  /** The email and the plan. */
  text: 300,
  /** What the runtime says beside the code, and why a sign-in failed. */
  reason: 500,
} as const;

/**
 * `waiting`: for the owner to confirm the code. `signed_in`: the runtime says it is signed in. `failed` and `cancelled`:
 * it did not say so. Once a code was given out, neither proves that the account is the one before: Codex stores the new
 * sign-in before it has checked it, and may fail after. `unknown`: nobody could say how it ended.
 */
export const RUNTIME_LOGIN_STATUSES = ["waiting", "signed_in", "failed", "cancelled", "unknown"] as const;
export type RuntimeLoginStatus = (typeof RUNTIME_LOGIN_STATUSES)[number];

// --- Server to daemon ---

/** `start` where one is waiting already joins that one, which is reported under its own `login_id`. */
export interface RuntimeLoginRequestFrame {
  readonly type: "runtime:login_request";
  readonly login_id: string;
  readonly runtime: string;
  readonly action: "start" | "cancel";
}

// --- Daemon to server ---

export interface RuntimeLoginFrame {
  readonly type: "runtime:login";
  readonly login_id: string;
  readonly runtime: string;
  readonly status: RuntimeLoginStatus;
  /** With `waiting` only, as the three below: a frame that says how it ended is kept on the daemon's disk until the server has it. */
  readonly verification_url?: string | undefined;
  readonly user_code?: string | undefined;
  /** How much longer the code can be used. */
  readonly expires_in_ms?: number | undefined;
  /** What the runtime says the owner needs for it, such as a setting of the account. */
  readonly note?: string | undefined;
  /** With `signed_in`, where the runtime said. */
  readonly email?: string | undefined;
  readonly plan?: string | undefined;
  readonly reason?: string | undefined;
}

// --- HTTP ---

export interface RuntimeLoginDto {
  /** Names this sign-in: cancelling one says which. */
  readonly id: string;
  readonly status: RuntimeLoginStatus;
  /** While it waits and the code can still be used. */
  readonly verification_url?: string | undefined;
  readonly user_code?: string | undefined;
  readonly expires_at?: string | undefined;
  /** To show beside the code. */
  readonly note?: string | undefined;
  /** With `signed_in`: the account that sign-in was for. The account the runtime is on now is its usage's. */
  readonly email?: string | undefined;
  readonly plan?: string | undefined;
  /** What happened, in a sentence to show. */
  readonly message?: string | undefined;
}

/**
 * The answer to `POST` and `GET /api/runners/:id/runtime-logins/:runtime` and to `DELETE` of one below it: the sign-in
 * that waits, else the last one that ended since the server started, else null.
 */
export interface RuntimeLoginResponse {
  readonly runner_id: string;
  readonly runtime: string;
  readonly login: RuntimeLoginDto | null;
}
