import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { encode } from "uqr";

import type { TwoFactorSetupResponse } from "@pier/shared/protocol";
import { ALERT, DANGER_BUTTON, FIELD, FIELD_HELP, FIELD_LABEL, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, PANEL, SECTION_TITLE } from "@pier/design/bits";
import { reportFailure, toasts } from "@pier/design/kit";

import { PAGE_QUERY_DEFAULTS } from "../sync/queryRefresh.ts";
import { codeReady, groupedSecret, qrPath, recoveryCodesFile, recoveryCodesNote, typedCode } from "../twoFactor.ts";
import { EmailSettings } from "./EmailSettings.tsx";
import { SecondFactorInput } from "./SecondFactorInput.tsx";
import { messageOf, useSession } from "./session.ts";

const TITLE = `mb-2 ${SECTION_TITLE}`;
const FORM_PANEL = `${PANEL} mt-3 space-y-3 p-4`;
const INPUT = `${FIELD} mt-1.5 w-full max-w-xs py-1.5`;

/** What the section shows besides its state line: nothing, a step of turning it on, a code to confirm a change, or new recovery codes. */
type Step =
  | { readonly kind: "idle" }
  | { readonly kind: "warning" }
  | { readonly kind: "scan"; readonly setup: TwoFactorSetupResponse }
  | { readonly kind: "confirm"; readonly action: "new-codes" | "off" }
  | { readonly kind: "codes"; readonly codes: readonly string[] };

/**
 * Settings › Sign-in: two-factor sign-in for the page (server: auth/twoFactorRoutes.ts). Turning it on shows a QR code,
 * takes a code from the app and the password (or token) again, then shows the recovery codes once. New recovery codes
 * and turning it off take a code first. Whether it is on comes with `GET /api/me`.
 */
export function TwoFactorSettings() {
  const { api, me } = useSession();
  const queries = useQueryClient();
  // Fresh sign-in seeds `["me"]` from `POST /auth/login`, which omits `two_factor_recovery_codes_left`; treat that
  // partial entry as stale so opening Settings right after sign-in fetches `/api/me` instead of staying on "Checking…".
  const left = useQuery({
    queryKey: ["me"],
    queryFn: () => api.me(),
    staleTime: (query) => (query.state.data?.two_factor_recovery_codes_left === undefined ? 0 : PAGE_QUERY_DEFAULTS.staleTime),
  }).data?.two_factor_recovery_codes_left;
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const on = left !== null && left !== undefined;

  const go = (next: Step): void => {
    setStep(next);
    setProblem(undefined);
  };
  /** Runs a request, showing its failure beside the form, then reads `GET /api/me` again. */
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    try {
      await work();
      await queries.invalidateQueries({ queryKey: ["me"] });
    } catch (error) {
      setProblem(messageOf(error));
    }
    setBusy(false);
  };

  return (
    <section aria-labelledby="settings-sign-in">
      <h2 className={TITLE} id="settings-sign-in">Sign-in</h2>
      <div className="border-y border-hairline py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
          <div className="min-w-48 flex-1">
            <h3 className="font-semibold">Two-factor sign-in</h3>
            <p className={FIELD_HELP} data-testid="two-factor-state">
              {left === undefined
                ? "Checking…"
                : on
                  ? `On: signing in to this page takes a code from your authenticator app as well. ${recoveryCodesNote(left)}`
                  : "Off. With it on, signing in to this page takes a code from an authenticator app as well as your password or token."}
            </p>
          </div>
          {step.kind === "idle" && left !== undefined && (on ? (
            <span className="flex flex-wrap gap-2">
              <button type="button" className={OUTLINE_BUTTON} onClick={() => go({ kind: "confirm", action: "new-codes" })}>New recovery codes</button>
              <button type="button" className={OUTLINE_BUTTON} onClick={() => go({ kind: "confirm", action: "off" })}>Turn off</button>
            </span>
          ) : (
            <button type="button" className={OUTLINE_BUTTON} onClick={() => go({ kind: "warning" })}>Turn on</button>
          ))}
        </div>
        {step.kind === "warning" && (
          <div className={FORM_PANEL}>
            <p>Turning it on signs you out of Pier in every other browser and on every other device.</p>
            <p className={FIELD_HELP}>
              Send or copy any drafts you have open there first. After you sign in there again, turn that device&apos;s notifications back on.
            </p>
            {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
            <span className="flex flex-wrap gap-2">
              <button
                type="button"
                className={PRIMARY_BUTTON}
                disabled={busy}
                onClick={() => void run(async () => go({ kind: "scan", setup: await api.twoFactorSetup() }))}
              >
                Continue
              </button>
              <button type="button" className={QUIET_BUTTON} onClick={() => go({ kind: "idle" })}>Cancel</button>
            </span>
          </div>
        )}
        {step.kind === "scan" && (
          <TurnOn
            setup={step.setup}
            busy={busy}
            problem={problem}
            onCancel={() => go({ kind: "idle" })}
            onSubmit={(body) => void run(async () => go({ kind: "codes", codes: (await api.twoFactorEnable({ secret: step.setup.secret, ...body })).recovery_codes }))}
          />
        )}
        {step.kind === "confirm" && (
          <ConfirmWithCode
            action={step.action}
            busy={busy}
            problem={problem}
            onCancel={() => go({ kind: "idle" })}
            onSubmit={(code) => void run(async () => {
              if (step.action === "off") {
                await api.twoFactorDisable(code);
                go({ kind: "idle" });
                toasts.add({ title: "Two-factor sign-in is off", timeout: 2500 });
              } else {
                go({ kind: "codes", codes: (await api.twoFactorRecoveryCodes(code)).recovery_codes });
              }
            })}
          />
        )}
        {step.kind === "codes" && <RecoveryCodes handle={me.handle} codes={step.codes} onDone={() => go({ kind: "idle" })} />}
      </div>
      <EmailSettings />
    </section>
  );
}

