import { useEffect, useState, type FormEvent } from "react";

import type { LoginBody, LoginResponse } from "@pier/shared/protocol";

import { ApiError, withRequestDeadline } from "../api/client.ts";
import { signIn } from "../api/signIn.ts";
import { asksForCode, codeProblem, codeReady, typedCode } from "../twoFactor.ts";
import { ALERT, FIELD, PRIMARY_BUTTON, QUIET_BUTTON, Wordmark, FIELD_LABEL } from "./bits.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { SecondFactorInput } from "./SecondFactorInput.tsx";
import { messageOf } from "./session.ts";

export interface LoginProps {
  /** Why the user is here again, when they did not ask to be. */
  readonly notice: string | undefined;
  onSignedIn(answer: LoginResponse): void;
}

const INPUT = `${FIELD} mt-1.5 w-full py-2`;

// Loaded only when asked for: most sign-ins never need it.
const LazyForgotPassword = createLazyComponent(async () => (await import("./ForgotPassword.tsx")).ForgotPassword);

/**
 * Signs in with a handle and password, or with an API token. Either way the server keeps the page signed in with a cookie.
 * For a person with two-factor sign-in the server then asks for a code, and the form sends the password or token again
 * with it: they stay only in this form's memory, and going back clears them.
 */
export function Login({ notice, onSignedIn }: LoginProps) {
  const [withToken, setWithToken] = useState(false);
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string>();
  /** The code typed, once the server asked for one; undefined before. */
  const [code, setCode] = useState<string>();
  /** The server sends email, so a forgotten password can be reset by it. */
  const [canReset, setCanReset] = useState(false);
  const [forgot, setForgot] = useState(false);

  useEffect(() => {
    let current = true;
    // `GET /auth/options` (api/email.ts asks the same; not imported here, to keep it out of the first load).
    void withRequestDeadline(signal => fetch("/auth/options", { signal })
      .then((response) => (response.ok ? (response.json() as Promise<{ email?: unknown }>) : undefined)))
      .then((options) => current && setCanReset(options?.email === true), () => undefined);
    return () => {
      current = false;
    };
  }, []);

  const first: LoginBody | undefined = withToken
    ? token.trim() === ""
      ? undefined
      : { token: token.trim() }
    : handle.trim() === "" || password === ""
      ? undefined
      : { handle: handle.trim(), password };
  const body: LoginBody | undefined = first === undefined || code === undefined ? first : codeReady(code) ? { ...first, code: typedCode(code) } : undefined;

  const back = (): void => {
    setCode(undefined);
    setPassword("");
    setToken("");
    setProblem(undefined);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (body === undefined || checking) return;
    setChecking(true);
    setProblem(undefined);
    try {
      return onSignedIn(await signIn(body));
    } catch (error) {
      if (asksForCode(error)) {
        setCode("");
      } else if (code !== undefined) {
        setProblem(codeProblem(error, messageOf));
      } else setProblem(
        error instanceof ApiError && error.code === "UNAUTHENTICATED"
          ? withToken
            ? "The server knows no person with this token. Agents' tokens do not sign in here."
            : "Wrong handle or password."
          : messageOf(error),
      );
    }
    setChecking(false);
  };

  if (forgot) {
    return (
      <LazySlot resetKey="forgot-password" label="this page">
        <LazyForgotPassword initial={handle.trim()} onBack={() => setForgot(false)} />
      </LazySlot>
    );
  }

  return (
    <div className="flex h-full flex-col items-center overflow-y-auto bg-ink-100 px-4 pt-[max(1rem,var(--safe-top))] pb-[max(1rem,var(--safe-bottom))] dark:bg-ink-950">
      <div className="my-auto flex w-full max-w-sm flex-col items-center">
        <p className="mb-6">
          <Wordmark large />
        </p>
        <form
          onSubmit={(event) => void submit(event)}
          className="w-full rounded-2xl bg-white p-5 shadow-sm ring-1 ring-ink-200 sm:p-7 dark:bg-ink-900 dark:ring-ink-800"
        >
        <h1 className="font-sans text-xl leading-tight font-semibold tracking-tight">{code === undefined ? "Sign in" : "Two-factor sign-in"}</h1>
        {notice !== undefined && (
          <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm break-words text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {notice}
          </p>
        )}
        {code !== undefined ? (
          <>
            <label htmlFor="code" className={`${FIELD_LABEL} mt-5`}>
              Code
            </label>
            <SecondFactorInput id="code" value={code} onChange={setCode} className={INPUT} />
          </>
        ) : withToken ? (
          <>
            <label htmlFor="token" className={`${FIELD_LABEL} mt-5`}>
              API token
            </label>
            <input
              id="token"
              type="password"
              autoComplete="off"
              autoFocus
              spellCheck={false}
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="pier_usr_…"
              className={`${INPUT} font-mono`}
            />
          </>
        ) : (
          <>
            <label htmlFor="handle" className={`${FIELD_LABEL} mt-5`}>
              Handle
            </label>
            <input
              id="handle"
              autoComplete="username"
              autoFocus
              spellCheck={false}
              value={handle}
              onChange={(event) => setHandle(event.target.value)}
              placeholder="owner"
              className={INPUT}
            />
            <label htmlFor="password" className={`${FIELD_LABEL} mt-4`}>
              Password
            </label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className={INPUT}
            />
          </>
        )}
        {problem !== undefined && (
          <p role="alert" className={`${ALERT} mt-3`}>
            {problem}
          </p>
        )}
        <button type="submit" disabled={body === undefined || checking} className={`${PRIMARY_BUTTON} mt-5 w-full py-2 text-sm`}>
          {checking ? "Checking…" : code === undefined ? "Sign in" : "Verify"}
        </button>
        {code === undefined ? (
          <>
            <button
              type="button"
              className={`${QUIET_BUTTON} mt-2 w-full`}
              onClick={() => {
                setWithToken(!withToken);
                setProblem(undefined);
              }}
            >
              {withToken ? "Sign in with a password instead" : "Sign in with an API token instead"}
            </button>
            {canReset && !withToken && (
              <button type="button" className={`${QUIET_BUTTON} mt-1 w-full`} onClick={() => setForgot(true)}>
                Forgot password?
              </button>
            )}
          </>
        ) : (
          <button type="button" className={`${QUIET_BUTTON} mt-2 w-full`} onClick={back}>
            Back
          </button>
        )}
        <p className="mt-5 border-t border-ink-100 pt-4 text-xs leading-relaxed text-ink-500 dark:border-ink-800 dark:text-ink-400">
          Set a password with <code className="font-mono">pier-server password &lt;handle&gt;</code>. The page keeps you signed in with a
          cookie for 30 days; it never stores your token.
        </p>
        </form>
      </div>
    </div>
  );
}
