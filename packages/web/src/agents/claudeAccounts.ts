/**
 * The Claude accounts of a computer and of its agents, as the page tells them (T-2323). What an account is stands in
 * protocol/claudeAccounts.ts, and which one an agent's Runs use is decided on the server (runs/claudeAccounts.ts).
 *
 * | Of the accounts an agent may use                 | The agent is shown                                          |
 * |--------------------------------------------------|-------------------------------------------------------------|
 * | the first that is not used up can be used        | as any other: what the others wait for is said beside them  |
 * | the first that is not used up is rate limited    | waiting for that one, as it does not go on to the next      |
 * | none can be used, and it is known when one can   | waiting, until the first of them                            |
 * | none can be used, and nobody knows when          | why, with no time                                           |
 *
 * How each account stands is what the server says, which judges it as it will for the agent's next turn (T-2322). It is
 * worked out here only where the server does not say it: for the computer's default, which is used until Claude Code
 * reports a limit, while the computer is away, and in a form, for a choice not saved yet.
 *
 * It says what an agent is set to use, not what it is on: a Run at work ends its turn on the account it began with, and
 * says itself which that is (`RunDto.account`).
 */

import {
  claudeAccountCalled,
  claudeAccountUnavailable,
  OWN_CLAUDE_ACCOUNT,
  type AgentClaudeAccountDto,
  type ClaudeAccountObstacle,
  type ClaudeAccountRef,
  type ClaudeAccountReport,
  type CredentialLimitDto,
  type ManagedAgentDto,
  type RunnerDto,
} from "@pier/shared/protocol";

export const CLAUDE = "claude";

/** What the page calls an account: a folder's name, or that it is the computer's own sign-in. */
export const accountName = (name: string | undefined): string => (name === undefined || name === OWN_CLAUDE_ACCOUNT ? "Own sign-in" : name);

/** An account's name as limits and usage have it: they name none for the computer's own sign-in. */
export const accountInLimits = (name: string): string | undefined => (name === OWN_CLAUDE_ACCOUNT ? undefined : name);

type OnRunner = Pick<RunnerDto, "claude_accounts">;

/** Somebody signed in there, though it may be signed out by now: a folder that was only made is no account yet. */
const signedInOnce = ({ who, problem }: ClaudeAccountReport): boolean => who !== undefined || problem === undefined;

/** The computer has an account beside its own sign-in. */
export const hasOtherAccounts = (runner: OnRunner | undefined): boolean =>
  runner?.claude_accounts?.accounts.some((account) => account.name !== OWN_CLAUDE_ACCOUNT && signedInOnce(account)) ?? false;

/** The accounts a computer reports, its own sign-in first, wherever the daemon put it. */
const accountsOf = (runner: OnRunner | undefined): readonly ClaudeAccountReport[] =>
  (runner?.claude_accounts?.accounts ?? []).toSorted((a, b) => Number(b.name === OWN_CLAUDE_ACCOUNT) - Number(a.name === OWN_CLAUDE_ACCOUNT));

/** Those with usage to read; empty for a computer with no other than its own. */
export const readableAccounts = (runner: OnRunner): readonly ClaudeAccountReport[] => (hasOtherAccounts(runner) ? accountsOf(runner).filter(signedInOnce) : []);

/** An account as someone chose it. */
type Chosen = { readonly name: string; readonly who?: string | undefined };
/** With how the server says it stands, where it does. */
type ChosenStanding = Chosen & Partial<Omit<AgentClaudeAccountDto, "name" | "who">>;

/** Why a chosen account cannot be used, as the server decides it, by what the computer last reported. */
export function accountObstacle(chosen: Chosen, runner: Pick<RunnerDto, "online" | "claude_accounts">): ClaudeAccountObstacle | undefined {
  const on = runner.claude_accounts;
  // Away, it cannot say what its daemon can do: that it is offline is what is told.
  if (runner.online && on?.supported !== true) return "old_daemon";
  if (on === undefined || (chosen.name === OWN_CLAUDE_ACCOUNT && on.accounts.length === 0)) return undefined;
  const there = on.accounts.find(({ name }) => name === chosen.name);
  if (there === undefined) return "missing";
  if (there.problem !== undefined) return there.problem;
  return chosen.who === undefined || there.who === chosen.who ? undefined : "someone_else";
}