/** Scan, type a code from the app, and the password (or the token) again. */
function TurnOn({ setup, busy, problem, onCancel, onSubmit }: {
  readonly setup: TwoFactorSetupResponse;
  readonly busy: boolean;
  readonly problem: string | undefined;
  onCancel(): void;
  onSubmit(body: { code: string } & ({ password: string } | { token: string })): void;
}) {
  const [code, setCode] = useState("");
  const [withToken, setWithToken] = useState(false);
  const [secret, setSecret] = useState("");
  const qr = encode(setup.otpauth_uri, { ecc: "M", border: 2 });
  const ready = /^\d{6}$/.test(typedCode(code)) && secret !== "";
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!ready || busy) return;
    onSubmit({ code: typedCode(code), ...(withToken ? { token: secret.trim() } : { password: secret }) });
  };
  return (
    <form className={FORM_PANEL} onSubmit={submit}>
      <p>Scan this with an authenticator app, such as 1Password, Google Authenticator or the iPhone&apos;s Passwords.</p>
      <svg
        viewBox={`0 0 ${qr.size} ${qr.size}`}
        role="img"
        aria-label="QR code for your authenticator app"
        data-testid="two-factor-qr"
        className="size-44 rounded-lg bg-white"
        shapeRendering="crispEdges"
      >
        <path d={qrPath(qr.data)} fill="#000" />
      </svg>
      <p className={FIELD_HELP}>
        Or type this key into the app: <code className="font-mono break-all select-all" data-testid="two-factor-secret">{groupedSecret(setup.secret)}</code>
      </p>
      <div>
        <label htmlFor="two-factor-new-code" className={FIELD_LABEL}>Code from the app</label>
        <input
          id="two-factor-new-code"
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={7}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="123456"
          className={`${INPUT} font-mono tracking-wider`}
        />
      </div>
      <div>
        <label htmlFor="two-factor-confirm" className={FIELD_LABEL}>{withToken ? "Your API token" : "Your password"}</label>
        <input
          id="two-factor-confirm"
          type="password"
          autoComplete={withToken ? "off" : "current-password"}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder={withToken ? "pier_usr_…" : undefined}
          className={INPUT}
        />
        <button
          type="button"
          className="mt-1 text-[13px] font-medium text-ink-600 underline underline-offset-2 hover:text-ink-900 dark:text-ink-300 dark:hover:text-white"
          onClick={() => { setWithToken(!withToken); setSecret(""); }}
        >
          {withToken ? "Confirm with your password instead" : "Confirm with your API token instead"}
        </button>
      </div>
      {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
      <span className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY_BUTTON} disabled={!ready || busy}>{busy ? "Checking…" : "Turn on"}</button>
        <button type="button" className={QUIET_BUTTON} onClick={onCancel}>Cancel</button>
      </span>
    </form>
  );
}

