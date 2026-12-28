import { useEffect, useState } from "react";

import type { RunnerDto } from "@pier/shared/protocol";
import { ALERT, CHIP, INSET, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { runtimeName } from "../agents/agentDetails.ts";
import { endSays, maybeMac, timeLeft, vendorOf, type SignIn, type SignInCode } from "../agents/runtimeLogin.ts";
import { HowItWorks, HowItWorksToggle, KEEPS_NOTHING } from "./HowItWorks.tsx";
import { messageOf } from "./session.ts";
import type { RuntimeSignInState } from "./useRuntimeSignIn.ts";

const NOTE = "text-xs leading-5 text-ink-600 dark:text-ink-400";

function CopyCode({ code }: { readonly code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (): void => {
    if (navigator.clipboard?.writeText === undefined) {
      reportFailure("Could not copy the code", "Clipboard access is not available in this browser.");
      return;
    }
    void navigator.clipboard.writeText(code).then(
      () => setCopied(true),
      (failure: unknown) => reportFailure("Could not copy the code", messageOf(failure)),
    );
  };
  return (
    <button type="button" className={OUTLINE_BUTTON} onClick={copy}>
      {copied ? "Copied" : "Copy code"}
    </button>
  );
}

function Code({ code, runner, runtime, name, inPlaceOf, time }: {
  readonly code: SignInCode;
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly name: string;
  readonly inPlaceOf: string | undefined;
  readonly time: number;
}) {
  const vendor = vendorOf(runtime);
  return (
    <>
      <p aria-label="One-time code" className="mt-2 font-mono text-2xl font-semibold wrap-anywhere select-all">
        {code.code}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <CopyCode code={code.code} />
        <a href={code.url} target="_blank" rel="noreferrer" className={PRIMARY_BUTTON}>
          Open {vendor.name}
        </a>
      </div>
      <p className="mt-2 text-sm wrap-anywhere">
        {vendor.verb} the code there with the account you want. Every {name} agent on {runner.name}, and your own{" "}
        <code className="font-mono">{vendor.command}</code> there, then works on that account
        {inPlaceOf === undefined ? "" : `, in place of ${inPlaceOf}`}.
      </p>
      <p className={`mt-1.5 ${NOTE}`}>
        The code works for another {timeLeft(code.expiresAt, time)}. Only {vendor.verb.toLowerCase()} a code you asked for yourself.
      </p>
      {code.note !== undefined && (
        <p className={`mt-1.5 ${NOTE}`}>
          {code.note} {vendor.setting}
        </p>
      )}
      {vendor.onMac !== undefined && maybeMac(runner) && <p className={`mt-1.5 ${NOTE}`}>{vendor.onMac}</p>}
      {!runner.online && <p className={`mt-1.5 ${ALERT}`}>{runner.name} is offline. Pier hears how the sign-in ended once it is back.</p>}
    </>
  );
}

/** A sign-in under way, in place of the button that begins one. */
function SignInUnderWay({ runner, runtime, name, signIn, inPlaceOf }: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly name: string;
  readonly signIn: RuntimeSignInState;
  /** The account the runtime is on, where it is known. */
  readonly inPlaceOf: string | undefined;
}) {
  const { now } = signIn;
  return (
    <section aria-label={`Sign in to ${name}`} className={`${INSET} mt-2 p-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 text-sm font-medium wrap-anywhere">
          Sign in to {name} on {runner.name}
        </p>
        {now?.kind !== "starting" && (
          <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={() => void signIn.cancel()} disabled={signIn.cancelling}>
            {signIn.cancelling ? "Cancelling…" : "Cancel"}
          </button>
        )}
      </div>
      {now?.kind === "starting" && (
        <p role="status" className={`mt-1 ${NOTE}`}>
          Asking {name} on {runner.name} for a code…
        </p>
      )}
      {now?.kind === "unread" && (
        <p role="status" className={`mt-1 ${NOTE}`}>
          Asking Pier how the sign-in stands…
        </p>
      )}
      {now?.kind === "code" && <Code code={now.code} runner={runner} runtime={runtime} name={name} inPlaceOf={inPlaceOf} time={signIn.time} />}
      {now?.kind === "expired" && (
        <p role="status" className="mt-1 text-sm wrap-anywhere">
          {now.message}
        </p>
      )}
      {signIn.failure !== undefined && <p className={`mt-1.5 ${ALERT}`}>{signIn.failure}</p>}
    </section>
  );
}

/** How the last sign-in ended. */
function SignInEnd({ runner, name, end }: { readonly runner: RunnerDto; readonly name: string; readonly end: Extract<SignIn, { kind: "ended" }> }) {
  const { text, tone } = endSays(end.login, name, runner.name);
  return (
    <p role="status" className={`mt-1 ${tone === "fine" ? "text-sm break-words text-ink-700 dark:text-ink-300" : ALERT}`}>
      {text}
      {end.login.status === "signed_in" && end.login.plan !== undefined && <span className={`${CHIP} ${TONE.neutral} ml-1.5`}>{end.login.plan}</span>}
    </p>
  );
}

/**
 * For the owner: signing the runtime on this computer in to an account by a code, in place of the one it is on
 * (T-2266). One press asks for the code: there is nothing to choose first.
 */
export function RuntimeSignIn({
  runner,
  runtime,
  signIn,
  inUse,
  signedOut,
  held,
}: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  readonly signIn: RuntimeSignInState;
  /** The account the runtime is on, where it is known. */
  readonly inUse: string | undefined;
  /** The runtime said that its sign-in must be renewed. */
  readonly signedOut: boolean;
  /** A limit reset is being spent on the account there is: no sign-in begins meanwhile. */
  readonly held: boolean;
}) {
  const [explain, setExplain] = useState(false);
  const name = runtimeName(runtime);
  if (signIn.underWay) return <SignInUnderWay runner={runner} runtime={runtime} name={name} signIn={signIn} inPlaceOf={inUse} />;

  const ended = signIn.now?.kind === "ended" ? signIn.now : undefined;
  const disabled = !runner.online || held;
  const toggle = <HowItWorksToggle shown={explain} onToggle={() => setExplain(!explain)} />;
  const howItWorks = explain && (
    <HowItWorks>
      <p>
        To sign in to another account, {name} on {runner.name} asks for a one-time code, which you confirm {vendorOf(runtime).where} on any device. The new
        account takes the place of the one there.
      </p>
      <p>{KEEPS_NOTHING}</p>
    </HowItWorks>
  );
  if (ended === undefined && signIn.failure === undefined) {
    return (
      <div className="mt-1">
        <div className="flex flex-wrap items-center gap-x-3">
          <button type="button" className={`${QUIET_BUTTON} -ml-1.5 text-xs`} onClick={() => void signIn.start()} disabled={disabled}>
            {signedOut ? "Sign in" : "Sign in to another account"}
          </button>
          {toggle}
        </div>
        {howItWorks}
      </div>
    );
  }
  const again = ended?.login.status === "failed" || ended?.login.status === "unknown";
  return (
    <section aria-label={`${name} accounts`} className={`${INSET} mt-2 p-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Accounts on {runner.name}</p>
        <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={signIn.dismiss}>
          Close
        </button>
      </div>
      {ended !== undefined && <SignInEnd runner={runner} name={name} end={ended} />}
      {signIn.failure !== undefined && <p className={`mt-1 ${ALERT}`}>{signIn.failure}</p>}
      {ended?.login.status !== "signed_in" && (
        <button type="button" className={`${OUTLINE_BUTTON} mt-2`} onClick={() => void signIn.start()} disabled={disabled}>
          {again ? "Get a new code" : signedOut ? "Sign in with a code" : "Sign in to another account"}
        </button>
      )}
      <div className="mt-2 border-t border-hairline pt-1">
        {toggle}
        {howItWorks}
      </div>
    </section>
  );
}
