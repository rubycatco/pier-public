/**
 * A runtime's account that reached a usage or rate limit (docs/DESIGN.md §4.5).
 *
 * Reaching a limit is not a failure of the agent's: the turn is done again once the account may be used, it does
 * not count against the agent, and Pier never gives up on its messages for it. Every agent on the account waits:
 * no turn of theirs begins until the time the runtime said the limit resets, or, when it did not say, a wait of
 * Pier's own that doubles each time the limit is reached anew. A turn on the account that is given messages once the
 * wait has run out, and ends well, shows that it can be used again, and ends the wait for all of them.
 *
 * In detail: a turn that fails as `quota` (a usage limit, until it resets) or `rate_limited` (brief throttling) counts
 * as no failure (failures.ts: `runs.retry_at` stays empty), and is kept to be done again (`runs.retry_through`).
 * The table `credential_limits` holds `limited_until` per `credential_key`. A reset time the runtime reported (OAR's
 * `resetsAt`, passed on as `run:turn_end.resets_at`) is waited for when it parses and lies ahead; otherwise Pier waits
 * 1 minute, doubled each time the same account is limited again, up to 60 minutes (`strikes`). While the account
 * waits, no Run is issued for an agent on it, idle Runs get no deliveries, and turns at work are sent no more messages
 * or notices (the daemon would start a new turn with them in a session gone idle); turns already running end as they
 * do. The row is deleted when a turn on the account that really advanced a delivery ends normally, or a review does; the
 * daemon reporting the same turn end twice does not count. Only one let through once the wait had run out does (`limited_until`
 * no later than when the server gave the turn its first delivery, or began the review): one at work since before the
 * limit says nothing of it, and would make the next wait start from a minute again. The row is deleted too when the owner
 * signs the machine's runtime in to another account by a code (runtimeLogins.ts); a turn whose session is still on the old
 * one says so, and neither sets nor ends a wait. So it is when another account is found signed in where a Claude account
 * was (claudeAccounts.ts). A Codex limit reset the machine's owner spends (runtimeUsage.ts), answered
 * by the runtime with `reset`, deletes only the `quota` wait that stood when the attempt was first sent: a conditional
 * delete on `since`, `limited_until` and `strikes`, whose retries reuse the first values. A wait reached anew or
 * extended since, and a short `rate_limited` wait, are kept; `already_redeemed` deletes nothing.
 *
 * The conversation where the limit was reached gets an `event`: of hits in a row only the first leaves one, and a
 * later one only when the runtime reported a reset time (it says how long this wait is). `pier runs`, the `limits`
 * of `GET /api/runs` and an agent's `usage_limit` list the accounts that wait, keeping the reset time the runtime
 * reported apart from the time Pier expects to try again, and phrase both as "new turns may start after this", since
 * slots may still be full.
 *
 * The account is what a Run's `credential_key` names: `<runner>/<runtime>` for the machine's own sign-in, which the
 * agents of a runtime there share, and `<runner>/claude/<name>` for a Claude account beside it (claudeAccounts.ts).
 */

import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";

import { formatMinute, type CredentialLimitDto, type RunTurnEndFrame } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, credentialLimits, runners, runs } from "../db/schema.ts";
import { runtimeOfRun } from "./liveRun.ts";
import { shortReason } from "./runLifecycle.ts";

/** The account the Runs of `runtime` on a machine are admitted by: the machine's own sign-in, or the one called `account`. */
export const credentialKeyOf = (runnerId: string, runtime: string, account?: string): string =>
  account === undefined ? `${runnerId}/${runtime}` : `${runnerId}/${runtime}/${account}`;

/** What a key says after the machine: the runtime, and the account's name unless it is the machine's own sign-in. */
function partsOf(key: string): { readonly runtime: string; readonly account?: string } {
  const [, runtime = "", account] = key.split("/");
  return account === undefined ? { runtime } : { runtime, account };
}

/** What Runs made before accounts were told apart say, or nothing at all. */
const UNNAMED_CREDENTIAL = "default";

const LIMIT_FAILURES = ["quota", "rate_limited"] as const;
export type LimitFailure = (typeof LIMIT_FAILURES)[number];