/** A code from the app, or a recovery code, before new recovery codes or turning it off. */
function ConfirmWithCode({ action, busy, problem, onCancel, onSubmit }: {
  readonly action: "new-codes" | "off";
  readonly busy: boolean;
  readonly problem: string | undefined;
  onCancel(): void;
  onSubmit(code: string): void;
}) {
  const [code, setCode] = useState("");
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (codeReady(code) && !busy) onSubmit(typedCode(code));
  };
  return (
    <form className={FORM_PANEL} onSubmit={submit}>
      <p>{action === "off" ? "Turning it off lets your password or token alone sign in again." : "New recovery codes replace all of your old ones."}</p>
      <div>
        <label htmlFor="two-factor-code" className={FIELD_LABEL}>Code</label>
        <SecondFactorInput id="two-factor-code" value={code} onChange={setCode} className={INPUT} />
      </div>
      {problem !== undefined && <p role="alert" className={ALERT}>{problem}</p>}
      <span className="flex flex-wrap gap-2">
        <button type="submit" className={action === "off" ? DANGER_BUTTON : PRIMARY_BUTTON} disabled={!codeReady(code) || busy}>
          {busy ? "Checking…" : action === "off" ? "Turn off" : "Make new codes"}
        </button>
        <button type="button" className={QUIET_BUTTON} onClick={onCancel}>Cancel</button>
      </span>
    </form>
  );
}

/** The recovery codes, shown this once, to copy or download. */
function RecoveryCodes({ handle, codes, onDone }: { readonly handle: string; readonly codes: readonly string[]; onDone(): void }) {
  const file = recoveryCodesFile(handle, location.host, codes);
  const copy = (): void => {
    if (navigator.clipboard?.writeText === undefined) {
      reportFailure("Could not copy the recovery codes", "Clipboard access is not available in this browser. Download them instead.");
      return;
    }
    void navigator.clipboard.writeText(file).then(
      () => toasts.add({ title: "Copied the recovery codes", timeout: 2500 }),
      (failure: unknown) => reportFailure("Could not copy the recovery codes", messageOf(failure)),
    );
  };
  const download = (): void => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([file], { type: "text/plain" }));
    link.download = `pier-recovery-codes-${handle}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  };
  return (
    <div className={FORM_PANEL}>
      <p className="font-semibold">Save your recovery codes</p>
      <p className={FIELD_HELP}>
        Each signs you in once in place of a code from the app, if you lose your phone. They are shown only now. Keep them apart from your phone.
      </p>
      <ol className="grid gap-x-6 gap-y-1 font-mono text-[13px] sm:w-fit sm:grid-cols-2" data-testid="two-factor-recovery-codes">
        {codes.map((code) => <li key={code}>{code}</li>)}
      </ol>
      <span className="flex flex-wrap gap-2">
        <button type="button" className={OUTLINE_BUTTON} onClick={copy}>Copy</button>
        <button type="button" className={OUTLINE_BUTTON} onClick={download}>Download</button>
        <button type="button" className={PRIMARY_BUTTON} onClick={onDone}>I saved them</button>
      </span>
    </div>
  );
}
