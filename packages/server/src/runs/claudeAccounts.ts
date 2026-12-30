/**
 * The Claude accounts signed in side by side on a computer, and which one an agent's Runs use (T-2321, docs/DESIGN.md
 * §4.5). What an account is, and how the daemon tells one from another, is in protocol/claudeAccounts.ts.
 *
 * The owner may set a default for a computer (`runners.config.claude_default_account`) and those of an agent, before
 * that default (`actors.claude_accounts`, in order: which of several a turn begins on is in accountOrder.ts). Both name the
 * account and whose it was when chosen. With neither, the agent's Runs use the computer's own sign-in, exactly as before
 * there were accounts: nothing is said of it to the daemon and nothing is checked. A chosen account that is not there, is
 * signed out or is somebody else's by now is waited for: its agents' messages stay here (`account_unavailable`) and never
 * go to one not chosen for them.
 *
 * What the daemon last reported (`runner:models`) is kept in `runners.config.claude_accounts`, which no one is shown as
 * it is: emails are for the owner alone, and `runners.runtime_models` is shown whole by servers from before this.
 *
 * `since` is when the sign-in there now was first seen, null for the computer's own while it has had no other. All that
 * began before it is another account's: such a Run's or review's word of a limit says nothing of this one, a session of
 * its is not continued, and the wait and the usage read before go. An account that only cannot be used for the moment
 * keeps its `who` and its `since`.
 */

import { isDeepStrictEqual } from "node:util";

import { eq, inArray, sql } from "drizzle-orm";

import {
  CLAUDE_ACCOUNT_NAME,
  claudeAccountUnavailable,
  OWN_CLAUDE_ACCOUNT,
  type ClaudeAccountObstacle,
  type ClaudeAccountRef,
  type ClaudeAccountReport,
  type ClaudeAccountsReport,
  type RunnerClaudeAccountsDto,
  type CredentialLimitDto,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import { actorNamed } from "../actors/handles.ts";
import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, credentialLimits, runners } from "../db/schema.ts";
import { InvalidRequestError, RunnerNotFoundError } from "../errors.ts";
import { credentialKeyOf, credentialOfRun, listLimits, namesNoAccount, type Credential } from "./credentialLimits.ts";
import type { AdmittedRun } from "./runLifecycle.ts";

const CLAUDE = "claude";

/** One account as last reported. `who` and `since` stay through a `problem`; both are absent until it was signed in once. */
export interface KnownClaudeAccount extends Omit<ClaudeAccountReport, "name"> {
  readonly since?: string | null | undefined;
}

/** What is known of a computer's accounts, and the default the owner set. */
export interface ClaudeAccountsOfRunner {
  /** Undefined until a daemon that knows of accounts has reported. */
  readonly directory?: string | undefined;
  readonly accounts: Readonly<Record<string, KnownClaudeAccount>>;
  readonly byDefault?: ClaudeAccountRef | undefined;
}

type Config = Readonly<Record<string, unknown>> | null | undefined;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

const isRef = (value: unknown): value is ClaudeAccountRef =>
  isObject(value) && typeof value.name === "string" && CLAUDE_ACCOUNT_NAME.test(value.name) && typeof value.who === "string" && value.who !== "";

/** Reads what `runners.config` holds of them; the accounts in it are written only by `accountsReported`. */
export function claudeAccountsOf(config: Config): ClaudeAccountsOfRunner {
  const kept = config?.claude_accounts;
  const byDefault = config?.claude_default_account;
  return {
    ...(isObject(kept) && typeof kept.directory === "string" ? { directory: kept.directory } : {}),
    accounts: isObject(kept) && isObject(kept.accounts) ? (kept.accounts as Readonly<Record<string, KnownClaudeAccount>>) : {},
    ...(isRef(byDefault) ? { byDefault } : {}),
  };
}

/** The account an agent's Runs are to use, by its own choice (`actors.claude_accounts`) or its computer's default; undefined for neither. */
const chosenAccount = (picked: readonly ClaudeAccountRef[] | null, on: ClaudeAccountsOfRunner): ClaudeAccountRef | undefined => picked?.[0] ?? on.byDefault;

