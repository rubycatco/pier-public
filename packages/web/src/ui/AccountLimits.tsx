/**
 * What the accounts of a computer's runtimes have left (Computers → Account limits). The Claude accounts of a computer
 * signed in to several are one list, each with the agents that use it (T-2387), and its owner chooses there which is the
 * default (T-2323).
 */

import { useState, type ReactNode } from "react";

import { CLAUDE_ACCOUNT_LIMITS, claudeAccountUnavailable, OWN_CLAUDE_ACCOUNT } from "@pier/shared/protocol";
import type { ClaudeAccountReport, CredentialLimitDto, ManagedAgentDto, RunnerDto } from "@pier/shared/protocol";
import { ALERT_TEXT, CHIP, CHIP_BUTTON, Disclosure, GROUP_LABEL, INSET, LINK, LIST_PANEL, NOTICE, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { runtimeName } from "../agents/agentDetails.ts";
import {
  accountInLimits, accountName, accountObstacle, accountUse, CLAUDE, claudeCards, followers, isDefault, nextName, SEVERAL_ACCOUNTS_GUIDE_URL, signInCommand, userNote,
  type AccountUse, type AccountUser,
} from "../agents/claudeAccounts.ts";
import { usageCards } from "../agents/runtimeLogin.ts";
import { ComputerAgent } from "./ComputerAgent.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { NOTE, useKeepRunner, useRefresh } from "./ManageShared.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { UsageCard } from "./RuntimeUsage.tsx";
import { messageOf, useSession } from "./session.ts";
import { Who } from "./Who.tsx";

const CARDS = "grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3";
const NAMES_SHOWN = 6;
const USERS_SHOWN = 10;

interface Known {
  readonly runner: RunnerDto;
  readonly limits: readonly CredentialLimitDto[];
  /** Undefined until they are read. */
  readonly agents: readonly ManagedAgentDto[] | undefined;
}

export function AccountLimits({ runner, limits, agents }: Known) {
  const { me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  // Until the agents are read, or where the reader may not see them, only the accounts.
  const uses = agents === undefined ? claudeCards(runner).map((account): AccountUse => ({ name: account.name, account, set: [], byDefault: [], reviews: [] })) : accountUse(agents, runner);
  const runtimes = usageCards(runner).filter((runtime) => runtime !== CLAUDE || uses.length === 0);
  const directory = owner && runner.claude_accounts?.supported && !runner.disabled_runtimes?.includes(CLAUDE) ? runner.claude_accounts.directory : undefined;
  const another = directory !== undefined && <AnotherAccount runner={runner} directory={directory} />;
  const waits = (runtime: string, account?: string) =>
    limits.find((each) => each.runner_id === runner.id && each.runtime === runtime && each.account === account);
  return (
    <div className="space-y-4 px-3 pb-3">
      {uses.length === 0 && runtimes.length === 0 && <p className={NOTE}>No enabled runtime on this computer has reported being installed and signed in.</p>}
      {uses.length > 0 && (
        <section aria-label="Claude Code accounts" className="space-y-2">
          <h3 className={`flex items-center gap-1.5 ${GROUP_LABEL}`}>
            <RuntimeIcon runtime={CLAUDE} className="size-4" />
            Claude Code accounts
          </h3>
          <DefaultNotice runner={runner} />
          <div className={LIST_PANEL}>
            {uses.map((use) => (
              // Begun anew when somebody else signs in there: what its owner was asked was about the account before.
              <ClaudeAccount
                key={`${use.name} ${use.account?.who}`}
                runner={runner}
                use={use}
                agents={agents}
                owner={owner}
                limit={waits(CLAUDE, accountInLimits(use.name))}
              />
            ))}
          </div>
          <p className={NOTE}>Spend a limit reset in Claude Code itself, with /limit-reset.</p>
          {another}
        </section>
      )}
      {runtimes.length > 0 && (
        <section aria-label={uses.length > 0 ? "Other runtimes" : "Runtimes"} className="space-y-2">
          {uses.length > 0 && <h3 className={GROUP_LABEL}>Other runtimes</h3>}
          <div className={CARDS}>
            {runtimes.map((runtime) => (
              <UsageCard key={runtime} runner={runner} runtime={runtime} limit={waits(runtime)} />
            ))}
          </div>
        </section>
      )}
      {uses.length === 0 && another}
    </div>
  );
}

/** What is wrong with the default, or with choosing one, said once above the cards. */
function DefaultNotice({ runner }: { readonly runner: RunnerDto }) {
  const chosen = runner.claude_accounts?.default_account ?? undefined;
  const obstacle = chosen === undefined ? undefined : accountObstacle(chosen, runner);
  const text =
    runner.online && runner.claude_accounts?.supported === false
      ? `The daemon on ${runner.name} is older than its accounts: update it before an agent can use one.`
      : chosen !== undefined && obstacle !== undefined
        ? `${claudeAccountUnavailable(chosen.name, obstacle)}. It is the default here: agents with no account of their own wait, and no other account is used, until you choose another default or it is back.`
        : undefined;
  return text === undefined ? null : (
    <p role="status" className={`${NOTICE} px-3 py-2 text-sm break-words`}>
      {text}
    </p>
  );
}

/** The agents a change of the default concerns: by name, as far as there is room. */
const whoGoes = (handles: readonly string[]): string => {
  const shown = handles.slice(0, NAMES_SHOWN).map((handle) => `@${handle}`);
  const more = handles.length - shown.length;
  if (handles.length === 1) return shown[0]!;
  return `${handles.length} agents (${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})`;
};

/** One of several Claude accounts: who uses it and what it has left, or why nobody can use it now. */
function ClaudeAccount({ runner, use, agents, owner, limit }: {
  readonly runner: RunnerDto;
  readonly use: AccountUse;
  readonly agents: Known["agents"];
  readonly owner: boolean;
  readonly limit: CredentialLimitDto | undefined;
}) {
  const [asking, setAsking] = useState(false);
  const { account } = use;
  const byDefault = isDefault(account ?? use, runner);
  const mark = byDefault ? <span className={`${CHIP} ${TONE.neutral}`}>Default</span> : undefined;
  const users = agents === undefined ? undefined : <Users use={use} />;
  if (account === undefined || account.problem !== undefined) return <UnusableAccount runner={runner} use={use} mark={mark} users={users} />;
  return (
    <UsageCard
      runner={runner}
      runtime={CLAUDE}
      account={account}
      limit={limit}
      mark={mark}
      users={users}
      action={
        owner && !byDefault && !asking && (
          <button
            type="button"
            className={`${QUIET_BUTTON} -my-1 text-xs`}
            aria-label={`Make ${accountName(account.name)} the default on ${runner.name}`}
            disabled={runner.online && !runner.claude_accounts?.supported}
            onClick={() => setAsking(true)}
          >
            Make default
          </button>
        )
      }
    >
      {asking && !byDefault && <DefaultQuestion runner={runner} account={account} agents={agents} onDone={() => setAsking(false)} />}
    </UsageCard>
  );
}

/** The agents an account is set for, then those that use it as the computer's default. */
function Users({ use: { set, byDefault, reviews } }: { readonly use: AccountUse }) {
  if (set.length + byDefault.length + reviews.length === 0) return <p className={`mt-1.5 ${NOTE}`}>No agent uses it.</p>;
  return (
    <>
      {set.length > 0 && <Agents users={set} />}
      {byDefault.length + reviews.length > 0 && <Agents label="By default" users={byDefault} reviews={reviews} />}
    </>
  );
}

function Agents({ label, users, reviews = [] }: { readonly label?: string; readonly users: readonly AccountUser[]; readonly reviews?: readonly string[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? users : users.slice(0, USERS_SHOWN);
  return (
    <p className={`mt-1.5 flex flex-wrap items-center gap-1.5 ${NOTE}`}>
      {label !== undefined && <span>{label}</span>}
      {shown.map((user) => (
        <ComputerAgent key={user.handle} handle={user.handle} className={CHIP_BUTTON}>
          <Who handle={user.handle} />
          {userNote(user) !== "" && <span className="ml-1 font-normal">{userNote(user)}</span>}
        </ComputerAgent>
      ))}
      {shown.length < users.length && (
        <button type="button" className={CHIP_BUTTON} onClick={() => setAll(true)}>
          +{users.length - shown.length} more
        </button>
      )}
      {reviews.length > 0 && (
        <span title={reviews.map((handle) => `@${handle}`).join(", ")}>
          {users.length > 0 && "and "}Claude reviews for {reviews.length} other {reviews.length === 1 ? "agent" : "agents"}
        </span>
      )}
    </p>
  );
}

/** Asks before an account becomes the computer's default, telling its owner whom that concerns and what is sent where. */
function DefaultQuestion({ runner, account, agents, onDone }: {
  readonly runner: RunnerDto;
  readonly account: ClaudeAccountReport;
  readonly agents: Known["agents"];
  onDone(): void;
}) {
  const { api } = useSession();
  const keep = useKeepRunner();
  const refresh = useRefresh();
  const [saving, setSaving] = useState(false);
  const name = accountName(account.name);
  const own = account.name === OWN_CLAUDE_ACCOUNT;
  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      // The computer's own is what is used with no default: as before there were accounts, whoever is signed in there.
      const chosen = own || account.who === undefined ? null : { name: account.name, who: account.who };
      const { runner: updated } = await api.updateRunner(runner.id, { claude_default_account: chosen });
      keep(updated);
      onDone();
      refresh();
    } catch (error) {
      reportFailure(`The default account on ${runner.name} was not changed`, messageOf(error));
      setSaving(false);
    }
  };
  const concerned = agents === undefined ? undefined : followers(agents, runner.id);
  return (
    <div role="group" aria-label={`Make ${name} the default on ${runner.name}`} className={`${INSET} mt-3 space-y-1.5 p-2.5 text-sm break-words`}>
      <p className="font-medium">
        Make {own ? "the computer's own sign-in" : name} the default on {runner.name}?
      </p>
      <p>
        {concerned?.runs.length === 0
          ? "No Claude agent there goes by the default now."
          : `${concerned === undefined ? "Every Claude agent there with no account of its own" : whoGoes(concerned.runs)} will start a new session on this account, which is sent the conversation so far. Changing back later does not undo that.`}
      </p>
      <p className={NOTE}>
        A turn at work ends on the account it began with.
        {(concerned === undefined || concerned.reviews.length > 0) && " Claude reviews of Tasks whose agent has no account set run on the default too."}
      </p>
      <div className="flex gap-2 pt-0.5">
        <button type="button" className={PRIMARY_BUTTON} disabled={saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Make default"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={saving} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** An account nobody can use now: why, and what to do about it on the computer. */
function UnusableAccount({ runner, use: { name: folder, account, set, byDefault }, mark, users }: {
  readonly runner: RunnerDto;
  readonly use: AccountUse;
  readonly mark: ReactNode;
  readonly users: ReactNode;
}) {
  const name = accountName(folder);
  const directory = runner.claude_accounts?.directory;
  const problem = account === undefined ? "missing" : (account.problem ?? "unknown");
  const fresh = account !== undefined && account.who === undefined && problem === "signed_out" && set.length + byDefault.length === 0;
  const command = problem === "signed_out" && (directory !== undefined || folder === OWN_CLAUDE_ACCOUNT) ? signInCommand(directory ?? "", folder) : undefined;
  return (
    <article aria-label={`${runtimeName(CLAUDE)} usage, ${name}`} className="min-w-0 p-3">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="min-w-0 truncate text-sm font-semibold">{name}</h3>
        {mark}
      </header>
      {account?.email !== undefined && <p className={`wrap-anywhere ${NOTE}`}>{account.email}</p>}
      {users}
      <p className={`mt-2 text-sm break-words ${fresh ? "" : ALERT_TEXT}`}>
        {fresh ? "Nobody has signed in to this folder yet." : `${claudeAccountUnavailable(folder, problem)}. Agents with no other account to use wait.`}
      </p>
      {command !== undefined && <Command text={command} before={`To sign in, run this on ${runner.name}:`} />}
    </article>
  );
}

function Command({ text, before }: { readonly text: string; readonly before: string }) {
  return (
    <div className="mt-2 space-y-2">
      <p className={NOTE}>{before}</p>
      <p className={`${INSET} p-2 font-mono text-xs wrap-anywhere select-all`}>{text}</p>
      <CopyButton text={text} label="Copy command" />
    </div>
  );
}

/** How to sign in to one more: in a terminal on the computer, with Claude Code's own command. Pier takes no part in it. */
function AnotherAccount({ runner, directory }: { readonly runner: RunnerDto; readonly directory: string }) {
  const name = nextName((runner.claude_accounts?.accounts ?? []).map((account) => account.name));
  return (
    <div className={LIST_PANEL}>
      <Disclosure label="How to use another Claude account here">
        <Command text={signInCommand(directory, name)} before={`In a terminal on ${runner.name}, as the user its daemon runs as:`} />
        <div className="mt-2 space-y-1.5 text-xs leading-5 text-ink-600 dark:text-ink-400">
          <p>
            Before you confirm in the browser, check that it shows the account you want. Pier lists it here within a minute.
          </p>
          <p>
            <code className="font-mono">{name}</code> is what Pier and its agents call the account. You can change it in the command, to at most {CLAUDE_ACCOUNT_LIMITS.name} lower-case letters,
            digits, - and _. Agents see it, so leave emails out.
          </p>
          <p>
            Claude Code keeps the sign-in in that folder, and Pier stores no password or token. Settings, skills and plugins of your own Claude Code are not
            shared with it.{" "}
            <a href={SEVERAL_ACCOUNTS_GUIDE_URL} target="_blank" rel="noreferrer" className={LINK}>
              Setup guide
            </a>
          </p>
        </div>
      </Disclosure>
    </div>
  );
}