/** One account an agent may use, and what keeps it from being used now, if anything. */
export interface AccountStanding extends Chosen {
  readonly standing: NonNullable<AgentClaudeAccountDto["standing"]>;
  readonly obstacle?: ClaudeAccountObstacle | undefined;
  /** When it may be used again or is looked at again, if that is known. */
  readonly until?: string | undefined;
  /** What Claude Code said of the limit it waits for until then; none where Pier stops short of the limit. */
  readonly limit?: CredentialLimitDto | undefined;
}

/** The accounts an agent may use, in order. */
export interface AgentAccounts {
  /** `agent`: set for it. `computer`: its computer's default, as nothing is set for it. */
  readonly from: "agent" | "computer";
  readonly accounts: readonly AccountStanding[];
  /** The one of them it waits for, while its next turn cannot begin on any. */
  readonly held?: AccountStanding | undefined;
}

/** The limits Claude Code reported of an account that have not ended, the last to end first. */
function limitsOf(runnerId: string, name: string, limits: readonly CredentialLimitDto[], nowMs: number): readonly CredentialLimitDto[] {
  return limits
    .filter((limit) => limit.runner_id === runnerId && limit.runtime === CLAUDE && limit.account === accountInLimits(name) && !hasPassed(limit.until, nowMs))
    .toSorted((a, b) => Date.parse(b.until) - Date.parse(a.until));
}

const standingUnder = ({ failure }: CredentialLimitDto): "rate_limited" | "used_up" => (failure === "rate_limited" ? "rate_limited" : "used_up");

const hasPassed = (iso: string, nowMs: number): boolean => Date.parse(iso) <= nowMs;

export function agentAccounts(
  picked: ManagedAgentDto["claude_accounts"],
  runner: Pick<RunnerDto, "id" | "online" | "claude_accounts">,
  limits: readonly CredentialLimitDto[],
  nowMs: number,
): AgentAccounts {
  const byDefault = runner.claude_accounts?.default_account ?? undefined;
  const from = picked === undefined || picked.length === 0 ? "computer" : "agent";
  const chosen: readonly ChosenStanding[] = from === "agent" ? picked! : byDefault === undefined ? [] : [byDefault];
  // With neither, whatever the computer is signed in to is used, and nobody checks whose it is.
  const accounts = chosen.length === 0 ? [workedOut({ name: OWN_CLAUDE_ACCOUNT }, undefined)] : chosen.map(standingOf);
  return { from, accounts, held: heldBy(accounts) };

  function standingOf(account: ChosenStanding): AccountStanding {
    const { name, who, standing, obstacle, until } = account;
    if (standing === undefined) return workedOut({ name, who }, accountObstacle(account, runner));
    // Past its time it is not known how it stands, until the server is asked again.
    if (until !== undefined && hasPassed(until, nowMs)) return { name, who, standing: "to_read" };
    // Only the one it waits for: its week may be used up as well, and end later. And one both used up and rate limited is
    // passed over for being used up, though the rate limit may be what ends last.
    const limit = limitsOf(runner.id, name, limits, nowMs).find((each) => standingUnder(each) === standing && until !== undefined && Date.parse(each.until) === Date.parse(until));
    return { name, who, standing, obstacle, until, ...(limit === undefined ? {} : { limit }) };
  }

  function workedOut(account: Chosen, obstacle: ClaudeAccountObstacle | undefined): AccountStanding {
    if (obstacle !== undefined) return { ...account, standing: "unavailable", obstacle };
    const [limit] = limitsOf(runner.id, account.name, limits, nowMs);
    return limit === undefined ? { ...account, standing: "usable" } : { ...account, standing: standingUnder(limit), until: limit.until, limit };
  }
}

/** The account that is waited for, by the server's rule (`firstOf` in runs/accountOrder.ts); undefined when a turn may begin. */
function heldBy(accounts: readonly AccountStanding[]): AccountStanding | undefined {
  // The accounts after one that is held back for a moment are for when that one is used up.
  const first = accounts.find(({ standing }) => standing === "usable" || standing === "to_read" || standing === "rate_limited");
  if (first !== undefined) return first.standing === "rate_limited" ? first : undefined;
  return accounts.reduce<AccountStanding | undefined>((best, each) => (best === undefined || waitsUntil(each) < waitsUntil(best) ? each : best), undefined);
}