/** What the chosen account is called in a key and to people: undefined for the computer's own sign-in. */
export const accountInKey = (name: string | undefined): string | undefined => (name === OWN_CLAUDE_ACCOUNT ? undefined : name);

/** The account a Run is to use, and whether it can. */
export interface WantedAccount {
  /** `credential_key` of Runs on it. */
  readonly key: string;
  /** Its name in the key; undefined for the computer's own sign-in. */
  readonly account?: string | undefined;
  /** What the daemon is told: only of an account someone chose. */
  readonly ref?: ClaudeAccountRef | undefined;
  /** A Run on it from before this is on another sign-in; null when there was none before. */
  readonly since: Date | null;
  readonly unavailable?: ClaudeAccountObstacle | undefined;
  /** With `unavailable`, when it is looked at again, if that is known. */
  readonly until?: Date | undefined;
  /** It waits for a limit, or is as good as used up (accountOrder.ts): no turn begins on it. Until when, for one of an agent's order. */
  readonly limited?: { readonly until?: Date | undefined } | undefined;
}

/** Whether the computer has an account beside its own sign-in. */
export const hasNamedAccounts = (on: ClaudeAccountsOfRunner): boolean => Object.keys(on.accounts).some((name) => name !== OWN_CLAUDE_ACCOUNT);

const sinceOf = (account: KnownClaudeAccount | undefined): Date | null => (account?.since == null ? null : new Date(account.since));

function whyUnavailable(chosen: ClaudeAccountRef, on: ClaudeAccountsOfRunner, daemonKnows: boolean): ClaudeAccountObstacle | undefined {
  if (!daemonKnows) return "old_daemon";
  // While it has no other, the daemon does not report the computer's own: it looks whose that is as each session begins.
  if (chosen.name === OWN_CLAUDE_ACCOUNT && !hasNamedAccounts(on)) return undefined;
  const account = on.accounts[chosen.name];
  if (account === undefined) return "missing";
  if (account.problem !== undefined) return account.problem;
  return account.who === chosen.who ? undefined : "someone_else";
}

/** The account the Runs of an agent on `runtime` are to use on the computer. `daemonKnows`: its daemon says `claude_accounts`. */
export function wantedAccount(
  runnerId: string,
  runtime: string,
  picked: readonly ClaudeAccountRef[] | null,
  on: ClaudeAccountsOfRunner,
  daemonKnows: boolean,
): WantedAccount {
  if (runtime !== CLAUDE) return { key: credentialKeyOf(runnerId, runtime), since: null };
  const chosen = chosenAccount(picked, on);
  const name = chosen?.name ?? OWN_CLAUDE_ACCOUNT;
  const unavailable = chosen === undefined ? undefined : whyUnavailable(chosen, on, daemonKnows);
  return {
    key: credentialKeyOf(runnerId, runtime, accountInKey(name)),
    account: accountInKey(name),
    ref: chosen,
    since: sinceOf(on.accounts[name]),
    ...(unavailable === undefined ? {} : { unavailable }),
  };
}

/** Whether a Run is on the account wanted now, and on the sign-in there now. */
export const isOnAccount = (wanted: WantedAccount, run: AdmittedRun): boolean =>
  (namesNoAccount(run.credentialKey) ? wanted.account === undefined : run.credentialKey === wanted.key) && isOfSignIn(wanted.since, run.startedAt);

/** Whether what began at `startedAt` was on the sign-in first seen at `since`, and not on one before it. */
const isOfSignIn = (since: Date | null, startedAt: Date): boolean => since === null || startedAt >= since;

/** A computer's accounts as they stand in the database. */
export async function accountsOn(db: DbPool | DbTx, runnerId: string): Promise<ClaudeAccountsOfRunner> {
  const [row] = await db.select({ config: runners.config }).from(runners).where(eq(runners.id, runnerId));
  return claudeAccountsOf(row?.config);
}