/** Whether a failed turn's class is a limit of the account's rather than a failure. */
export const isLimitFailure = (failure: string | undefined): failure is LimitFailure =>
  (LIMIT_FAILURES as readonly (string | undefined)[]).includes(failure);

export interface LimitPolicy {
  /** Pier's own wait when the runtime did not say when the limit resets; doubled each time it is reached anew. */
  readonly limitBackoffBaseMs: number;
  readonly limitBackoffMaxMs: number;
}

export interface ReachedLimit {
  readonly failure: LimitFailure;
  /** The runtime's words. */
  readonly reason: string;
  /** When the runtime said the limit resets, as it said it. */
  readonly resetsAt?: string | undefined;
  readonly limitType?: string | undefined;
  /** Reached in a session still on the account the machine was on before (`account_switched`): no wait of the machine's. */
  readonly accountSwitched?: boolean | undefined;
}

/** The limit a turn ended at, by its daemon's report of the end and the runtime's words as they may be shown; undefined when it was none. */
export const reachedLimit = (end: RunTurnEndFrame, said: string | undefined): ReachedLimit | undefined =>
  isLimitFailure(end.error_class)
    ? { failure: end.error_class, reason: said ?? end.error_class, resetsAt: end.resets_at, limitType: end.limit_type, accountSwitched: end.account_switched === true }
    : undefined;

export interface Credential {
  readonly key: string;
  readonly runnerId: string;
  readonly runtime: string;
  /** Its name, unless it is the machine's own sign-in. */
  readonly account?: string;
}

/** Whether a stored key names no account: then the Run was on the machine's own sign-in. */
export const namesNoAccount = (stored: string | null): stored is null => stored === null || stored === UNNAMED_CREDENTIAL;

/** The account a key names. */
export const credentialOf = (key: string, runnerId: string): Credential => ({ key, runnerId, ...partsOf(key) });

/**
 * The account a Run was admitted by, and when the Run began. One that names none, made before accounts were told apart,
 * is on the machine's own sign-in to the Run's runtime.
 */
export async function credentialOfRun(tx: DbTx, runId: string): Promise<(Credential & { readonly startedAt: Date }) | undefined> {
  const [run] = await tx
    .select({ stored: runs.credentialKey, startedAt: runs.startedAt, runnerId: runs.runnerId, runtime: runtimeOfRun })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(eq(runs.id, runId));
  if (run === undefined) return undefined;
  const { stored, startedAt, runnerId, runtime } = run;
  if (!namesNoAccount(stored)) return { ...credentialOf(stored, runnerId), startedAt };
  return runtime === null ? undefined : { ...credentialOf(credentialKeyOf(runnerId, runtime), runnerId), startedAt };
}

/** The reset the runtime reported, when it is one to wait for: a time that parses and has not come yet. */
function reportedReset(resetsAt: string | undefined, now: Date): Date | undefined {
  if (resetsAt === undefined) return undefined;
  const at = Date.parse(resetsAt);
  return Number.isFinite(at) && at > now.getTime() ? new Date(at) : undefined;
}

export interface RecordedLimit {
  /** The limit was reached anew, rather than by another turn while the account was already waiting. */
  readonly fresh: boolean;
  readonly until: Date;
  readonly resetReported: boolean;
  /** Times in a row it was reached anew, this one included, with no turn on the account ending well between. */
  readonly strikes: number;
}

/**
 * The account reached a limit. Reached anew, the account waits from now: until the reset the runtime reported,
 * or for Pier's own wait, doubled for each time in a row. Reached by another turn while the account already waits,
 * as when several agents were at work on it, the wait is not doubled: a reset the runtime reported replaces a
 * wait of Pier's own, and a later reported reset replaces an earlier one. Nothing shortens a reported reset.
 */