/** For comparing: one of which it is not known when comes late, and one that cannot be used, and may never be, last. */
const waitsUntil = ({ standing, until }: AccountStanding): number =>
  standing === "unavailable" ? Infinity : until === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(until);

/** The limit an agent waits for, as Claude Code reported it. */
export const limitHolding = ({ held }: AgentAccounts): CredentialLimitDto | null => held?.limit ?? null;

/** An agent's accounts while it waits for one of them, and no limit that Claude Code reported says why. */
export type HeldAccounts = AgentAccounts & { readonly held: AccountStanding };
export const heldWithoutLimit = (set: AgentAccounts): HeldAccounts | undefined =>
  set.held === undefined || set.held.limit !== undefined ? undefined : { ...set, held: set.held };

/** Whether it waits for usage to come back, rather than for somebody to set the account right. */
export const waitsForUsage = ({ held }: HeldAccounts): boolean => held.standing === "used_up" || held.standing === "rate_limited";

/** That in a word or two, as the chips on what waits for it say it (`WAKE_WAIT_LABEL`). */
export const heldLabel = ({ held }: HeldAccounts): string =>
  held.standing === "used_up" ? "Usage limit" : held.standing === "rate_limited" ? "Rate limited" : "Account unavailable";

/** Why such an agent's next turn cannot begin, and until when, if that is known. */
export function accountProblem({ held, accounts }: HeldAccounts, at: (iso: string) => string): string {
  const { name, standing, obstacle, until } = held;
  const waits = `The agent's work waits${until === undefined || standing === "unread" ? "" : " until then"}`;
  if (standing === "rate_limited") return `${claudeAccountCalled(name)} is rate limited${until === undefined ? "" : ` until ${at(until)}`}. ${waits}.`;
  if (accounts.length > 1) {
    const first = until === undefined ? "" : ` The first that may be used again is ${accountName(name)}, at ${at(until)}.`;
    return `None of its Claude accounts can be used now.${first} The agent's work waits, and no account outside its order is used instead.`;
  }
  const why =
    standing === "used_up"
      ? `${claudeAccountCalled(name)} has almost none of its included usage left${until === undefined ? ", and it is not known when that resets" : `, which resets at ${at(until)}`}`
      : standing === "unread"
        ? `${claudeAccountCalled(name)} did not say how much of its usage is left${until === undefined ? "" : `, and is asked again after ${at(until)}`}`
        : claudeAccountUnavailable(name, obstacle ?? "unknown");
  return `${why}. ${waits}, and no other account is used instead.`;
}

/** One account's part of that, beside its name: nothing when it can be used, or is only to be read before the next turn. */
export function standingNote({ name, standing, obstacle, until, limit }: AccountStanding, at: (iso: string) => string): string | undefined {
  if (limit !== undefined) return limitUntil(limit, at);
  switch (standing) {
    case "used_up":
      return until === undefined ? "Usage limit; when it resets is not known" : `Usage limit until ${at(until)}`;
    case "rate_limited":
      return until === undefined ? "Rate limited" : `Rate limited until ${at(until)}`;
    case "unread":
      return `Its usage could not be read${until === undefined ? "" : `; Pier tries again after ${at(until)}`}`;
    case "unavailable":
      return `${claudeAccountUnavailable(name, obstacle ?? "unknown")}.`;
    default:
      return undefined;
  }
}

/** An account's wait for a limit, in short: where it is said which account that is. */
export function limitUntil(limit: CredentialLimitDto, at: (iso: string) => string): string {
  const what = limit.failure === "rate_limited" ? "Rate limited" : "Usage limit";
  return limit.reset_reported ? `${what} until ${at(limit.until)}` : `${what}; Pier tries again after ${at(limit.until)}`;
}

// --- Choosing ---

const sameRef = (a: ClaudeAccountRef, b: ClaudeAccountRef): boolean => a.name === b.name && a.who === b.who;