/**
 * Whether what ran on `credential` from `startedAt` was on the sign-in there now. If not, or the account is there no
 * more, what it reports of a limit is about neither, however late it comes.
 */
export function isPresentSignIn(credential: Credential, startedAt: Date, on: ClaudeAccountsOfRunner): boolean {
  if (credential.runtime !== CLAUDE) return true;
  const account = on.accounts[credential.account ?? OWN_CLAUDE_ACCOUNT];
  return (account !== undefined || credential.account === undefined) && isOfSignIn(sinceOf(account), startedAt);
}

/** The account a Run was admitted by, as `credentialOfRun`, if the sign-in there is still the Run's. */
export async function accountOfRun(tx: DbTx, runId: string) {
  const credential = await credentialOfRun(tx, runId);
  return credential !== undefined && isPresentSignIn(credential, credential.startedAt, await accountsOn(tx, credential.runnerId)) ? credential : undefined;
}

/**
 * The wait for a limit that holds an agent up now, of `listLimits`: that of the account its next Run is to use, and none that
 * another account on its computer waits for, or the sign-in of somebody else under the same name. Of an order, the one that
 * ends first, and only while no account in it could be used: whether one of those has usage left is not known here.
 */
export async function limitsOfAgents(
  db: DbPool,
  now: Date,
  runnerIds: readonly string[],
): Promise<(agent: { readonly runnerId: string | null; readonly runtime: string | null; readonly claudeAccounts: readonly ClaudeAccountRef[] | null }) => CredentialLimitDto | null> {
  const limits = await listLimits(db, now, { runnerIds });
  const rows = limits.length === 0 ? [] : await db.select({ id: runners.id, config: runners.config }).from(runners).where(inArray(runners.id, [...runnerIds]));
  const on = new Map(rows.map((row) => [row.id, claudeAccountsOf(row.config)]));
  return ({ runnerId, runtime, claudeAccounts }) => {
    const its = limits.filter((limit) => limit.runner_id === runnerId && limit.runtime === runtime);
    const known = runnerId === null ? undefined : on.get(runnerId);
    const chosen = claudeAccounts ?? (known?.byDefault === undefined ? undefined : [known.byDefault]);
    if (runtime !== CLAUDE || known === undefined || chosen === undefined) return its.find(({ account }) => account === undefined) ?? null;
    const there = chosen.filter((ref) => whyUnavailable(ref, known, true) === undefined);
    const waits = there.map(({ name }) => its.find(({ account }) => account === accountInKey(name)));
    // A short wait is waited for: the accounts after it are for when it is used up (accountOrder.ts).
    const first = waits.find((limit) => limit?.failure !== "quota");
    return first ?? (waits.includes(undefined) ? null : (its.find((limit) => waits.includes(limit)) ?? null));
  };
}

/** The accounts after a report, and those whose sign-in is new, another or gone: what was known under their names is void. */
export function afterReport(
  before: ClaudeAccountsOfRunner,
  report: ClaudeAccountsReport,
  now: Date,
): { readonly accounts: Readonly<Record<string, KnownClaudeAccount>>; readonly replaced: readonly string[] } {
  const accounts: Record<string, KnownClaudeAccount> = {};
  const replaced: string[] = [];
  for (const { name, ...said } of report.accounts) {
    const known = before.accounts[name];
    if (said.who === undefined) {
      // Signed out, or it could not be told: whose it was last still counts, should the same one be back.
      accounts[name] = { ...said, ...(known?.who === undefined ? {} : { who: known.who, since: known.since ?? null }) };
      continue;
    }
    if (known?.who === said.who) {
      accounts[name] = { ...said, since: known.since ?? null };
      continue;
    }
    // The computer's own was there before it was first reported, and what ran on it counts.
    const asBefore = known?.who === undefined && name === OWN_CLAUDE_ACCOUNT;
    accounts[name] = { ...said, since: asBefore ? null : now.toISOString() };
    if (!asBefore) replaced.push(name);
  }
  // The computer's own is no longer reported once it is alone again: kept, to tell whether it is another when next reported.
  const alone = before.accounts[OWN_CLAUDE_ACCOUNT];
  if (alone !== undefined && !(OWN_CLAUDE_ACCOUNT in accounts)) accounts[OWN_CLAUDE_ACCOUNT] = alone;
  const gone = Object.keys(before.accounts).filter((name) => !(name in accounts));
  return { accounts, replaced: [...replaced, ...gone] };
}