export async function recordLimit(
  tx: DbTx,
  credential: Credential,
  limit: ReachedLimit,
  policy: LimitPolicy,
  now: Date,
): Promise<RecordedLimit> {
  const [existing] = await tx
    .select({
      limitedUntil: credentialLimits.limitedUntil,
      resetReported: credentialLimits.resetReported,
      strikes: credentialLimits.strikes,
    })
    .from(credentialLimits)
    .where(eq(credentialLimits.credentialKey, credential.key))
    .for("update");
  const reset = reportedReset(limit.resetsAt, now);
  const about = {
    runnerId: credential.runnerId,
    runtime: credential.runtime,
    failure: limit.failure,
    limitType: limit.limitType ?? null,
    reason: shortReason(limit.reason),
  };

  if (existing !== undefined && existing.limitedUntil > now) {
    const later = (at: Date): Date => (at > existing.limitedUntil ? at : existing.limitedUntil);
    const until = reset === undefined ? existing.limitedUntil : existing.resetReported ? later(reset) : reset;
    const resetReported = existing.resetReported || reset !== undefined;
    await tx
      .update(credentialLimits)
      .set({ ...(reset === undefined ? {} : about), limitedUntil: until, resetReported })
      .where(eq(credentialLimits.credentialKey, credential.key));
    return { fresh: false, until, resetReported, strikes: existing.strikes };
  }

  const strikes = (existing?.strikes ?? 0) + 1;
  const waitMs = Math.min(policy.limitBackoffBaseMs * 2 ** Math.min(strikes - 1, 30), policy.limitBackoffMaxMs);
  const until = reset ?? new Date(now.getTime() + waitMs);
  const row = { ...about, resetReported: reset !== undefined, limitedUntil: until, strikes, since: now };
  await tx
    .insert(credentialLimits)
    .values({ credentialKey: credential.key, ...row })
    .onConflictDoUpdate({ target: credentialLimits.credentialKey, set: row });
  return { fresh: true, until, resetReported: reset !== undefined, strikes };
}

/**
 * A turn or review let through at `admittedAt` ended well: the account can be used again, by every agent on it, if its
 * wait had run out by then. One reached or extended since is kept: this says nothing of it.
 */
export async function endLimitRunOutBy(tx: DbTx, key: string, admittedAt: Date): Promise<void> {
  await tx.delete(credentialLimits).where(and(eq(credentialLimits.credentialKey, key), lte(credentialLimits.limitedUntil, admittedAt)));
}

/** The machine is signed in to another account: whatever the one before waited for is over. */
export async function clearLimit(tx: DbTx, key: string): Promise<boolean> {
  const cleared = await tx
    .delete(credentialLimits)
    .where(eq(credentialLimits.credentialKey, key))
    .returning({ key: credentialLimits.credentialKey });
  return cleared.length > 0;
}

/**
 * Which wait for a usage limit an account is in: the row as it stands. A wait reached anew has a new `since`; one
 * extended by a later reported reset keeps `since` and gets a later `limitedUntil`. So the three tell one wait from
 * any that follows it, without a version column of their own.
 */
export interface QuotaWait {
  readonly since: Date;
  readonly limitedUntil: Date;
  readonly strikes: number;
}

/** The account's wait for a usage limit (`quota`), as it stands now; none for a short rate limit or no wait. */
export async function quotaWaitOf(db: DbPool | DbTx, key: string): Promise<QuotaWait | undefined> {
  const [row] = await db
    .select({ since: credentialLimits.since, limitedUntil: credentialLimits.limitedUntil, strikes: credentialLimits.strikes })
    .from(credentialLimits)
    .where(and(eq(credentialLimits.credentialKey, key), eq(credentialLimits.failure, "quota")));
  return row;
}

/**
 * Ends the wait `wait` names, and no other: one reached anew or extended since, or a rate limit, is kept. True when
 * it ended it. For a limit reset spent while the account waited (T-19).
 */
export async function clearQuotaWait(tx: DbTx, key: string, wait: QuotaWait): Promise<boolean> {
  const cleared = await tx
    .delete(credentialLimits)
    .where(
      and(
        eq(credentialLimits.credentialKey, key),
        eq(credentialLimits.failure, "quota"),
        eq(credentialLimits.since, wait.since),
        eq(credentialLimits.limitedUntil, wait.limitedUntil),
        eq(credentialLimits.strikes, wait.strikes),
      ),
    )
    .returning({ key: credentialLimits.credentialKey });
  return cleared.length > 0;
}

