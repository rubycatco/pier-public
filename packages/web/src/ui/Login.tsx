import { useState, type FormEvent } from "react";

import type { LoginBody, MeResponse } from "@pier/shared/protocol";

import { ApiError, signIn } from "../api/client.ts";
import { ALERT, FIELD, PRIMARY_BUTTON, QUIET_BUTTON, Wordmark } from "./bits.tsx";
import { messageOf } from "./session.ts";

export interface LoginProps {
  /** Why the user is here again, when they did not ask to be. */
  readonly notice: string | undefined;
  onSignedIn(actor: MeResponse["actor"]): void;
}

const INPUT = `${FIELD} mt-1.5 w-full py-2`;
const LABEL = "block text-[13px] font-medium text-ink-700 dark:text-ink-300";

/** Signs in with a handle and password, or with an API token. Either way the server keeps the page signed in with a cookie. */
export function Login({ notice, onSignedIn }: LoginProps) {
  const [withToken, setWithToken] = useState(false);
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string>();

  const body: LoginBody | undefined = withToken
    ? token.trim() === ""
      ? undefined
      : { token: token.trim() }
    : handle.trim() === "" || password === ""
      ? undefined
      : { handle: handle.trim(), password };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (body === undefined || checking) return;
    setChecking(true);
    setProblem(undefined);
    try {
      return onSignedIn((await signIn(body)).actor);
    } catch (error) {
      setProblem(
        error instanceof ApiError && error.code === "UNAUTHENTICATED"
          ? withToken
            ? "The server knows no person with this token. Agents' tokens do not sign in here."
            : "Wrong handle or password."
          : messageOf(error),
      );
    }
    setChecking(false);
  };

  return (
    <div className="flex h-full flex-col items-center overflow-y-auto bg-ink-100 px-4 pt-[max(1rem,var(--safe-top))] pb-[max(1rem,var(--safe-bottom))] dark:bg-ink-950">
      <div className="my-auto flex w-full max-w-sm flex-col items-center">
        <p aria-hidden="true" className="mb-7">
          <Wordmark large />
        </p>
        <form
          onSubmit={(event) => void submit(event)}
          className="w-full rounded-xl bg-white p-7 shadow-sm ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-800"
        >
        <h1 className="text-lg font-semibold tracking-tight">Sign in</h1>
        {notice !== undefined && (
          <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm break-words text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            {notice}
          </p>
        )}
        {withToken ? (
          <>
            <label htmlFor="token" className={`${LABEL} mt-5`}>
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
            <label htmlFor="handle" className={`${LABEL} mt-5`}>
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
            <label htmlFor="password" className={`${LABEL} mt-4`}>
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
          {checking ? "Checking…" : "Sign in"}
        </button>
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
        <p className="mt-5 border-t border-ink-100 pt-4 text-xs leading-relaxed text-ink-400 dark:border-ink-800">
          Set a password with <code className="font-mono">pier-server password &lt;handle&gt;</code>. The page keeps you signed in with a
          cookie for 30 days; it never stores your token.
        </p>
        </form>
      </div>
    </div>
  );
}
