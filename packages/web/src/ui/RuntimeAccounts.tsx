import { useRef, useState } from "react";

import type { RunnerDto, RuntimeAccountDto, RuntimeAccountsResponse } from "@pier/shared/protocol";
import { ALERT, CHIP, LINK, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE, INSET } from "@pier/design/bits";

import { runtimeName } from "../agents/agentDetails.ts";
import { ACCOUNTS_GUIDE_URL, accountCommands, accountLabel, accountsSay, needsSetup } from "../agents/runtimeAccounts.ts";
import { HowItWorks, HowItWorksToggle, KEEPS_NOTHING } from "./HowItWorks.tsx";
import { messageOf, useSession } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const COMMAND = "font-mono wrap-anywhere text-ink-800 dark:text-ink-200";
const SAID = { fine: "text-sm break-words text-ink-700 dark:text-ink-300", warn: ALERT } as const;

/** The full guide is in the repository's docs. */
function HowMagpieWorks({ computer, name, runtime }: { readonly computer: string; readonly name: string; readonly runtime: string }) {
  const commands = accountCommands(runtime);
  return (
    <HowItWorks>
      <p>
        <a href="https://github.com/yetone/magpie" target="_blank" rel="noreferrer" className={LINK}>
          magpie
        </a>
        , an open-source app on {computer}, keeps your {name} accounts. When you ask, the daemon there runs{" "}
        <code className={COMMAND}>{commands.list}</code> to list them and <code className={COMMAND}>{commands.switchTo}</code> to switch, then checks with a new{" "}
        <code className={COMMAND}>{commands.check}</code>.
      </p>
      <p>{KEEPS_NOTHING}</p>
      <p>
        To set it up, install magpie on {computer} (<code className={COMMAND}>curl -fsSL https://usemagpie.ai/install.sh | sh</code>), then run{" "}
        <code className={COMMAND}>{commands.add}</code> for each account. While a Mac&apos;s keychain is locked, magpie gives up after about 15 seconds.{" "}
        <a href={ACCOUNTS_GUIDE_URL} target="_blank" rel="noreferrer" className={LINK}>
          Setup guide
        </a>
      </p>
    </HowItWorks>
  );
}

/**
 * For the owner: the accounts magpie keeps for the runtime on this computer, read from it when asked, to switch to
 * another (T-649). A runtime that Pier signs in by a code has RuntimeSignIn instead.
 */
export function RuntimeAccounts({
  runner,
  runtime,
  onMoved,
}: {
  readonly runner: RunnerDto;
  readonly runtime: string;
  /** The runtime is, or may be, signed in to another account: what was read of the one before is out of date. */
  onMoved(): void;
}) {
  const { api } = useSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"listing" | "switching" | undefined>(undefined);
  const [answer, setAnswer] = useState<RuntimeAccountsResponse | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [chosen, setChosen] = useState<RuntimeAccountDto | undefined>(undefined);
  const [explain, setExplain] = useState(false);
  const name = runtimeName(runtime);
  /** Counts the requests: an answer to an earlier one than the last, or to one from before the list was closed, is not shown. */
  const request = useRef(0);

  const close = (): void => {
    request.current += 1;
    setOpen(false);
    setBusy(undefined);
    setAnswer(undefined);
    setFailure(undefined);
    setChosen(undefined);
  };

  const list = async (): Promise<void> => {
    const mine = (request.current += 1);
    setOpen(true);
    setBusy("listing");
    setFailure(undefined);
    setChosen(undefined);
    try {
      const listed = await api.runtimeAccounts(runner.id, runtime);
      if (request.current !== mine) return;
      setAnswer(listed);
      if (needsSetup(listed)) setExplain(true);
    } catch (error) {
      if (request.current === mine) setFailure(messageOf(error));
    } finally {
      if (request.current === mine) setBusy(undefined);
    }
  };

  const switchTo = async (account: RuntimeAccountDto): Promise<void> => {
    const mine = (request.current += 1);
    setBusy("switching");
    setFailure(undefined);
    try {
      const result = await api.switchRuntimeAccount(runner.id, runtime, account.id);
      if (result.outcome === "switched" || result.outcome === "unknown") onMoved();
      if (request.current !== mine) return;
      setAnswer(result);
      setChosen(undefined);
      if (needsSetup(result)) setExplain(true);
    } catch (error) {
      if (request.current === mine) setFailure(messageOf(error));
    } finally {
      if (request.current === mine) setBusy(undefined);
    }
  };

  const toggle = <HowItWorksToggle shown={explain} onToggle={() => setExplain(!explain)} />;
  const howItWorks = explain && <HowMagpieWorks computer={runner.name} name={name} runtime={runtime} />;
  if (!open) {
    return (
      <div className="mt-1">
        <div className="flex flex-wrap items-center gap-x-3">
          <button type="button" className={`${QUIET_BUTTON} -ml-1.5 text-xs`} onClick={() => void list()} disabled={!runner.online}>
            Switch account
          </button>
          {toggle}
        </div>
        {howItWorks}
      </div>
    );
  }
  const accounts = answer?.accounts ?? [];
  const said = answer === undefined ? undefined : accountsSay(answer);
  return (
    <section aria-label={`${name} accounts`} className={`${INSET} mt-2 p-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Accounts on {runner.name}</p>
        <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={close} disabled={busy === "switching"}>
          Close
        </button>
      </div>
      {busy === "listing" && <p className={`mt-1 ${NOTE}`}>Asking magpie on {runner.name}…</p>}
      {failure !== undefined && <p className={`mt-1 ${ALERT}`}>{failure}</p>}
      {said !== undefined && (
        <p role="status" className={`mt-1 ${SAID[said.tone]}`}>
          {said.text}
        </p>
      )}
      {accounts.length > 0 && (
        <ul className="mt-2 space-y-1">
          {accounts.map((account) => (
            <li key={account.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <span className="min-w-0 wrap-anywhere">{accountLabel(account)}</span>
              {account.plan !== undefined && <span className={`${CHIP} ${TONE.neutral}`}>{account.plan}</span>}
              {account.active ? (
                <span className={`${CHIP} ${TONE.emerald}`}>In use</span>
              ) : account.lapsed === true ? (
                <span className={`${CHIP} ${TONE.amber}`}>Sign-in lapsed</span>
              ) : (
                <button type="button" className={`${OUTLINE_BUTTON} ml-auto px-2 py-0.5 text-xs`} onClick={() => setChosen(account)} disabled={busy !== undefined}>
                  Use
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {chosen !== undefined && (
        <div className="mt-2 border-t border-hairline pt-2">
          <p className="text-sm break-words">
            Switch {name} on {runner.name} to {accountLabel(chosen)}? Every {name} agent on this computer starts its next session on it, and
            conversations begun on the account in use go on there. Sessions at work finish their turn first.
          </p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={PRIMARY_BUTTON} onClick={() => void switchTo(chosen)} disabled={busy !== undefined}>
              {busy === "switching" ? "Switching…" : "Switch"}
            </button>
            <button type="button" className={QUIET_BUTTON} onClick={() => setChosen(undefined)} disabled={busy === "switching"}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="mt-2 border-t border-hairline pt-1">
        {toggle}
        {howItWorks}
      </div>
    </section>
  );
}