/** How long an account waits, and for what. */
export interface AccountWait {
  readonly failure: LimitFailure;
  readonly until: Date;
}

/** The accounts that wait now, by their keys: no turn on them begins. */
export async function limitedCredentials(db: DbPool | DbTx, now: Date): Promise<ReadonlyMap<string, AccountWait>> {
  const rows = await db
    .select({ key: credentialLimits.credentialKey, failure: credentialLimits.failure, until: credentialLimits.limitedUntil })
    .from(credentialLimits)
    .where(gt(credentialLimits.limitedUntil, now));
  return new Map(rows.map(({ key, failure, until }) => [key, { failure: failure === "rate_limited" ? "rate_limited" : "quota", until }]));
}

/** The accounts that wait now, as people are shown them; only those on `runnerIds` when given. */
export async function listLimits(
  db: DbPool,
  now: Date,
  options: { readonly runnerIds?: readonly string[] } = {},
): Promise<CredentialLimitDto[]> {
  if (options.runnerIds?.length === 0) return [];
  const rows = await db
    .select({
      key: credentialLimits.credentialKey,
      runnerId: credentialLimits.runnerId,
      runnerName: runners.name,
      runtime: credentialLimits.runtime,
      failure: credentialLimits.failure,
      limitType: credentialLimits.limitType,
      reason: credentialLimits.reason,
      resetReported: credentialLimits.resetReported,
      limitedUntil: credentialLimits.limitedUntil,
      since: credentialLimits.since,
    })
    .from(credentialLimits)
    .innerJoin(runners, eq(runners.id, credentialLimits.runnerId))
    .where(
      and(
        gt(credentialLimits.limitedUntil, now),
        options.runnerIds === undefined ? undefined : inArray(credentialLimits.runnerId, [...options.runnerIds]),
      ),
    )
    .orderBy(sql`${credentialLimits.limitedUntil}`);
  return rows.map((row) => ({
    runner_id: row.runnerId,
    runner_name: row.runnerName,
    runtime: row.runtime,
    account: partsOf(row.key).account,
    failure: row.failure === "rate_limited" ? "rate_limited" : "quota",
    limit_type: row.limitType,
    reason: row.reason,
    reset_reported: row.resetReported,
    until: row.limitedUntil.toISOString(),
    since: row.since.toISOString(),
  }));
}

/** What the conversation of the turn that reached a limit anew is told. */
export async function limitNotice(tx: DbTx, agentId: string, credential: Credential, limit: ReachedLimit, recorded: RecordedLimit): Promise<string> {
  const [runner] = await tx.select({ name: runners.name }).from(runners).where(eq(runners.id, credential.runnerId));
  const [agent] = await tx.select({ claudeAccounts: actors.claudeAccounts }).from(actors).where(eq(actors.id, agentId));
  const { runtime, account } = credential;
  const machine = runner?.name ?? "its computer";
  const where = account === undefined ? `${runtime} on ${machine}` : `the ${runtime} account "${account}" on ${machine}`;
  const agents = account === undefined ? `the ${runtime} agents on ${machine}` : "the agents on this account";
  const at = formatMinute(recorded.until.toISOString());
  const what =
    limit.failure === "rate_limited"
      ? `${where.replace(/^the /, "The ")} is rate limited for now (${shortReason(limit.reason)}).`
      : `Reached the usage limit of ${where}${limit.limitType === undefined ? "" : ` (${limit.limitType})`}: ${shortReason(limit.reason)}.`;
  const when = recorded.resetReported
    ? `${runtime} reports that it resets at ${at}.`
    : limit.failure === "rate_limited"
      ? `Pier tries again after ${at}.`
      : `${runtime} did not say when it resets; Pier tries again after ${at}.`;
  // With an order of its own the agent may go on sooner on another account; which, and whether, is not known yet.
  const then =
    credential.runtime === "claude" && agent != null && agent.claudeAccounts !== null
      ? "Until then no turn begins on this account, and this turn is done again as soon as one of the agent's accounts can be used."
      : `Until then ${agents} start no turn; after that this turn is done again once a slot is free.`;
  return `${what} ${when} ${then} Nothing is lost.`;
}
