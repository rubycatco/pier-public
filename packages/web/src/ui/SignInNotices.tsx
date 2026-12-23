import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import type { LoginBody } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { signIn } from "../api/signIn.ts";
import { clearPushResume, loadPushResume } from "../pwa/pushSettings.ts";
import { offersPushResume, renewalDaysLeft, renewalNotice } from "../pwa/signInNotices.ts";
import { asksForCode, codeProblem, codeReady, typedCode } from "../twoFactor.ts";
import { ALERT, FIELD, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { SecondFactorInput } from "./SecondFactorInput.tsx";
import type { DeviceNotificationsState } from "./PushSettings.tsx";
import { messageOf, useSession } from "./session.ts";

const BAR =
  "flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 border-b border-amber-300/60 bg-amber-50 px-4 py-1.5 text-center text-xs text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/70 dark:text-amber-100";
const BAR_BUTTON =
  "rounded bg-amber-900 px-2 py-0.5 font-medium text-amber-50 transition-colors hover:bg-amber-800 disabled:opacity-60 dark:bg-amber-200 dark:text-amber-950 dark:hover:bg-white";
const BAR_QUIET = "font-medium underline decoration-amber-600/70 underline-offset-2 hover:decoration-2 dark:decoration-amber-400";

/** When this device's sign-in ends: the workspace's `["me"]`, which the page's own refresh asks again when the page comes back into view. */
function useSignInExpiry(): string | undefined {
  const { api } = useSession();
  return useQuery({ queryKey: ["me"], queryFn: () => api.me() }).data?.session_expires_at;
}

/** From seven days before this device's sign-in ends: sign in again here, and notifications stay on. */
function RenewalNotice({ notificationsOn }: { readonly notificationsOn: boolean }) {
  const { me, signedInAgain } = useSession();
  const expiresAt = useSignInExpiry();
  const [open, setOpen] = useState(false);
  const [withToken, setWithToken] = useState(false);
  const [secret, setSecret] = useState("");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string>();
  /** With two-factor sign-in, the code typed once the server asked for it: the password or token waits here meanwhile. */
  const [code, setCode] = useState<string>();
  const daysLeft = renewalDaysLeft(expiresAt, Date.now());
  if (daysLeft === undefined) return null;
  const ready = secret !== "" && (code === undefined || codeReady(code));
  const close = (): void => { setOpen(false); setSecret(""); setCode(undefined); setProblem(undefined); };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!ready || checking) return;
    const first: LoginBody = withToken ? { token: secret.trim() } : { handle: me.handle, password: secret };
    const body: LoginBody = code === undefined ? first : { ...first, code: typedCode(code) };
    setChecking(true);
    setProblem(undefined);
    try {
      // On failure nothing changes: the current sign-in goes on until it ends.
      await signIn(body);
      // The page stays (see `signedInAgain`): so does this notice, for the next time it is due.
      close();
      setChecking(false);
      signedInAgain();
      return;
    } catch (error) {
      if (asksForCode(error)) setCode("");
      else if (code !== undefined) setProblem(codeProblem(error, messageOf));
      else setProblem(error instanceof ApiError && error.code === "UNAUTHENTICATED"
        ? withToken ? "The server knows no person with this token." : "Wrong password."
        : messageOf(error));
    }
    setChecking(false);
  };

  return (
    <div role="status" className={BAR}>
      <span>{renewalNotice(daysLeft, notificationsOn)}</span>
      {open ? (
        <form onSubmit={(event) => void submit(event)} className="flex flex-wrap items-center justify-center gap-2">
          {code === undefined ? (
            <>
              <label htmlFor="renew-secret" className="sr-only">{withToken ? "API token" : `Password for @${me.handle}`}</label>
              <input
                id="renew-secret"
                type="password"
                autoComplete={withToken ? "off" : "current-password"}
                autoFocus
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                placeholder={withToken ? "pier_usr_…" : `Password for @${me.handle}`}
                className={`${FIELD} w-48 py-0.5`}
              />
            </>
          ) : (
            <>
              <label htmlFor="renew-code" className="sr-only">Two-factor code</label>
              <SecondFactorInput id="renew-code" value={code} onChange={setCode} className={`${FIELD} w-48 py-0.5`} compact />
            </>
          )}
          <button type="submit" disabled={!ready || checking} className={PRIMARY_BUTTON}>
            {checking ? "Checking…" : code === undefined ? "Sign in" : "Verify"}
          </button>
          {code === undefined && (
            <button type="button" className={QUIET_BUTTON} onClick={() => { setWithToken(!withToken); setSecret(""); setProblem(undefined); }}>
              {withToken ? "Use password" : "Use API token"}
            </button>
          )}
          <button type="button" className={QUIET_BUTTON} onClick={close}>
            Cancel
          </button>
          {problem !== undefined && <p role="alert" className={`${ALERT} w-full text-xs`}>{problem}</p>}
        </form>
      ) : (
        <button type="button" className={BAR_BUTTON} onClick={() => setOpen(true)}>
          Sign in again
        </button>
      )}
    </div>
  );
}

/** After a sign-in that could not keep this device's notifications: turn them back on in one step. */
function ResumeNotice({ notifications }: { readonly notifications: DeviceNotificationsState }) {
  const { me } = useSession();
  const [dismissed, setDismissed] = useState(false);
  // Read on every render: checking this device's notifications, or turning them on, re-renders this.
  const record = loadPushResume();
  const permission = typeof Notification === "undefined" ? undefined : Notification.permission;
  const { supported, enabled } = notifications;
  if (dismissed || record === undefined || !offersPushResume(record, { actorId: me.id, supported, enabled, permission })) return null;
  return (
    <div role="status" className={BAR}>
      <span>Notifications on this device turned off when you signed in again.</span>
      <span className="inline-flex items-center gap-2">
        <button type="button" disabled={notifications.busy} className={BAR_BUTTON} onClick={() => void notifications.save(false, record.preview)}>
          Turn back on
        </button>
        <button type="button" className={BAR_QUIET} onClick={() => { clearPushResume(); setDismissed(true); }}>
          Not now
        </button>
      </span>
      {notifications.error !== "" && <p role="alert" className={`${ALERT} w-full text-xs`}>{notifications.error}</p>}
    </div>
  );
}

export interface SignInNoticesProps {
  readonly notifications: DeviceNotificationsState;
}

/** Notices about this device's sign-in, shown above the open conversation. */
export function SignInNotices({ notifications }: SignInNoticesProps) {
  return (
    <>
      <ResumeNotice notifications={notifications} />
      <RenewalNotice notificationsOn={notifications.enabled} />
    </>
  );
}
