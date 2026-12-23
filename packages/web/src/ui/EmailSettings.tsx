import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { emailOffered } from "../api/email.ts";
import { ALERT, FIELD, FIELD_HELP, FIELD_LABEL, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { toasts } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

const PANEL = "mt-3 space-y-3 rounded-xl bg-ink-50 p-4 ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-800";
const INPUT = `${FIELD} mt-1.5 w-full max-w-xs py-1.5`;

type Step = { readonly kind: "idle" } | { readonly kind: "change" } | { readonly kind: "remove" };

/**
 * Settings › Sign-in › Email (server: auth/emailRoutes.ts), shown only when the server sends email. An address
 * becomes the person's once they open the link sent to it; adding, changing and removing it take the password
 * (or the API token) again.
 */
export function EmailSettings() {
  const { api } = useSession();
  const queries = useQueryClient();
  const offered = useQuery({ queryKey: ["auth-options", "email"], queryFn: emailOffered, staleTime: Infinity }).data === true;
  const email = useQuery({ queryKey: ["me", "email"], queryFn: api.myEmail, enabled: offered });
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [sentTo, setSentTo] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  if (!offered) return null;
  const current = email.data?.email;

  const go = (next: Step): void => {
    setStep(next);
    setProblem(undefined);
  };
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
      go({ kind: "idle" });
      await queries.invalidateQueries({ queryKey: ["me", "email"] });
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };

  return (
    <div className="border-b border-ink-200 py-3 dark:border-ink-800">
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
        <div className="min-w-48 flex-1">
          <h3 className="font-semibold">Email</h3>
          <p className={FIELD_HELP} data-testid="email-state">
            {email.isError
              ? <span role="alert" className={ALERT}>{messageOf(email.error)}</span>
              : email.data === undefined
                ? "Checking…"
                : current === null
                  ? "None. With a confirmed address, you can set a new password by email if you forget yours."
                  : <><span className="font-medium text-ink-900 dark:text-ink-100">{current}</span>. If you forget your password, the sign-in page can send a link here.</>}
          </p>
          {sentTo !== undefined && (
            <p className={FIELD_HELP} data-testid="email-sent">
              A link was sent to <span className="font-medium">{sentTo}</span>. Open it within 24 hours to confirm the address
              {current === null || current === undefined ? "." : `; until then, ${current} stays.`}
            </p>
          )}
        </div>
        {email.isError && (
          <button type="button" className={OUTLINE_BUTTON} disabled={email.isFetching} onClick={() => void email.refetch()}>
            Retry
          </button>
        )}
        {step.kind === "idle" && current !== undefined && (
          <span className="flex flex-wrap gap-2">
            <button type="button" className={OUTLINE_BUTTON} onClick={() => go({ kind: "change" })}>{current === null ? "Add" : "Change"}</button>
            {current !== null && <button type="button" className={OUTLINE_BUTTON} onClick={() => go({ kind: "remove" })}>Remove</button>}
          </span>
        )}
      </div>
      {step.kind !== "idle" && (
        <Confirm
          asksForAddress={step.kind === "change"}
          busy={busy}
          problem={problem}
          onCancel={() => go({ kind: "idle" })}
          onSubmit={(address, confirmation) => void run(async () => {
            if (step.kind === "change") {
              setSentTo((await api.changeEmail({ email: address, ...confirmation })).sent_to);
            } else {
              await api.removeEmail(confirmation);
              setSentTo(undefined);
              toasts.add({ title: "Email address removed", timeout: 2500 });
            }
          })}
        />
      )}
    </div>
  );
}

/** The new address (when adding or changing), and the password or the token again. */
function Confirm({ asksForAddress, busy, problem, onCancel, onSubmit }: {
  readonly asksForAddress: boolean;
  readonly busy: boolean;
  readonly problem: string | undefined;
  onCancel(): void;
  onSubmit(address: string, confirmation: { password: string } | { token: string }): void;
}) {
  const [address, setAddress] = useState("");
  const [withToken, setWithToken] = useState(false);
  const [secret, setSecret] = useState("");
  const ready = secret !== "" && (!asksForAddress || address.includes("@"));
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!ready || busy) return;
    onSubmit(address.trim(), withToken ? { token: secret.trim() } : { password: secret });
  };
  return (
    <form className={PANEL} onSubmit={submit}>
      {asksForAddress && (
        <div>
          <label htmlFor="email-address" className={FIELD_LABEL}>Email address</label>
          <input id="email-address" type="email" autoComplete="email" autoFocus value={address} onChange={(event) => setAddress(event.target.value)} className={INPUT} />
          <p className={FIELD_HELP}>A link to confirm it goes there. Until it is opened, nothing changes.</p>
        </div>
      )}
      <div>
        <label htmlFor="email-secret" className={FIELD_LABEL}>{withToken ? "Your API token" : "Your password"}</label>
        <input
          id="email-secret"
          type="password"
          autoComplete={withToken ? "off" : "current-password"}
          autoFocus={!asksForAddress}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          className={`${INPUT} ${withToken ? "font-mono" : ""}`}
        />
        <button type="button" className={`${QUIET_BUTTON} mt-1 px-0`} onClick={() => setWithToken(!withToken)}>
          {withToken ? "Confirm with your password instead" : "No password? Confirm with your API token"}
        </button>
      </div>
      {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
      <span className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY_BUTTON} disabled={!ready || busy}>{asksForAddress ? "Send link" : "Remove address"}</button>
        <button type="button" className={QUIET_BUTTON} onClick={onCancel}>Cancel</button>
      </span>
    </form>
  );
}
