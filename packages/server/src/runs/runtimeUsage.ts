/**
 * Runtime account usage (T-19): how much of its account's limits each runtime on a machine has used, read from the
 * machine's daemon, and Codex limit resets spent on the owner's word.
 *
 * Each read starts a process of the runtime's on the machine, so it is made only when nobody has read the account
 * yet, or when someone asks to refresh and the last read is more than `RUNTIME_USAGE_TIMING.refreshAfterMs` (30
 * seconds) old (T-51). Otherwise the last read is shown, however old, with when it was made: it is kept in the
 * database per (runner, runtime) (`runtime_usage_snapshots`) and outlives a restart. A read already under way for the
 * same runtime is joined rather than repeated, and a machine is asked for one runtime's read at a time. A refresh that
 * gets no usage (`unavailable`, `reauth_required`, as when the runtime is too slow) keeps the last read that did, and
 * says why. What Pier itself knows of the account, that its agents wait for a limit, comes from `credential_limits`
 * (credentialLimits.ts), not from another read, and is added to the last read when it is shown.
 * An attempt to spend a reset starts no read and drops any read under way: an answer to a read asked for before the
 * reset is never recorded. The last read stays shown, and the page says a reset was spent since it was made and that
 * Refresh reads again.
 *
 * The owner and the agents they made admins read it, as they list the machines (T-407).
 * A reset uses up something of the owner's, so it is spent only for the machine's own owner, never for an agent or
 * another person, and each attempt is named by a key the page makes: the same key again joins the attempt, returns
 * its outcome, or, when its outcome was not seen, asks the runtime again under that key, which cannot spend twice.
 *
 * It is spent only on the account the owner saw when they confirmed (T-2284). The account a machine's runtime is on has
 * a name of Pier's own (`account_ref`), made with the first read of its usage and kept with the reads after it, here
 * and in the database: the page sends it back with the attempt, and another one is refused before anything is sent. It
 * goes with the read once the sign-in there changed or may have (`forget`), also from the database before the daemon is
 * told that its word of the change was taken (`forgotten`), and a read that shows another email or plan makes a new
 * one. The email alone does not do: two accounts may share it. Nor does the time of the read, which every refresh
 * changes: a retry after a restart must still find its account. A sign-in made on the machine itself, without Pier, is
 * seen with the next refresh and not before.
 *
 * A daemon from before T-2300 may switch Codex for the server before this one, and say so late or, killed first, never.
 * What is read on it gets no name, so that no reset is spent there until it is updated and the account read again.
 *
 * A computer's other Claude accounts (claudeAccounts.ts) are read, kept and shown each on its own, under the runtime
 * `claude/<name>` in the table and nowhere else: elsewhere it is `claude` and the account's name. Their reads say whose
 * they are of, and go when somebody else signs in there. No one but the owner is told the email.
 */

import { randomUUID } from "node:crypto";

import { and, eq, lte, sql } from "drizzle-orm";

import {
  AGENT_RUNTIMES,
  claudeAccountUnavailable,
  LIMIT_RESET_FEATURE,
  LIMIT_RESET_SERVER_WAIT_MS,
  REDEEMABLE_RUNTIMES,
  RUNTIME_USAGE_TIMING,
  type CachedRuntimeUsageDto,
  type ClaudeAccountRef,
  type LimitResetBody,
  type LimitResetOutcome,
  type LimitResetResponse,
  type RuntimeLimitResetResultFrame,
  type RuntimeUsageDto,
  type RuntimeUsageFrame,
  type RuntimeUsageResponse,
  type ServerFrame,
} from "@pier/shared/protocol";