/**
 * Keeps what a daemon reported, and ends the waits of the accounts whose sign-in is another one now. Says which those
 * are and whether anything changed; undefined for a computer that is no more.
 */
async function accountsReported(
  db: DbPool,
  runnerId: string,
  report: ClaudeAccountsReport,
  now: Date,
): Promise<{ readonly replaced: readonly string[]; readonly changed: boolean } | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ config: runners.config }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
    if (row === undefined) return undefined;
    const before = claudeAccountsOf(row.config);
    const { accounts, replaced } = afterReport(before, report, now);
    const kept = JSON.stringify({ claude_accounts: { directory: report.directory, accounts } });
    const known = claudeAccountsOf({ ...row.config, ...(JSON.parse(kept) as Record<string, unknown>) });
    if (isDeepStrictEqual(known, before)) return { replaced: [], changed: false };
    await tx.update(runners).set({ config: sql`${runners.config} || ${kept}::jsonb` }).where(eq(runners.id, runnerId));
    if (replaced.length > 0) {
      const keys = replaced.map((name) => credentialKeyOf(runnerId, CLAUDE, accountInKey(name)));
      await tx.delete(credentialLimits).where(inArray(credentialLimits.credentialKey, keys));
    }
    return { replaced, changed: true };
  });
}

/**
 * The computers' accounts as the orchestrator dispatches by them, in memory. All that changes them goes through its
 * queue, so what is read here holds until the end of a pass.
 */
export function createClaudeAccounts(db: DbPool) {
  const known = new Map<string, ClaudeAccountsOfRunner>();
  const on = async (runnerId: string): Promise<ClaudeAccountsOfRunner> => {
    const kept = known.get(runnerId);
    if (kept !== undefined) return kept;
    const read = await accountsOn(db, runnerId);
    known.set(runnerId, read);
    return read;
  };
  return {
    on,
    /** What each account there offers, by its name. */
    async offered(runnerId: string): Promise<(name: string) => RuntimeCatalogDto | undefined> {
      const [row] = await db.select({ models: runners.runtimeModels }).from(runners).where(eq(runners.id, runnerId));
      const accounts = await on(runnerId);
      return (name) => catalogOf(name, accounts, row?.models ?? null);
    },
    /** The owner changed the computer's settings, or its daemon connected anew: read again when next asked. */
    readAgain: (runnerId: string): void => void known.delete(runnerId),
    async reported(runnerId: string, report: ClaudeAccountsReport, now: Date) {
      const outcome = await accountsReported(db, runnerId, report, now);
      known.delete(runnerId);
      return outcome;
    },
    /** What a runtime said, without the emails of the computer's accounts and the folder they are in: others read it. */
    withoutDetails: async (runnerId: string, said: string): Promise<string> => withoutAccountDetails(said, await on(runnerId)),
  };
}

