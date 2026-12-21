import { useEffect, useState, type ReactNode } from "react";

import { readAgo, SWITCHABLE_RUNTIMES, type RunnerDto, type RuntimeAccountDto, type RuntimeAccountWindowDto } from "@pier/shared/protocol";

import { blockOf, computersToAsk, noUsage, staleRead, waited, windowView, type AccountsBlock } from "../agents/accountsUsage.ts";
import { runtimeName } from "../agents/agentDetails.ts";
import { accountLabel } from "../agents/runtimeAccounts.ts";
import { ALERT, CHIP, formatTime, QUIET_BUTTON, RuntimeIcon, TONE } from "./bits.tsx";
import { ModalDialog } from "./kit.tsx";
import { messageOf, useNow, useRunners, useSession } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const BAR = { normal: "bg-sky-700 dark:bg-sky-500", high: "bg-amber-500", full: "bg-rose-500" } as const;
const FIGURE = { normal: "", high: "text-amber-800 dark:text-amber-300", full: "text-rose-700 dark:text-rose-400" } as const;

/** The owner may open the popup: the accounts and balances it shows are theirs alone. */
export function useMaySeeAccounts(): boolean {
  const { me } = useSession();
  return me.kind === "human" && me.role === "owner";
}

/** The button that opens the popup, for the owner only; nothing is read until it is pressed. */
export function AllAccountsButton({ className = "", children = "All accounts" }: { readonly className?: string; readonly children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!useMaySeeAccounts()) return null;
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        {children}
      </button>
      {open && <AccountsUsageDialog onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * Every account magpie keeps for Claude and Codex on each computer, with what it last read of each one's usage
 * (T-828). Read when opened and on Refresh; each computer's runtime is a block of its own that ends with a reason.
 */
export function AccountsUsageDialog({ onClose }: { onClose(): void }) {
  const runners = useRunners();
  // Refresh asks every block again; each drops an answer to the read before.
  const [round, setRound] = useState(0);
  const computers = computersToAsk(runners.data?.runners ?? []);
  return (
    <ModalDialog
      open
      size="medium"
      onClose={onClose}
      title="All accounts"
      subtitle="What magpie last read of each Claude and Codex account on your computers. Only you can see this."
      actions={
        <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={() => setRound((value) => value + 1)}>
          Refresh
        </button>
      }
    >
      <div className="space-y-5 px-4 py-3">
        {runners.data === undefined ? (
          runners.error === null ? (
            <p className={NOTE}>Loading computers…</p>
          ) : (
            <p className={ALERT}>{messageOf(runners.error)}</p>
          )
        ) : computers.length === 0 ? (
          <p className={NOTE}>No computers are paired.</p>
        ) : (
          computers.map((runner) => (
            <section key={runner.id} aria-label={`Accounts on ${runner.name}`}>
              <h3 className="text-sm font-semibold">
                {runner.name}
                {!runner.online && <span className={`ml-2 ${CHIP} ${TONE.neutral}`}>Offline</span>}
              </h3>
              <div className="mt-2 space-y-3">
                {SWITCHABLE_RUNTIMES.map((runtime) => runner.disabled_runtimes?.includes(runtime) ? (
                  <p className={NOTE} key={runtime}>{runtimeName(runtime)} is turned off on this computer.</p>
                ) : (
                  <RuntimeBlock key={runtime} runner={runner} runtime={runtime} round={round} />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </ModalDialog>
  );
}

function RuntimeBlock({ runner, runtime, round }: { readonly runner: RunnerDto; readonly runtime: string; readonly round: number }) {
  const { api } = useSession();
  const [block, setBlock] = useState<AccountsBlock>(() => (runner.online ? { kind: "reading", startedAt: Date.now() } : { kind: "offline" }));
  const online = runner.online;
  useEffect(() => {
    if (!online) {
      setBlock({ kind: "offline" });
      return;
    }
    let current = true;
    setBlock({ kind: "reading", startedAt: Date.now() });
    api.runtimeAccounts(runner.id, runtime).then(
      (answer) => current && setBlock(blockOf(answer)),
      (error: unknown) => current && setBlock({ kind: "failed", reason: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [api, runner.id, runtime, online, round]);
  const now = useNow(true, block.kind === "reading" ? 1_000 : 30_000);
  const name = runtimeName(runtime);

  return (
    <article aria-label={`${name} accounts on ${runner.name}`} aria-busy={block.kind === "reading"} className="rounded-lg border border-ink-200 p-2.5 dark:border-ink-700">
      <h4 className="flex items-center gap-1.5 text-sm font-medium">
        <RuntimeIcon runtime={runtime} className="size-4" />
        {name}
      </h4>
      {block.kind === "offline" ? (
        <p className={`mt-1 ${NOTE}`}>{runner.name} is offline, so its accounts were not read.</p>
      ) : block.kind === "reading" ? (
        <p role="status" className={`mt-1 ${NOTE}`}>
          Asking magpie on {runner.name}… {waited(block.startedAt, now)}
        </p>
      ) : block.kind === "failed" ? (
        <p className={`mt-1 ${ALERT}`}>{block.reason}</p>
      ) : block.kind === "none" ? (
        <p className={`mt-1 ${NOTE}`}>magpie keeps no {name} account on {runner.name}.</p>
      ) : (
        <ul className="mt-2 divide-y divide-ink-100 dark:divide-ink-700">
          {block.accounts.map((account) => (
            <Account key={account.id} account={account} now={now} />
          ))}
        </ul>
      )}
    </article>
  );
}

function Account({ account, now }: { readonly account: RuntimeAccountDto; readonly now: number }) {
  const stale = staleRead(account.read_at, now);
  return (
    <li className="py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="min-w-0 font-medium wrap-anywhere">{accountLabel(account)}</span>
        {account.plan !== undefined && <span className={`${CHIP} ${TONE.neutral}`}>{account.plan}</span>}
        {account.active && <span className={`${CHIP} ${TONE.emerald}`}>In use</span>}
        {account.lapsed === true && <span className={`${CHIP} ${TONE.amber}`}>Sign-in lapsed</span>}
      </div>
      {noUsage(account) ? (
        <p className={`mt-1 ${NOTE}`}>magpie reported no usage for this account.</p>
      ) : (
        <div className={stale ? "opacity-60" : ""}>
          {(account.windows ?? []).length > 0 && (
            <ul className="mt-1.5 grid gap-x-4 gap-y-1.5 sm:grid-cols-3">
              {(account.windows ?? []).map((window, index) => (
                <Window key={`${window.name}-${index}`} window={window} now={now} />
              ))}
            </ul>
          )}
          {account.balance !== undefined && (
            <p className="mt-1.5 flex justify-between gap-2 text-xs">
              <span className="text-ink-600 dark:text-ink-400">Balance</span>
              <span className="font-medium tabular-nums wrap-anywhere">{account.balance}</span>
            </p>
          )}
        </div>
      )}
      {account.read_at !== undefined && (
        <p className={`mt-1 ${stale ? "text-xs text-amber-800 dark:text-amber-300" : NOTE}`}>
          Read by magpie{" "}
          <time dateTime={account.read_at}>
            {readAgo(account.read_at, new Date(now))}, {formatTime(account.read_at, new Date(now))}
          </time>
        </p>
      )}
    </li>
  );
}

function Window({ window, now }: { readonly window: RuntimeAccountWindowDto; readonly now: number }) {
  const view = windowView(window);
  const resets = window.resets_at !== undefined && Date.parse(window.resets_at) > now ? window.resets_at : undefined;
  return (
    <li>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 wrap-anywhere text-ink-700 dark:text-ink-300">{view.name}</span>
        <span className={`shrink-0 font-semibold tabular-nums ${FIGURE[view.level]}`}>
          {view.used} <span className="font-normal">used</span>
        </span>
      </div>
      {view.ratio !== undefined && (
        <div
          role="meter"
          aria-label={view.name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(view.ratio * 100)}
          aria-valuetext={`${view.used} used`}
          className="mt-1 h-1.5 overflow-hidden rounded-sm bg-ink-100 dark:bg-ink-800"
        >
          <div className={`h-full rounded-sm ${BAR[view.level]}`} style={{ width: `${Math.min(100, Math.max(0, view.ratio * 100))}%` }} />
        </div>
      )}
      {resets !== undefined && <p className={`mt-0.5 ${NOTE}`}>Resets {formatTime(resets, new Date(now))}</p>}
    </li>
  );
}
