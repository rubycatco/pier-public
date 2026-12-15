import { useEffect, useRef, useState } from "react";

import { resetPassword, verifyEmail } from "../api/email.ts";
import type { EmailLink } from "../emailLink.ts";
import { AuthCard } from "./AuthCard.tsx";
import { ALERT, FIELD, FIELD_HELP, FIELD_LABEL, PRIMARY_BUTTON } from "./bits.tsx";
import { messageOf } from "./session.ts";

const INPUT = `${FIELD} mt-1.5 w-full py-2`;
const MIN_PASSWORD_LENGTH = 8;

/** Leaves the link's page for the app, without the token in the address or the history. */
function leave(): void {
  window.location.replace("/");
}

/** What an emailed link opens: setting a new password, or confirming an address. Either way, signed in or not. */
export function EmailLinkPage({ link }: { readonly link: EmailLink }) {
  return link.kind === "reset" ? <ResetPassword token={link.token} /> : <VerifyEmail token={link.token} />;
}

function ResetPassword({ token }: { readonly token: string }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [done, setDone] = useState(false);
  const ready = [...password].length >= MIN_PASSWORD_LENGTH && password === again;

  if (done) {
    return (
      <AuthCard title="Password set" onSubmit={leave}>
        <p className={`${FIELD_HELP} mt-4`}>
          Sign in with your new password. Every browser you were signed in on is signed out. With two-factor sign-in, signing in still takes your code.
        </p>
        <button type="submit" autoFocus className={`${PRIMARY_BUTTON} mt-5 w-full py-2 text-sm`}>Go to sign in</button>
      </AuthCard>
    );
  }
  const submit = async (): Promise<void> => {
    if (!ready || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await resetPassword(token, password);
      setDone(true);
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };
  return (
    <AuthCard title="Set a new password" onSubmit={() => void submit()}>
      <label htmlFor="new-password" className={`${FIELD_LABEL} mt-5`}>New password</label>
      <input id="new-password" type="password" autoComplete="new-password" autoFocus value={password} onChange={(event) => setPassword(event.target.value)} className={INPUT} />
      <label htmlFor="new-password-again" className={`${FIELD_LABEL} mt-4`}>Type it again</label>
      <input id="new-password-again" type="password" autoComplete="new-password" value={again} onChange={(event) => setAgain(event.target.value)} className={INPUT} />
      <p className={FIELD_HELP}>
        {password !== "" && [...password].length < MIN_PASSWORD_LENGTH
          ? `At least ${MIN_PASSWORD_LENGTH} characters.`
          : again !== "" && again !== password
            ? "The two do not match."
            : "Setting it signs you out of every browser."}
      </p>
      {problem !== undefined && <p role="alert" className={`${ALERT} mt-3`}>{problem}</p>}
      <button type="submit" disabled={!ready || busy} className={`${PRIMARY_BUTTON} mt-5 w-full py-2 text-sm`}>
        {busy ? "Setting…" : "Set password"}
      </button>
    </AuthCard>
  );
}

function VerifyEmail({ token }: { readonly token: string }) {
  const [outcome, setOutcome] = useState<{ readonly email: string } | { readonly problem: string }>();
  // Once, also under StrictMode's second mount: the link works once.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    verifyEmail(token).then(
      ({ email }) => setOutcome({ email: email ?? "" }),
      (error: unknown) => setOutcome({ problem: messageOf(error) }),
    );
  }, [token]);
  return (
    <AuthCard title={outcome === undefined ? "Confirming…" : "email" in outcome ? "Email address confirmed" : "Not confirmed"} onSubmit={leave}>
      {outcome !== undefined && (
        <>
          {"email" in outcome ? (
            <p className={`${FIELD_HELP} mt-4`}>
              <span className="font-medium">{outcome.email}</span> is now your address. A link to set a new password can be sent there from the sign-in page.
            </p>
          ) : (
            <p role="alert" className={`${ALERT} mt-4`}>{outcome.problem}</p>
          )}
          <button type="submit" autoFocus className={`${PRIMARY_BUTTON} mt-5 w-full py-2 text-sm`}>Continue to Pier</button>
        </>
      )}
    </AuthCard>
  );
}