/** An email address, not a package with its version (`oar@1.2.0`). */
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-][\p{L}\p{N}._%+'-]*@(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+/gu;

/**
 * `said` without the emails of the computer's accounts and the folder they are in, which only its owner is shown. On a
 * computer with several accounts no email at all: an account signed out or replaced since is not among them, and what
 * ran on it may still fail in its name.
 */
export function withoutAccountDetails(said: string, { directory, accounts }: ClaudeAccountsOfRunner): string {
  if (directory === undefined) return said;
  const hidden = [directory, ...Object.values(accounts).map(({ email }) => email)].filter((each) => each !== undefined && each !== "");
  return hidden
    .reduce<string>((text, each) => text.replaceAll(new RegExp((each as string).replaceAll(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`), "gi"), "…"), said)
    .replaceAll(EMAIL, "…");
}

/** What a chosen account offers: the computer's own keeps its list with the other runtimes'. */
export const catalogOf = (
  name: string,
  on: ClaudeAccountsOfRunner,
  runtimeModels: Readonly<Record<string, RuntimeCatalogDto>> | null,
): RuntimeCatalogDto | undefined => (name === OWN_CLAUDE_ACCOUNT ? runtimeModels?.[CLAUDE] : on.accounts[name]?.catalog);

/** The model that is used when none is named, as in a review; null when the list does not say, or there is none. */
export function defaultModelOf(catalog: RuntimeCatalogDto | undefined): string | null {
  if (catalog?.status !== "ok") return null;
  return catalog.models.find((m) => m.default === true)?.id ?? catalog.models[0]?.id ?? null;
}

/** Refuses a choice that is not, as its computer last said, an account signed in there now. */
function refuseUnknownAccount(chosen: ClaudeAccountRef, on: ClaudeAccountsOfRunner, runnerName: string): void {
  const account = on.accounts[chosen.name];
  if (account?.who === chosen.who && account.problem === undefined) return;
  const why = account === undefined ? "missing" : (account.problem ?? "someone_else");
  throw new InvalidRequestError(`${claudeAccountUnavailable(chosen.name, why)} (${runnerName}). Look at the computer's accounts again and choose one that is signed in.`);
}

/** Refuses it for the computer `runnerId`, whose row stays locked until what was chosen is saved. */
export async function checkAccountOn(tx: DbTx, runnerId: string, chosen: ClaudeAccountRef): Promise<void> {
  const [row] = await tx.select({ name: runners.name, config: runners.config }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
  if (row === undefined) throw new RunnerNotFoundError("No such computer.");
  refuseUnknownAccount(chosen, claudeAccountsOf(row.config), row.name);
}

/**
 * Sets which Claude accounts an agent uses, or none for its computer's default. Of any runtime: a Claude review of its
 * Tasks is paid by the same (panels/runnerSelection.ts). A Run at work is left to finish on the account it began with.
 */
export async function setAgentClaudeAccounts(tx: DbTx, caller: Actor, handle: string, chosen: readonly ClaudeAccountRef[]): Promise<void> {
  requireOwner(caller);
  const name = handle.replace(/^@/, "");
  const [agent] = await tx.select({ id: actors.id, kind: actors.kind, runnerId: actors.defaultRunnerId }).from(actors).where(actorNamed(name)).for("no key update");
  if (agent?.kind !== "agent") throw new InvalidRequestError(`No agent is called @${name}.`);
  if (chosen.length > 0 && agent.runnerId === null) throw new InvalidRequestError(`@${name} has no computer yet, so there is no account to choose.`);
  for (const account of chosen) await checkAccountOn(tx, agent.runnerId as string, account);
  await tx.update(actors).set({ claudeAccounts: chosen.length === 0 ? null : chosen }).where(eq(actors.id, agent.id));
}

/**
 * A computer's accounts as they are shown: whole to its owner, who chooses among them; to an admin agent only what each
 * is called and whether it can be used. Undefined where no daemon that knows of accounts has reported.
 */
export function claudeAccountsDto(config: Config, forOwner: boolean, daemonKnows: boolean): RunnerClaudeAccountsDto | undefined {
  const on = claudeAccountsOf(config);
  const { directory, accounts, byDefault } = on;
  if (directory === undefined) return undefined;
  return {
    supported: daemonKnows,
    ...(forOwner ? { directory } : {}),
    default_account: byDefault === undefined ? null : forOwner ? byDefault : { name: byDefault.name },
    accounts: (hasNamedAccounts(on) ? Object.entries(accounts) : []).map(([name, { since: _since, who, email, organization, plan, problem, catalog }]) => ({
      name,
      ...(problem === undefined ? {} : { problem }),
      ...(forOwner ? { who, email, organization, plan, catalog } : {}),
    })),
  };
}
