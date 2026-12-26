import { useState } from "react";

import { ALERT, FIELD_HELP, FIELD_LABEL, SHEET_BUTTON, SHEET_FIELD, SHEET_LINK_BUTTON } from "@pier/design/bits";

import { forgotPassword } from "../api/email.ts";
import { AuthCard } from "./AuthCard.tsx";
import { messageOf } from "./session.ts";

/**
 * Asks for a link to set a new password, by handle or email address. The server answers the same whoever it
 * names (auth/emailRoutes.ts), so this page says the same too.
 */
export function ForgotPassword({ initial, onBack }: { readonly initial: string; onBack(): void }) {
  const [login, setLogin] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [sent, setSent] = useState(false);

  if (sent) {
    return (
      <AuthCard title="Check your email" onSubmit={onBack}>
        <p className={`${FIELD_HELP} mt-4`} data-testid="forgot-sent">
          If that account has a confirmed email address, a link to set a new password is on its way. It works for 30 minutes. Look in your spam
          folder too. If nothing arrives, try again in an hour, or ask whoever runs this server to set a password with{" "}
          <code className="font-mono">pier-server password</code>.
        </p>
        <button type="submit" className={`${SHEET_BUTTON} mt-5 w-full`}>Back to sign in</button>
      </AuthCard>
    );
  }
  const submit = async (): Promise<void> => {
    if (login.trim() === "" || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await forgotPassword(login.trim());
      setSent(true);
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };
  return (
    <AuthCard title="Forgot password" onSubmit={() => void submit()}>
      <label htmlFor="forgot-login" className={`${FIELD_LABEL} mt-5`}>Handle or email address</label>
      <input
        id="forgot-login"
        required
        pattern=".*\S.*"
        autoComplete="username"
        autoFocus
        spellCheck={false}
        value={login}
        onChange={(event) => setLogin(event.target.value)}
        className={`${SHEET_FIELD} mt-1.5 w-full`}
      />
      <p className={FIELD_HELP}>A link to set a new password goes to the email address confirmed in your Settings.</p>
      {problem !== undefined && <p role="alert" className={`${ALERT} mt-3`}>{problem}</p>}
      <button type="submit" disabled={busy} className={`${SHEET_BUTTON} mt-5 w-full`}>
        {busy ? "Sending…" : "Send link"}
      </button>
      <button type="button" className={`${SHEET_LINK_BUTTON} mt-2 w-full`} onClick={onBack}>Back to sign in</button>
    </AuthCard>
  );
}