export const sameOrder = (a: readonly ClaudeAccountRef[], b: readonly ClaudeAccountRef[]): boolean =>
  a.length === b.length && a.every((each, index) => sameRef(each, b[index]!));

/** Tells one choice in a dropdown from another: two people may have been signed in to the same folder. */
export const refKey = ({ name, who }: ClaudeAccountRef): string => `${name} ${who}`;

export interface AccountOption {
  readonly ref: ClaudeAccountRef;
  readonly label: string;
}

/** The accounts of a computer that can be chosen now. */
export const accountOptions = (runner: OnRunner | undefined): readonly AccountOption[] =>
  accountsOf(runner).flatMap(({ name, who, email, problem }) =>
    who === undefined || problem !== undefined ? [] : [{ ref: { name, who }, label: email === undefined ? accountName(name) : `${accountName(name)} · ${email}` }],
  );

/**
 * What may stand at `index` of an agent's order: the accounts of its computer that stand nowhere else in it, and the one
 * there now, also when it can no longer be chosen, so that opening the form changes nothing.
 */
export function optionsAt(order: readonly ClaudeAccountRef[], index: number, runner: OnRunner | undefined): readonly AccountOption[] {
  const now = order[index];
  const free = accountOptions(runner).filter(({ ref }) => !order.some((each, at) => at !== index && each.name === ref.name));
  return now === undefined || free.some(({ ref }) => sameRef(ref, now)) ? free : [{ ref: now, label: `${accountName(now.name)} (cannot be used now)` }, ...free];
}

/** The order with the account at `index` moved by one place. */
export function movedBy(order: readonly ClaudeAccountRef[], index: number, by: -1 | 1): readonly ClaudeAccountRef[] {
  const next = [...order];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(index + by, 0, moved);
  return next;
}

// --- The default of a computer ---

/** The Claude accounts of a computer with a card each; none while it has only its own sign-in, a runtime like the others. */
export function claudeCards(runner: Pick<RunnerDto, "claude_accounts" | "disabled_runtimes">): readonly ClaudeAccountReport[] {
  const on = runner.claude_accounts;
  if (on === undefined || runner.disabled_runtimes?.includes(CLAUDE)) return [];
  if (on.accounts.length > 0) return accountsOf(runner);
  // The default chosen went with the last folder: the computer's own sign-in is there to choose again.
  return on.default_account === null ? [] : [{ name: OWN_CLAUDE_ACCOUNT }];
}

/** Whether an account is the computer's default: its own sign-in is, while none was chosen. */
export function isDefault({ name, who }: Chosen, runner: OnRunner): boolean {
  const chosen = runner.claude_accounts?.default_account ?? undefined;
  if (chosen === undefined) return name === OWN_CLAUDE_ACCOUNT;
  return chosen.name === name && (chosen.who === undefined || who === undefined || chosen.who === who);
}

/** The agents of a computer that go by its default: whose Runs do, and those of other runtimes, whose Claude reviews do. */
export function followers(agents: readonly ManagedAgentDto[], runnerId: string): { readonly runs: readonly string[]; readonly reviews: readonly string[] } {
  const none = agents.filter((agent) => agent.runner_id === runnerId && agent.archived_at == null && (agent.claude_accounts ?? []).length === 0);
  return {
    runs: none.filter(({ runtime }) => runtime === CLAUDE).map(({ handle }) => handle),
    reviews: none.filter(({ runtime }) => runtime !== CLAUDE).map(({ handle }) => handle),
  };
}

// --- Who uses which ---

/** An agent under an account it is set to use. */
export interface AccountUser {
  readonly handle: string;
  /** Which of its accounts this one is, from 1, where it has several. */
  readonly place?: number | undefined;
  /** Only the Claude reviews of its Tasks run on the account: the agent itself is of another runtime. */
  readonly reviews?: boolean | undefined;
  /** It was set for whoever was signed in to the account's folder before, and does not use whose it is now. */
  readonly before?: boolean | undefined;
}

export interface AccountUse {
  readonly name: string;
  /** What the computer says of it; none when it is not there any more, and still set for someone. */
  readonly account?: ClaudeAccountReport | undefined;
  /** The agents it is set for: those that use it first before the others, and an agent before the reviews of one. */
  readonly set: readonly AccountUser[];
  /** The Claude agents that use it as the computer's default. */
  readonly byDefault: readonly AccountUser[];
  /** The agents of other runtimes whose Claude reviews do. */
  readonly reviews: readonly string[];
}