import { isOwner, isOwnerOrAdminAgent, requireOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners, runtimeUsageSnapshots } from "../db/schema.ts";
import { ForbiddenError, InvalidRequestError, LimitResetRefusedError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { accountInKey, claudeAccountsOf, withoutAccountDetails, type ClaudeAccountsOfRunner } from "./claudeAccounts.ts";
import { tellsUsage, type AccountReading } from "./accountOrder.ts";
import { clearQuotaWait, credentialKeyOf, listLimits, quotaWaitOf } from "./credentialLimits.ts";
import { EARLIER_ATTEMPT, MESSAGES, SPENT, type Attempt } from "./limitResetAttempts.ts";

/** How many new attempts to spend a reset one account takes in `RESET_ATTEMPT_WINDOW_MS`; retries of one attempt are not counted. */
export const RESET_ATTEMPTS_PER_WINDOW = 5;
export const RESET_ATTEMPT_WINDOW_MS = 60 * 60_000;
/** How long an attempt's outcome is kept, so that a retry with its key is answered with it. */
const ATTEMPT_KEPT_MS = 24 * 60 * 60_000;

const RUNTIME_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", pi: "Pi", kimi: "Kimi Code", dsh: "DeepSeek Harness", "minimax-code": "MiniMax Code", grok: "Grok Build" };
export const nameOf = (runtime: string): string => RUNTIME_NAMES[runtime] ?? runtime;

function checkRuntime(runtime: string): void {
  if (!(AGENT_RUNTIMES as readonly string[]).includes(runtime)) {
    throw new InvalidRequestError(`Pier runs ${AGENT_RUNTIMES.join(", ")}, not "${runtime}".`);
  }
}

export interface RuntimeUsage {
  /** One read of the saved windows for Manage, even when no daemon is connected. */
  cached(actor: Actor): Promise<readonly CachedRuntimeUsageDto[]>;
  /** The runtime's usage on the machine as last read: read now only when nobody has yet, or on `refresh` when the last read is not very recent. */
  read(actor: Actor, runnerId: string, runtime: string, options: { readonly refresh: boolean; readonly account?: string | undefined }): Promise<RuntimeUsageResponse>;
  /** Spends one of the account's limit resets, for the person Pier serves. */
  redeem(actor: Actor, runnerId: string, runtime: string, body: LimitResetBody): Promise<LimitResetResponse>;
  /**
   * The runtime's sign-in on the machine changed or may have (runtimeLogins.ts, earlierSwitches.ts): at once, the old
   * account's reads are dropped, a read under way is not kept, and the attempts to spend a reset made before are not
   * asked again, which could spend a reset of the new account. Settles once the database has dropped the read too, or
   * could not: `forgotten` tries that again. `account` for one of its other Claude accounts.
   */
  forget(runnerId: string, runtime: string, account?: string): Promise<void>;
  /**
   * Settles once the database holds no read from before such a change on the machine that a reset could be spent on after
   * a restart. Rejects when it may: the daemon must then say again what changed, to this server or the next.
   */
  forgotten(runnerId: string): Promise<void>;
  /** What a Claude account was last read to have used, while memory holds it: for the choice among an agent's (accountUsage.ts), and shown to nobody. */
  claudeReading(runnerId: string, account: string | undefined, on: ClaudeAccountsOfRunner): AccountReading | undefined;
  /** Brings the last read of a Claude account to memory from the database. Says whether there is one that said it. */
  loadClaudeReading(runnerId: string, account: string | undefined): Promise<boolean>;
  /** Reads a Claude account now, however new the last read is, and answers what that said, never what is kept from before. Undefined when its computer did not answer. */
  readClaude(runnerId: string, account: ClaudeAccountRef): Promise<RuntimeUsageDto | undefined>;
  /** A daemon's `runtime:usage`. */
  answered(runnerId: string, frame: RuntimeUsageFrame): void;
  /** A daemon's `runtime:limit_reset_result`, also one that comes after the server stopped waiting. */
  resetAnswered(runnerId: string, frame: RuntimeLimitResetResultFrame): void;
  /** A daemon said what it can be asked: one without `LIMIT_RESET_FEATURE` spends no reset, and its accounts get no name. */
  ready(runnerId: string, features: readonly string[] | undefined): void;
  disconnected(runnerId: string): void;
  /** How many limit resets the runner's daemon is spending now. */
  resetsInFlight(runnerId: string): number;
  /** A reset of the runtime's is being spent on the runner now: no sign-in to another account begins meanwhile. */
  resetBeingSpent(runnerId: string, runtime: string): boolean;
}

interface Read {
  readonly usage: RuntimeUsageDto;
  readonly readAt: number;
  /** Pier's name for the account it is of, where its limit resets can be spent; none on a read kept from before there were such names. */
  readonly accountRef?: string;
  /** A limit reset was spent on the account after this read, at this time. */
  readonly resetSpentAt?: number;
  /** Whose sign-in it is of, for one of the computer's other Claude accounts. */
  readonly who?: string;
}

/** A read's usage in the database: as the daemon reported it, with the account's name beside it. */
type StoredUsage = RuntimeUsageDto & { readonly account_ref?: string; readonly account_who?: string };

/** What an account's reads are kept under in the table, beside the runner. */
const storedRuntime = (runtime: string, account: string | undefined): string => (account === undefined ? runtime : `${runtime}/${account}`);

/** Whether a read kept for a Claude account is of whoever is signed in there now; one that does not say is of the computer's own. */
const isOfWhomIsThere = (who: string | undefined, account: string | undefined, on: ClaudeAccountsOfRunner): boolean =>
  account === undefined ? true : who !== undefined && on.accounts[account]?.who === who;

/** A refresh that got no usage, while an earlier read did: that read is kept. */
interface Failed {
  readonly status: "reauth_required" | "unsupported" | "unavailable";
  readonly reason: string;
  readonly at: number;
}

/** What a read now came to: what to show, and why it is not new when the refresh got no usage. */
interface Outcome {
  readonly read: Read;
  readonly failed?: Failed;
}

/** Shown to whoever waited for a read that is of the account there was before. */
const ofTheOldAccount = (readAt: number): Outcome => ({
  read: { usage: { status: "unavailable", reason: "The account was switched while this was read. Refresh to read the new one." }, readAt },
});

interface Runner {
  readonly id: string;
  readonly name: string;
  readonly claude: ClaudeAccountsOfRunner;
}

/** Whose account it is, and where, only the owner is told: not by the email, nor in the runtime's words. */
const shownTo = (actor: Actor, runner: Runner, usage: RuntimeUsageDto): RuntimeUsageDto => {
  if (isOwner(actor)) return usage;
  if (usage.status !== "available") return { ...usage, reason: withoutAccountDetails(usage.reason, runner.claude) };
  const { account: _account, ...rest } = usage;
  return rest;
};

export function createRuntimeUsage({
  db,
  send,
  runtimeEnabled = () => true,
  isRunnerOnline,
  isRunnerHeld = () => false,
  onAccountFreed,
  isSigningIn = () => false,
  knowsClaudeAccounts = () => false,
  now = () => Date.now(),
  readWaitMs = RUNTIME_USAGE_TIMING.serverWaitMs,
  resetWaitMs = LIMIT_RESET_SERVER_WAIT_MS,
}: {
  readonly db: DbPool;
  readonly runtimeEnabled?: (runnerId: string, runtime: string) => boolean;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly isRunnerOnline: (runnerId: string) => boolean;
  /** Whether the runner takes no work now (paused, shutting down, not yet ready): no reset is spent on it then. */
  readonly isRunnerHeld?: (runnerId: string) => boolean;
  /** A reset freed an account that waited for its limit: its agents may start turns again. */
  readonly onAccountFreed?: () => void;
  /** The runtime is being signed in to an account by a code there (runtimeLogins.ts): no reset is spent meanwhile. */
  readonly isSigningIn?: (runnerId: string, runtime: string) => boolean;
  /** Whether the runner's daemon can be told which Claude account to read. One that cannot would read its own sign-in. */
  readonly knowsClaudeAccounts?: (runnerId: string) => boolean;
  readonly now?: () => number;
  readonly readWaitMs?: number;
  readonly resetWaitMs?: number;
}): RuntimeUsage {
  /** The last read of each account, as in the database, once someone has looked at it since the server started. */
  const reads = new Map<string, Read>();
  /** The last refresh of each account, when it got no usage and an earlier read did. */
  const failures = new Map<string, Failed>();
  /** The last read asked of each machine, done or not: the next one is sent after it. */
  const machineReads = new Map<string, Promise<void>>();
  /** Reads under way, by account: whoever asks meanwhile gets the same. */
  const reading = new Map<string, Promise<Outcome>>();
  /** Requests sent to daemons, by request id. */
  const usageRequests = new Map<string, { readonly runnerId: string; readonly resolve: (usage: RuntimeUsageDto) => void; readonly reject: (error: Error) => void }>();
  /** Attempts to spend a reset, by the key the page named them with. */
  const attempts = new Map<string, Attempt>();
  /** Which attempt each reset request sent to a daemon belongs to. */
  const resetRequests = new Map<string, string>();
  /** How often each machine's runtime was or may have been switched to another account: a read begun before is the old account's. */
  const switches = new Map<string, number>();
  /** The last write to the database of each account's read. The next waits for it: a slow one does not undo a later one. */
  const writes = new Map<string, Promise<unknown>>();
  /** Where the database may still hold a read from before the last such change, of a runtime whose resets can be spent. */
  const undropped = new Map<string, { readonly runnerId: string; readonly runtime: string }>();
  /** The machines whose daemon, when last heard, was one that may have changed an account without this server's knowing yet. */
  const olderDaemons = new Set<string>();
  const sameAccount = (attempt: Attempt): boolean => reads.get(credentialKeyOf(attempt.runnerId, attempt.runtime))?.accountRef === attempt.accountRef;

  const findRunner = async (runnerId: string): Promise<Runner> => {
    const [row] = isUuid(runnerId)
      ? await db
          .select({ id: runners.id, name: runners.name, config: runners.config })
          .from(runners)
          .where(eq(runners.id, runnerId.toLowerCase()))
      : [];
    if (row === undefined) throw new RunnerNotFoundError(runnerId);
    return { id: row.id, name: row.name, claude: claudeAccountsOf(row.config) };
  };

  /**
   * The account's last read: from memory, or from the database after a restart. What the database answers counts only
   * while no switch was heard of since the server started: it may be the old account's, not dropped yet or in vain.
   */
  const lastRead = async (runner: Runner, runtime: string, account?: string): Promise<Read | undefined> => {
    const runnerId = runner.id;
    const key = credentialKeyOf(runnerId, runtime, account);
    const kept = reads.get(key);
    if (kept !== undefined) return isOfWhomIsThere(kept.who, account, runner.claude) ? kept : undefined;
    const [row] = await db
      .select({ usage: runtimeUsageSnapshots.usage, readAt: runtimeUsageSnapshots.readAt, resetSpentAt: runtimeUsageSnapshots.resetSpentAt })
      .from(runtimeUsageSnapshots)
      .where(and(eq(runtimeUsageSnapshots.runnerId, runnerId), eq(runtimeUsageSnapshots.runtime, storedRuntime(runtime, account))));
    if (switches.has(key)) return reads.get(key);
    if (row === undefined) return undefined;
    const { account_ref: accountRef, account_who: who, ...usage } = row.usage as StoredUsage;
    if (!isOfWhomIsThere(who, account, runner.claude)) return undefined;
    const stored: Read = {
      usage,
      readAt: row.readAt.getTime(),
      ...(accountRef === undefined ? {} : { accountRef }),
      ...(who === undefined ? {} : { who }),
      ...(row.resetSpentAt === null ? {} : { resetSpentAt: row.resetSpentAt.getTime() }),
    };
    // A read that ended while the database answered is newer.
    const meanwhile = reads.get(key);
    if (meanwhile !== undefined && meanwhile.readAt >= stored.readAt) return meanwhile;
    reads.set(key, stored);
    return stored;
  };

  const inTurn = <T>(key: string, write: () => Promise<T>): Promise<T> => {
    const done = (writes.get(key) ?? Promise.resolve()).then(write);
    writes.set(key, done);
    return done;
  };

  /** Keeps a read in the database; an older one changes nothing there. */
  const store = (runnerId: string, runtime: string, account: string | undefined, read: Read): Promise<void> =>
    inTurn(credentialKeyOf(runnerId, runtime, account), async () => {
      const usage: StoredUsage = {
        ...read.usage,
        ...(read.accountRef === undefined ? {} : { account_ref: read.accountRef }),
        ...(read.who === undefined ? {} : { account_who: read.who }),
      };
      try {
        await db
          .insert(runtimeUsageSnapshots)
          .values({ runnerId, runtime: storedRuntime(runtime, account), usage, readAt: new Date(read.readAt) })
          .onConflictDoUpdate({
            target: [runtimeUsageSnapshots.runnerId, runtimeUsageSnapshots.runtime],
            set: { usage: sql`excluded.usage`, readAt: sql`excluded.read_at`, resetSpentAt: null },
            setWhere: sql`${runtimeUsageSnapshots.readAt} < excluded.read_at`,
          });
      } catch (error) {
        // It is still shown until the server restarts.
        console.error(`Keeping the ${runtime} usage of runner ${runnerId} failed:`, error);
      }
    });

  /**
   * Drops the read of the account before from the database, and says whether it could. Tried again later, it leaves a
   * read of the account there is now.
   */
  const drop = (runnerId: string, runtime: string, account?: string): Promise<boolean> => {
    const key = credentialKeyOf(runnerId, runtime, account);
    const change = switches.get(key);
    if (REDEEMABLE_RUNTIMES.includes(runtime)) undropped.set(key, { runnerId, runtime });
    return inTurn(key, async () => {
      const current = reads.get(key)?.accountRef;
      try {
        await db
          .delete(runtimeUsageSnapshots)
          .where(
            and(
              eq(runtimeUsageSnapshots.runnerId, runnerId),
              eq(runtimeUsageSnapshots.runtime, storedRuntime(runtime, account)),
              current === undefined ? undefined : sql`${runtimeUsageSnapshots.usage}->>'account_ref' is distinct from ${current}`,
            ),
          );
      } catch (error) {
        console.error(`Dropping the ${runtime} usage of runner ${runnerId} after a switch failed:`, error);
        return false;
      }
      // After another change since, there is that one's read to drop.
      if (switches.get(key) === change) undropped.delete(key);
      return true;
    });
  };

  /** The name of the account a new read is of: that of the read before, unless it shows another account. */
  const accountRefOf = (runtime: string, usage: RuntimeUsageDto, before: Read | undefined): string | undefined => {
    if (usage.status !== "available" || !REDEEMABLE_RUNTIMES.includes(runtime)) return undefined;
    const same = before?.usage.status === "available" && before.usage.account === usage.account && before.usage.plan === usage.plan;
    return (same ? before.accountRef : undefined) ?? randomUUID();
  };

  /** Asks the daemon now, joining a read of the same account already under way. */
  const readNow = (runner: Runner, runtime: string, account?: ClaudeAccountRef): Promise<Outcome> => {
    const key = credentialKeyOf(runner.id, runtime, account?.name);
    const underWay = reading.get(key);
    if (underWay !== undefined) return underWay;
    const requestId = randomUUID();
    const switchesBefore = switches.get(key) ?? 0;
    // One read at a time on a machine: each starts a runtime there, and a new machine's cards all ask at once. The
    // wait for the daemon begins when the request is sent.
    const ask = (): Promise<RuntimeUsageDto> =>
      new Promise<RuntimeUsageDto>((resolve, reject) => {
        if (isRunnerOnline(runner.id) && !runtimeEnabled(runner.id, runtime)) {
          reject(new RunnerUnavailableError(`${nameOf(runtime)} is not taking work on ${runner.name}.`));
          return;
        }
        if (account !== undefined && isRunnerOnline(runner.id) && !knowsClaudeAccounts(runner.id)) {
          reject(new RunnerUnavailableError(`The daemon on ${runner.name} is older than this server and reads only the computer's own Claude sign-in: update it.`));
          return;
        }
        usageRequests.set(requestId, { runnerId: runner.id, resolve, reject });
        const timer = setTimeout(
          () =>
            reject(
              new RunnerUnavailableError(
                `The daemon on ${runner.name} did not report ${nameOf(runtime)}'s usage in time. A daemon older than this server cannot report it: update it.`,
              ),
            ),
          readWaitMs,
        );
        timer.unref();
        if (!send(runner.id, { type: "runtime:usage_request", request_id: requestId, runtime, ...(account === undefined ? {} : { claude_account: account }) })) {
          clearTimeout(timer);
          reject(new RunnerUnavailableError(`${runner.name} is not connected, so its usage cannot be read now.`));
        }
      });
    const asked = (machineReads.get(runner.id) ?? Promise.resolve()).then(ask);
    const over = asked.then(
      () => undefined,
      () => undefined,
    );
    machineReads.set(runner.id, over);
    void over.then(() => {
      if (machineReads.get(runner.id) === over) machineReads.delete(runner.id);
    });
    // A reset spent meanwhile makes this read stale: it is kept only while it is still the account's current one.
    const read: Promise<Outcome> = asked
      .then(async (usage): Promise<Outcome> => {
        let done: Read = { usage, readAt: now(), ...(account === undefined ? {} : { who: account.who }) };
        // Whoever waited for it is shown what is kept instead, which says a reset was spent since; never another account's.
        const switched = (): boolean => (switches.get(key) ?? 0) !== switchesBefore;
        if (switched()) return ofTheOldAccount(done.readAt);
        if (reading.get(key) !== read) return { read: reads.get(key) ?? done };
        const before = reads.get(key);
        if (usage.status !== "available" && before?.usage.status === "available") {
          // A runtime too slow this once, or a login to renew, does not hide what was read before; the page says why.
          const failed: Failed = { status: usage.status, reason: usage.reason, at: done.readAt };
          failures.set(key, failed);
          return { read: before, failed };
        }
        const accountRef = olderDaemons.has(runner.id) ? undefined : accountRefOf(runtime, usage, before);
        if (accountRef !== undefined) done = { ...done, accountRef };
        reads.set(key, done);
        failures.delete(key);
        await store(runner.id, runtime, account?.name, done);
        // A switch that came meanwhile drops it from the database behind this write.
        return switched() ? ofTheOldAccount(done.readAt) : { read: done };
      })
      .finally(() => {
        usageRequests.delete(requestId);
        if (reading.get(key) === read) reading.delete(key);
      });
    reading.set(key, read);
    return read;
  };

  /**
   * A reset was spent on the account: the last read, kept on, may show resets it no longer holds, and says so until
   * the account is read again. A read under way is not kept (`settle`), so the next read is from after the reset.
   */
  const resetSpent = async (runnerId: string, runtime: string): Promise<void> => {
    const at = now();
    const key = credentialKeyOf(runnerId, runtime);
    const kept = reads.get(key);
    if (kept !== undefined) reads.set(key, { ...kept, resetSpentAt: at });
    try {
      await db
        .update(runtimeUsageSnapshots)
        .set({ resetSpentAt: new Date(at) })
        .where(and(eq(runtimeUsageSnapshots.runnerId, runnerId), eq(runtimeUsageSnapshots.runtime, runtime), lte(runtimeUsageSnapshots.readAt, new Date(at))));
    } catch (error) {
      console.error(`Noting a limit reset spent on ${runtime} of runner ${runnerId} failed:`, error);
    }
  };

  const respond = async (actor: Actor, runner: Runner, runtime: string, { read, failed }: Outcome, account?: string): Promise<RuntimeUsageResponse> => {
    const usage = shownTo(actor, runner, read.usage);
    const held = usage.status === "available" ? (usage.limit_resets?.available ?? 0) : 0;
    const redeemable = REDEEMABLE_RUNTIMES.includes(runtime);
    const spent = held > 0 && redeemable && read.resetSpentAt !== undefined;
    // Only the owner spends one; an admin agent reads the same account and is told it may not.
    const canRedeem = isOwner(actor) && redeemable && held > 0 && !spent && read.accountRef !== undefined;
    const note =
      usage.status !== "available"
        ? undefined
        : runtime === "claude"
          ? "Claude's limit resets are spent in Claude Code itself, with its /limit-reset command, on this computer."
          : spent
            ? "A limit reset was spent since this was read. Refresh to see what the account holds now."
            : held > 0 && redeemable && olderDaemons.has(runner.id)
              ? "The daemon on this computer is older than this server, so no limit reset is spent here: update it."
              : held > 0 && redeemable && read.accountRef === undefined
                ? "Refresh before a limit reset is spent here: the computer may be on another account since this was read."
                : undefined;
    // Pier's own record of the account, which its agents' turns keep up to date: no read of the runtime's.
    const limit = (await listLimits(db, new Date(now()), { runnerIds: [runner.id] })).find((each) => each.runtime === runtime && each.account === account);
    return {
      runner_id: runner.id,
      runtime,
      ...(account === undefined ? {} : { account }),
      usage,
      read_at: new Date(read.readAt).toISOString(),
      ...(failed === undefined ? {} : { refresh_failed: { status: failed.status, reason: isOwner(actor) ? failed.reason : withoutAccountDetails(failed.reason, runner.claude), at: new Date(failed.at).toISOString() } }),
      ...(limit === undefined ? {} : { limit }),
      can_redeem: canRedeem,
      ...(canRedeem ? { account_ref: read.accountRef } : {}),
      ...(note === undefined ? {} : { redeem_note: note }),
    };
  };

  /**
   * The runtime said it reset the account's limits: agents that waited for them need not wait for the old time.
   * Only the wait there was when the attempt was first sent ends; one reached anew or extended since, as by a turn
   * that reached the limit while a late answer was on its way, is kept, and so is a short rate limit.
   */
  const freeAccount = async (attempt: Attempt): Promise<void> => {
    const { runnerId, runtime, wait } = attempt;
    if (wait === undefined) return;
    try {
      const cleared = await db.transaction((tx) => clearQuotaWait(tx, credentialKeyOf(runnerId, runtime), wait));
      if (cleared) onAccountFreed?.();
    } catch (error) {
      console.error(`Ending the limit wait of ${runtime} on runner ${runnerId} after a reset failed:`, error);
    }
  };

  const settle = (attempt: Attempt, outcome: LimitResetOutcome, reason: string | undefined): void => {
    attempt.state = outcome === "unknown" ? "unknown" : "settled";
    attempt.outcome = outcome;
    if (reason === undefined) delete attempt.reason;
    else attempt.reason = reason;
    // A read under way may answer from before the reset: it is not kept. The last read is still shown, and the page
    // says a reset was spent since; the account is read again when someone asks.
    reading.delete(credentialKeyOf(attempt.runnerId, attempt.runtime));
    // The machine is on another account since: this one's reset neither ends that one's wait nor marks its usage.
    if (!sameAccount(attempt)) return;
    // `already_redeemed` says a reset was spent for this key, not which wait it ended: the wait stays, and the usage
    // read next shows the account as it is.
    attempt.aftermath = Promise.all([
      SPENT.has(outcome) ? resetSpent(attempt.runnerId, attempt.runtime) : undefined,
      outcome === "reset" ? freeAccount(attempt) : undefined,
    ]).then(() => undefined);
  };

  const prune = (): void => {
    for (const [key, attempt] of attempts) if (attempt.state !== "pending" && now() - attempt.startedAt > ATTEMPT_KEPT_MS) attempts.delete(key);
    for (const [requestId, key] of resetRequests) if (!attempts.has(key)) resetRequests.delete(requestId);
  };

  /** Sends the attempt to the daemon, and waits for its answer or gives up on seeing it. */
  const dispatch = (runner: Runner, key: string, attempt: Attempt, resetId: string | undefined): Promise<void> => {
    const requestId = randomUUID();
    attempt.state = "pending";
    attempt.requestId = requestId;
    resetRequests.set(requestId, key);
    attempt.answer = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (attempt.state === "pending" && attempt.requestId === requestId) settle(attempt, "unknown", "The daemon did not answer in time.");
        resolve();
      }, resetWaitMs);
      timer.unref();
      attempt.wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const frame = {
        type: "runtime:limit_reset",
        request_id: requestId,
        runtime: attempt.runtime,
        idempotency_key: key,
        ...(resetId === undefined ? {} : { reset_id: resetId }),
      } as const;
      if (!runtimeEnabled(runner.id, attempt.runtime)) {
        settle(attempt, "not_attempted", `${nameOf(attempt.runtime)} is not taking work on ${runner.name}.`);
        attempt.wake();
      } else if (isRunnerHeld(runner.id)) {
        settle(attempt, "not_attempted", `${runner.name} takes no work now, such as while its daemon changes version. Nothing was spent; try again once it does.`);
        attempt.wake();
      } else if (!send(runner.id, frame)) {
        // Nothing reached the daemon: nothing was spent, and the attempt may be made again.
        settle(attempt, "not_attempted", `${runner.name} is not connected.`);
        attempt.wake();
      }
    });
    return attempt.answer;
  };

  const forget = async (runnerId: string, runtime: string, account?: string): Promise<void> => {
    const key = credentialKeyOf(runnerId, runtime, account);
    switches.set(key, (switches.get(key) ?? 0) + 1);
    reads.delete(key);
    failures.delete(key);
    reading.delete(key);
    await drop(runnerId, runtime, account);
  };

  return {
    forget,

    async forgotten(runnerId) {
      const left = [...undropped.values()].filter((each) => each.runnerId === runnerId);
      const dropped = await Promise.all(left.map(({ runtime }) => drop(runnerId, runtime)));
      if (dropped.includes(false)) throw new Error(`The usage read on runner ${runnerId} before its account changed is still in the database.`);
    },

    async cached(actor) {
      requireOwnerOrAdminAgent(actor);
      const rows = await db.select().from(runtimeUsageSnapshots);
      const accountsOn = new Map((await db.select({ id: runners.id, config: runners.config }).from(runners)).map((runner) => [runner.id, claudeAccountsOf(runner.config)]));
      const result: CachedRuntimeUsageDto[] = [];
      for (const row of rows) {
        const [runtime = row.runtime, account] = row.runtime.split("/");
        const key = credentialKeyOf(row.runnerId, row.runtime);
        // A refresh or reset may have completed while the query was in flight.
        const current = reads.get(key);
        const storedAt = row.readAt.getTime();
        const latest = current && current.readAt >= storedAt ? current : undefined;
        const readAt = latest?.readAt ?? storedAt;
        // A reset invalidates the same reading in both stores, even when only one knows about the reset.
        if (latest?.resetSpentAt !== undefined || (row.resetSpentAt && row.resetSpentAt.getTime() >= readAt)) continue;
        const usage = latest?.usage ?? (row.usage as RuntimeUsageDto);
        const who = latest?.who ?? (row.usage as StoredUsage).account_who;
        if (usage.status !== "available" || !isOfWhomIsThere(who, account, accountsOn.get(row.runnerId) ?? { accounts: {} })) continue;
        result.push({
          runner_id: row.runnerId,
          runtime,
          ...(account === undefined ? {} : { account }),
          read_at: new Date(readAt).toISOString(),
          windows: usage.windows,
          ...((failures.get(key)?.at ?? -Infinity) > readAt && { refresh_failed: true }),
        });
      }
      // The computers' own first: a page from before there were others takes the first of a runtime.
      return result.toSorted((a, b) => Number(a.account !== undefined) - Number(b.account !== undefined));
    },

    async read(actor, runnerId, runtime, { refresh, account: asked }) {
      // As for the list of machines: the person Pier serves, and the agents they made admins, to plan work by (T-407).
      // Spending a reset stays the person's.
      if (!isOwnerOrAdminAgent(actor)) {
        throw new ForbiddenError("Only an owner, or an agent an owner made an admin, can read a computer's runtime usage. Ask an owner to make you an admin on the Manage page.");
      }
      checkRuntime(runtime);
      const account = accountInKey(asked);
      if (account !== undefined && runtime !== "claude") throw new InvalidRequestError(`Only Claude can have several accounts on a computer, not ${nameOf(runtime)}.`);
      const runner = await findRunner(runnerId);
      const who = account === undefined ? undefined : runner.claude.accounts[account]?.who;
      if (account !== undefined && who === undefined) {
        const problem = runner.claude.accounts[account]?.problem ?? "missing";
        throw new RunnerUnavailableError(`${claudeAccountUnavailable(account, problem)} (${runner.name}), so its usage cannot be read.`);
      }
      const kept = await lastRead(runner, runtime, account);
      if (kept !== undefined) {
        const failure = failures.get(credentialKeyOf(runner.id, runtime, account));
        const failed = failure !== undefined && failure.at > kept.readAt ? failure : undefined;
        const tried = Math.max(kept.readAt, failed?.at ?? -Infinity);
        // Shown as it is, however old, unless someone asks for another; a machine that is away cannot be read anyway.
        // A reset spent since the last attempt to read is reason enough to read again at once.
        const spentSinceTried = kept.resetSpentAt !== undefined && kept.resetSpentAt > tried;
        const soon = now() - tried < RUNTIME_USAGE_TIMING.refreshAfterMs && !spentSinceTried;
        if (!refresh || soon || !isRunnerOnline(runner.id)) {
          return respond(actor, runner, runtime, failed === undefined ? { read: kept } : { read: kept, failed }, account);
        }
      }
      const outcome = await readNow(runner, runtime, account === undefined || who === undefined ? undefined : { name: account, who });
      // One joined under way may be of whoever was signed in there before.
      return respond(actor, runner, runtime, outcome.read.who === who ? outcome : ofTheOldAccount(outcome.read.readAt), account);
    },

    claudeReading(runnerId, account, on) {
      const kept = reads.get(credentialKeyOf(runnerId, "claude", account));
      return kept !== undefined && isOfWhomIsThere(kept.who, account, on) ? kept : undefined;
    },

    async loadClaudeReading(runnerId, account) {
      const kept = await lastRead(await findRunner(runnerId), "claude", account);
      return kept !== undefined && tellsUsage(kept.usage);
    },

    async readClaude(runnerId, account) {
      const other = accountInKey(account.name) !== undefined;
      try {
        const { read, failed } = await readNow(await findRunner(runnerId), "claude", other ? account : undefined);
        // One joined under way may be of whoever was signed in there before.
        return failed ?? (other && read.who !== account.who ? ofTheOldAccount(read.readAt).read.usage : read.usage);
      } catch (error) {
        if (error instanceof RunnerUnavailableError) return undefined;
        throw error;
      }
    },

    async redeem(actor, runnerId, runtime, { idempotency_key: given, account_ref: accountRef, reset_id: resetId }) {
      if (!isOwner(actor)) throw new ForbiddenError("Only the owner can spend a limit reset. Ask the owner, naming the machine and runtime: pier manual owner says how.");
      checkRuntime(runtime);
      const runner = await findRunner(runnerId);
      if (!REDEEMABLE_RUNTIMES.includes(runtime)) {
        throw new LimitResetRefusedError(
          runtime === "claude"
            ? "Pier does not spend Claude's limit resets. Use /limit-reset in Claude Code on this computer."
            : `${nameOf(runtime)} has no limit resets that Pier can spend.`,
        );
      }
      // From the database after a restart. What it is compared with below is what memory holds then, not this answer.
      await lastRead(runner, runtime);
      prune();
      const key = given.toLowerCase();
      const account = credentialKeyOf(runner.id, runtime);
      let attempt = attempts.get(key);
      if (attempt !== undefined && (attempt.runnerId !== runner.id || attempt.runtime !== runtime)) {
        throw new InvalidRequestError("That key names an attempt on another computer or runtime. Make a new key for a new attempt.");
      }

      const refuseWhileAccountChanges = (): void => {
        if (olderDaemons.has(runner.id)) throw new LimitResetRefusedError(`The daemon on ${runner.name} is older than this server, so no limit reset was spent now: update it. ${EARLIER_ATTEMPT}`);
        if (isSigningIn(runner.id, runtime)) throw new LimitResetRefusedError(`A sign-in to ${nameOf(runtime)} is under way on ${runner.name}. Nothing was spent; finish or cancel the sign-in first.`);
      };
      if (attempt === undefined) {
        refuseWhileAccountChanges();
        const ofAccount = [...attempts.values()].filter((each) => credentialKeyOf(each.runnerId, each.runtime) === account);
        if (ofAccount.some((each) => each.state === "pending")) {
          throw new LimitResetRefusedError("A reset is being spent on this account now. Wait for its outcome.");
        }
        if (ofAccount.filter((each) => now() - each.startedAt < RESET_ATTEMPT_WINDOW_MS).length >= RESET_ATTEMPTS_PER_WINDOW) {
          throw new LimitResetRefusedError(`At most ${RESET_ATTEMPTS_PER_WINDOW} attempts to spend a reset are taken per account in an hour. Try again later.`);
        }
        if (!isRunnerOnline(runner.id)) throw new RunnerUnavailableError(`${runner.name} is not connected. Nothing was spent.`);
        if (accountRef === undefined) {
          // A page from before accounts had names, or the retry of an attempt it made, which this server does not know.
          throw new LimitResetRefusedError(`This page did not say which ${nameOf(runtime)} account it showed, so no reset was spent now. Reload the page first. ${EARLIER_ATTEMPT}`);
        }
        attempt = { runnerId: runner.id, runtime, startedAt: now(), accountRef, state: "pending" };
        attempts.set(key, attempt);
        try {
          const wait = await quotaWaitOf(db, account);
          if (wait !== undefined) attempt.wait = wait;
          // Compared last: from here to the daemon nothing is waited for, so the account cannot change in between.
          refuseWhileAccountChanges();
          if (!sameAccount(attempt)) {
            throw new LimitResetRefusedError(
              `${runner.name} may be on another ${nameOf(runtime)} account than the one this was confirmed on, so no reset was spent now. ${EARLIER_ATTEMPT}`,
            );
          }
        } catch (error) {
          // Nothing was sent: the attempt is not under way, and must not hold up the next one.
          attempts.delete(key);
          throw error;
        }
        console.info(`Runtime usage: @${actor.handle} spends a ${runtime} limit reset on ${runner.name} (attempt ${key}).`);
        await dispatch(runner, key, attempt, resetId);
      } else if (attempt.state === "pending") {
        await attempt.answer;
      } else if (attempt.state === "unknown" || attempt.outcome === "not_attempted") {
        // Asked again under the same key: the runtime spends nothing a second time, on the account it was first asked on.
        // Compared last: to look whether a sign-in is under way may find one over, and the account another.
        refuseWhileAccountChanges();
        if (!sameAccount(attempt)) {
          throw new LimitResetRefusedError(
            `${runner.name} was switched to another ${nameOf(runtime)} account since this attempt, so it is not tried again: that could spend a reset of the new account. Whether the earlier account's reset was spent shows in its usage once the computer is on it again.`,
          );
        }
        if (!isRunnerOnline(runner.id)) throw new RunnerUnavailableError(`${runner.name} is not connected. Try again once it is.`);
        console.info(`Runtime usage: @${actor.handle} retries spending a ${runtime} limit reset on ${runner.name} (attempt ${key}).`);
        await dispatch(runner, key, attempt, resetId);
      }

      // So that the page, asking right after, sees the wait ended and the reset noted.
      await attempt.aftermath;
      const outcome = attempt.outcome ?? "unknown";
      if (attempt.state !== "pending") console.info(`Runtime usage: attempt ${key} on ${runner.name}/${runtime}: ${outcome}.`);
      const settled = attempt.state === "settled";
      const reason = attempt.reason === undefined || outcome === "reset" || outcome === "already_redeemed" ? "" : ` (${attempt.reason})`;
      return {
        outcome,
        settled,
        message: `${MESSAGES[outcome](nameOf(runtime))}${reason}`,
      };
    },

    answered(runnerId, frame) {
      const asked = usageRequests.get(frame.request_id);
      // Only the machine that was asked answers for it.
      if (asked?.runnerId === runnerId) asked.resolve(frame.usage);
    },

    resetAnswered(runnerId, frame) {
      const key = resetRequests.get(frame.request_id);
      const attempt = key === undefined ? undefined : attempts.get(key);
      if (key === undefined || attempt === undefined || attempt.runnerId !== runnerId) return;
      resetRequests.delete(frame.request_id);
      // A late answer still tells what happened, for the next retry of the same key, and still frees the account. An
      // earlier request's answer counts only when it says the reset was spent: anything else it says is out of date
      // once the attempt was sent again. Nothing overrides an outcome that says the reset was spent.
      const spent = SPENT.has(frame.outcome);
      if (frame.request_id !== attempt.requestId && !spent) return;
      if (attempt.state === "settled" && (!spent || (attempt.outcome !== undefined && SPENT.has(attempt.outcome)))) return;
      console.info(`Runtime usage: the daemon answered attempt ${key}: ${frame.outcome}.`);
      settle(attempt, frame.outcome, frame.reason);
      attempt.wake?.();
    },

    resetBeingSpent(runnerId, runtime) {
      return [...attempts.values()].some((attempt) => attempt.runnerId === runnerId && attempt.runtime === runtime && attempt.state === "pending");
    },

    resetsInFlight(runnerId) {
      return [...attempts.values()].filter((attempt) => attempt.runnerId === runnerId && attempt.state === "pending").length;
    },

    ready(runnerId, features) {
      if (features?.includes(LIMIT_RESET_FEATURE) === true) {
        olderDaemons.delete(runnerId);
        return;
      }
      olderDaemons.add(runnerId);
      // Named by a server before this one, or on a daemon since replaced: dropped before the welcome (`forgotten`).
      for (const runtime of REDEEMABLE_RUNTIMES) void forget(runnerId, runtime);
    },

    disconnected(runnerId) {
      for (const asked of usageRequests.values()) {
        if (asked.runnerId === runnerId) asked.reject(new RunnerUnavailableError("The computer disconnected before it reported its usage."));
      }
      for (const attempt of attempts.values()) {
        if (attempt.runnerId === runnerId && attempt.state === "pending") {
          settle(attempt, "unknown", "The computer disconnected before it answered.");
          attempt.wake?.();
        }
      }
    },
  };
}
