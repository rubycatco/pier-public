/**
 * Several Claude sign-ins side by side on one computer (T-2321). Each is a configuration folder of Claude Code's,
 * `<pierHome>/runtimes/claude/<name>`, that its owner signed in to with Claude Code itself; the computer's own sign-in
 * (`~/.claude`) is one more, called `computer`. Pier never reads, copies or sends what a sign-in is kept as: which
 * account a folder is signed in to is what `claude auth status` answers.
 *
 * A folder's name says where a sign-in is, not whose: another person may sign in to the same folder. So whoever chose
 * an account chose the pair of its name and `who`, and what does not match both is not that account.
 */

import type { RuntimeCatalogDto } from "./daemonFrames.ts";

/** A daemon that says this in `runner:ready` lists its accounts, and runs a Run, a review or a usage read on the one it is told. */
export const CLAUDE_ACCOUNTS_FEATURE = "claude_accounts";
/**
 * A daemon that says this in `runner:ready` goes on on one account with a session of another (`RunStartFrame.resume_account`,
 * T-2322): in a copy with an id of its own, never by the old id. One without it is told no such session.
 */
export const CLAUDE_HANDOVER_FEATURE = "claude_handover";

/** What the computer's own sign-in is called beside the folders; no folder counts under this name. */
export const OWN_CLAUDE_ACCOUNT = "computer";

/** A folder's name: also part of a path and of `credential_key`, so it holds nothing that means something in either. */
export const CLAUDE_ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** `per_agent`: how many an agent may have in its order. */
export const CLAUDE_ACCOUNT_LIMITS = { accounts: 20, per_agent: 20, name: 40, who: 64, text: 200, directory: 1_000 } as const;

/** One account, as chosen or as used: where its sign-in is, and whose it was then. */
export interface ClaudeAccountRef {
  readonly name: string;
  /** Tells one signed-in account from another and says nothing else about it (`claudeSignIn.ts` in the daemon). */
  readonly who: string;
}

/**
 * Why a folder cannot be used now. `signed_out`: nobody is signed in. `overridden`: Claude Code would use something
 * else than the folder's sign-in, such as an API key in the environment. `unknown`: it did not say which account it is.
 */
export const CLAUDE_ACCOUNT_PROBLEMS = ["signed_out", "overridden", "unknown"] as const;
export type ClaudeAccountProblem = (typeof CLAUDE_ACCOUNT_PROBLEMS)[number];

/**
 * Why a chosen account cannot be used: also one no longer there, signed in to by somebody else, or on a daemon too old to be
 * told of it; and one of an agent's order whose usage Pier has yet to read, or could not (`usage_unread`).
 */
export type ClaudeAccountObstacle = ClaudeAccountProblem | "missing" | "someone_else" | "old_daemon" | "usage_unread";

const OBSTACLES: Readonly<Record<ClaudeAccountObstacle, string>> = {
  missing: "is not on this computer",
  signed_out: "is signed out",
  overridden: "is overridden there, such as by an API key",
  unknown: "could not be confirmed",
  someone_else: "is signed in to another account now",
  old_daemon: "needs a newer daemon on this computer",
  usage_unread: "has not said yet how much of its usage is left",
};

/** An account at the start of a sentence said to anyone: only what it is called, never an email or a path. */
export const claudeAccountCalled = (name: string): string => (name === OWN_CLAUDE_ACCOUNT ? "This computer's own Claude sign-in" : `The Claude account "${name}"`);

/** Said to anyone of an account that cannot be used. */
export const claudeAccountUnavailable = (name: string, why: ClaudeAccountObstacle): string => `${claudeAccountCalled(name)} ${OBSTACLES[why]}`;

/**
 * The name of the account the Claude Runs of an agent use, by what is set for it and by its computer's default; undefined
 * for the computer's own sign-in, which limits and usage name no account for either.
 */
export function claudeAccountOf(
  picked: readonly { readonly name: string }[] | null | undefined,
  byDefault: { readonly name: string } | null | undefined,
): string | undefined {
  const name = (picked?.[0] ?? byDefault)?.name;
  return name === OWN_CLAUDE_ACCOUNT ? undefined : name;
}

/** An account of an agent's order as it is shown to owners (`ManagedAgentDto`), judged as the agent's next turn would judge it. */
export interface AgentClaudeAccountDto extends ClaudeAccountRef {
  /**
   * `usable`: it has included usage left. `used_up`: none until `until`. `rate_limited`: held back until then, which is waited
   * for. `to_read`: nothing recent is known, and it is read before a turn begins on it. `unread`: it could not be read, and is
   * passed over until `until`. `unavailable`: why is `obstacle`. Absent while the computer is not connected, from an older
   * server, and where an agent's accounts are chosen: there it is left out.
   */
  readonly standing?: "usable" | "to_read" | "used_up" | "rate_limited" | "unread" | "unavailable" | undefined;
  readonly obstacle?: ClaudeAccountObstacle | undefined;
  /** When it may be used again or is looked at again, if that is known. */
  readonly until?: string | undefined;
}

/** One account as the daemon found it. The email and organization are for the computer's owner only. */
export interface ClaudeAccountReport {
  readonly name: string;
  /** Whose sign-in it is; absent with a `problem`. */
  readonly who?: string | undefined;
  readonly email?: string | undefined;
  readonly organization?: string | undefined;
  readonly plan?: string | undefined;
  readonly problem?: ClaudeAccountProblem | undefined;
  /** What it offers. Absent for the computer's own, whose list is `runtimes.claude`, and with a `problem`. */
  readonly catalog?: RuntimeCatalogDto | undefined;
}

/** Beside the runtimes in `runner:models`: never inside them, where a server from before accounts would show it to agents. */
export interface ClaudeAccountsReport {
  /** The folder the accounts' folders are in, as the daemon names it: Claude Code finds a sign-in by this exact text. */
  readonly directory: string;
  /** The computer's own first; empty while there is no other. */
  readonly accounts: readonly ClaudeAccountReport[];
}

/**
 * A computer's Claude accounts in `RunnerDto`. Its owner is shown all of it; an admin agent only what each is called,
 * whether it can be used, and which is the default.
 */
export interface RunnerClaudeAccountsDto {
  /** Its daemon, as now connected, can be told which account to use. */
  readonly supported: boolean;
  /** Owner only: the folder in which each account has a folder of its own, named as it is called here. */
  readonly directory?: string | undefined;
  /** What agents use that have none of their own; null for the computer's own sign-in, unchecked, as before there were accounts. */
  readonly default_account: { readonly name: string; readonly who?: string | undefined } | null;
  /** The computer's own (`computer`) among them; empty while there is no other. */
  readonly accounts: readonly ClaudeAccountReport[];
}

/**
 * The `error_class` of a Run or review not started because the account it was to use cannot be used there now: somebody
 * else or nobody is signed in, a key comes before it, or its folder is gone. Nothing ran.
 */
export const CLAUDE_ACCOUNT_CHANGED = "account_changed";
/**
 * The `error_class` of a Run or review not started because Claude Code did not say who is signed in, as on a busy computer,
 * be it to the account it was to use or to the one its session is on. Nothing ran, and nothing is known against either.
 */
export const CLAUDE_ACCOUNT_UNCONFIRMED = "account_unconfirmed";
/**
 * The `error_class` of a Run whose session of another account (`RunStartFrame.resume_account`) could not be gone on with.
 * Nothing ran, and the daemon began no new session by itself: only the server can put together what a new one has to be told.
 */
export const SESSION_NOT_CARRIED = "session_not_carried";