/**
 * The accounts of a computer (`claudeCards`), each with who is set to use it, then those that are gone and still set: with
 * the last folder gone the server names no account at all, and an agent set to use it waits all the same. Empty where
 * there is only the computer's own sign-in. It says what is set, not which account a Run is on.
 */
export function accountUse(agents: readonly ManagedAgentDto[], runner: Pick<RunnerDto, "id" | "online" | "claude_accounts" | "disabled_runtimes">): readonly AccountUse[] {
  if (runner.claude_accounts === undefined || runner.disabled_runtimes?.includes(CLAUDE)) return [];
  const here = agents.filter((agent) => agent.runner_id === runner.id && agent.archived_at == null).toSorted((a, b) => a.handle.localeCompare(b.handle));
  const listed = claudeCards(runner);
  if (listed.length === 0 && !here.some((agent) => agent.claude_accounts?.some(({ name }) => name !== OWN_CLAUDE_ACCOUNT))) return [];
  const cards: readonly ClaudeAccountReport[] = listed.length > 0 ? listed : [{ name: OWN_CLAUDE_ACCOUNT }];
  const fallback: Chosen = runner.claude_accounts?.default_account ?? { name: OWN_CLAUDE_ACCOUNT };
  const { runs, reviews } = followers(here, runner.id);
  const signIn = (chosen: Chosen) => (accountObstacle(chosen, runner) === "someone_else" ? { before: true } : {});
  const names = new Set([...cards.map(({ name }) => name), fallback.name, ...here.flatMap((agent) => (agent.claude_accounts ?? []).map(({ name }) => name))]);
  return Array.from(names, (name) => {
    const isFallback = name === fallback.name;
    const set = here.flatMap(({ handle, runtime, claude_accounts: order = [] }) => {
      const at = order.findIndex((each) => each.name === name);
      if (at === -1) return [];
      return [{ handle, ...(order.length > 1 ? { place: at + 1 } : {}), ...(runtime === CLAUDE ? {} : { reviews: true }), ...signIn(order[at]!) }];
    });
    return {
      name,
      account: cards.find((card) => card.name === name),
      set: set.toSorted((a: AccountUser, b: AccountUser) => (a.place ?? 1) - (b.place ?? 1) || Number(a.reviews ?? false) - Number(b.reviews ?? false)),
      byDefault: isFallback ? runs.map((handle) => ({ handle, ...signIn(fallback) })) : [],
      reviews: isFallback ? reviews : [],
    };
  });
}

/** What stands beside an agent's name there: `2nd`, `reviews`, `other sign-in`. */
export const userNote = ({ place, reviews, before }: AccountUser): string =>
  [place !== undefined && (["1st", "2nd", "3rd"][place - 1] ?? `${place}th`), reviews && "reviews", before && "other sign-in"].filter(Boolean).join(" ");

// --- Signing in to one ---

/** In the public copy of Pier's repository (docs/running-agents.md). */
export const SEVERAL_ACCOUNTS_GUIDE_URL = "https://github.com/rubycatco/pier-public/blob/main/docs/running-agents.md#several-claude-accounts-on-one-computer";

const plain = /^[\w@%+=:,./-]+$/;
const quoted = (path: string): string => (plain.test(path) ? path : `'${path.replaceAll("'", String.raw`'\''`)}'`);

/** What signs Claude Code in to the account in a folder, making the folder if need be. Its path is exactly as the daemon has it. */
export function signInCommand(directory: string, name: string): string {
  if (name === OWN_CLAUDE_ACCOUNT) return "claude auth login";
  const folder = quoted(`${directory}/${name}`);
  return `mkdir -p ${folder} && CLAUDE_CONFIG_DIR=${folder} claude auth login`;
}

/** A name for the next account that no folder has yet, so that the command can be used as it stands. */
export function nextName(taken: readonly string[]): string {
  for (let count = 1; ; count += 1) {
    const name = count === 1 ? "work" : `work-${count}`;
    if (!taken.includes(name)) return name;
  }
}
