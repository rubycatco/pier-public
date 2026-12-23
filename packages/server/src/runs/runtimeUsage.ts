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
 */

import { randomUUID } from "node:crypto";

import { and, eq, lte, sql } from "drizzle-orm";

import {
  AGENT_RUNTIMES,
  LIMIT_RESET_SERVER_WAIT_MS,
  REDEEMABLE_RUNTIMES,
  RUNTIME_USAGE_TIMING,
  type CachedRuntimeUsageDto,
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
import { clearQuotaWait, credentialKeyOf, listLimits, quotaWaitOf, type QuotaWait } from "./credentialLimits.ts";

/** How many new attempts to spend a reset one account takes in `RESET_ATTEMPT_WINDOW_MS`; retries of one attempt are not counted. */
export const RESET_ATTEMPTS_PER_WINDOW = 5;
export const RESET_ATTEMPT_WINDOW_MS = 60 * 60_000;
/** How long an attempt's outcome is kept, so that a retry with its key is answered with it. */
const ATTEMPT_KEPT_MS = 24 * 60 * 60_000;

const RUNTIME_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", pi: "Pi", kimi: "Kimi Code", dsh: "DeepSeek Harness", "minimax-code": "MiniMax Code" };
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
  read(actor: Actor, runnerId: string, runtime: string, options: { readonly refresh: boolean }): Promise<RuntimeUsageResponse>;
  /** Spends one of the account's limit resets, for the person Pier serves. */
  redeem(actor: Actor, runnerId: string, runtime: string, body: LimitResetBody): Promise<LimitResetResponse>;
  /** The runtime was switched to another account (runtimeAccounts.ts): the old account's reads are dropped, and a read under way is not kept. */
  forget(runnerId: string, runtime: string): Promise<void>;
  /**
   * The runtime's sign-in on the machine changed or may have (runtimeAccounts.ts): the attempts to spend a reset made
   * before are the old account's, and are not asked again, which could spend a reset of the new one.
   */
  moved(runnerId: string, runtime: string): void;
  /** A daemon's `runtime:usage`. */
  answered(runnerId: string, frame: RuntimeUsageFrame): void;
  /** A daemon's `runtime:limit_reset_result`, also one that comes after the server stopped waiting. */
  resetAnswered(runnerId: string, frame: RuntimeLimitResetResultFrame): void;
  disconnected(runnerId: string): void;
  /** How many limit resets the runner's daemon is spending now. */
  resetsInFlight(runnerId: string): number;
  /** A reset of the runtime's is being spent on the runner now: its account is not switched meanwhile. */
  resetBeingSpent(runnerId: string, runtime: string): boolean;
}

interface Read {
  readonly usage: RuntimeUsageDto;
  readonly readAt: number;
  /** A limit reset was spent on the account after this read, at this time. */
  readonly resetSpentAt?: number;
}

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

interface Runner {
  readonly id: string;
  readonly name: string;
}

interface Attempt {
  readonly runnerId: string;
  readonly runtime: string;
  readonly startedAt: number;
  /** How often the machine's runtime had been switched when it was made (`switches`): it is of the account there was then. */
  readonly account: number;
  /** `pending` while the daemon is at it; `unknown` when its outcome was not seen; otherwise what it was. */
  state: "pending" | "unknown" | "settled";
  outcome?: LimitResetOutcome;
  reason?: string;
  /** The request now sent to the daemon for it; an attempt tried again has had others before. */
  requestId?: string;
  /** The account's wait for a usage limit when the attempt was first sent: the one a reset ends, and no later one. */
  wait?: QuotaWait;
  /** Resolves when the daemon answers the request now under way, or the server stops waiting for it. */
  answer?: Promise<void>;
  /** Ending the agents' wait and noting the reset on the last read, after a reset: the outcome is told once they are done. */
  aftermath?: Promise<void>;
  /** Told when the daemon answers. */
  wake?: () => void;
}

/** Outcomes that say the attempt's reset was spent: true whichever request of the attempt says so. */
const SPENT: ReadonlySet<LimitResetOutcome> = new Set<LimitResetOutcome>(["reset", "already_redeemed"]);

const MESSAGES: Readonly<Record<LimitResetOutcome, (name: string) => string>> = {
  reset: (name) => `${name}'s usage limits were reset, and one limit reset was spent.`,
  already_redeemed: () => "This attempt had already gone through: its reset was spent then, and no other one now.",
  nothing_to_reset: () => "No limit needed resetting, so no reset was spent.",
  no_reset: () => "The account holds no limit reset to spend.",
  reauth_required: (name) => `${name} must be logged in again on this computer. Nothing was spent.`,
  unsupported: (name) => `${name} cannot spend a limit reset here. Nothing was spent.`,
  not_attempted: () => "Nothing was tried, so nothing was spent. Try again.",
  unknown: () =>
    "It is not known whether a reset was spent: the answer did not arrive. Try again to find out: the same attempt cannot spend a second reset.",
};

export function createRuntimeUsage({
  db,
  send,
  runtimeEnabled = () => true,
  isRunnerOnline,
  isRunnerHeld = () => false,
  onAccountFreed,
  isSwitching = () => false,
  now = () => Date.now(),
  readWaitMs = RUNTIME_USAGE_TIMING.readTimeoutMs + 5_000,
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
  /** The runtime's sign-in on the machine is being switched to another account now: no reset is spent meanwhile. */
  readonly isSwitching?: (runnerId: string, runtime: string) => boolean;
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
  /** How often each machine's runtime was or may have been switched to another account: a read or an attempt begun before is the old account's. */
  const switches = new Map<string, number>();
  const sameAccount = (attempt: Attempt): boolean => (switches.get(credentialKeyOf(attempt.runnerId, attempt.runtime)) ?? 0) === attempt.account;

  const findRunner = async (runnerId: string): Promise<Runner> => {
    const [row] = isUuid(runnerId)
      ? await db
          .select({ id: runners.id, name: runners.name })
          .from(runners)
          .where(eq(runners.id, runnerId.toLowerCase()))
      : [];
    if (row === undefined) throw new RunnerNotFoundError(runnerId);
    return row;
  };

  /** The account's last read: from memory, or from the database after a restart. */
  const lastRead = async (runnerId: string, runtime: string): Promise<Read | undefined> => {
    const key = credentialKeyOf(runnerId, runtime);
    const kept = reads.get(key);
    if (kept !== undefined) return kept;
    const [row] = await db
      .select({ usage: runtimeUsageSnapshots.usage, readAt: runtimeUsageSnapshots.readAt, resetSpentAt: runtimeUsageSnapshots.resetSpentAt })
      .from(runtimeUsageSnapshots)
      .where(and(eq(runtimeUsageSnapshots.runnerId, runnerId), eq(runtimeUsageSnapshots.runtime, runtime)));
    if (row === undefined) return undefined;
    const stored: Read = {
      usage: row.usage as RuntimeUsageDto,
      readAt: row.readAt.getTime(),
      ...(row.resetSpentAt === null ? {} : { resetSpentAt: row.resetSpentAt.getTime() }),
    };
    // A read that ended while the database answered is newer.
    const meanwhile = reads.get(key);
    if (meanwhile !== undefined && meanwhile.readAt >= stored.readAt) return meanwhile;
    reads.set(key, stored);
    return stored;
  };

  /** Keeps a read in the database; a write that comes after a newer one's changes nothing. */
  const store = async (runnerId: string, runtime: string, read: Read): Promise<void> => {
    try {
      await db
        .insert(runtimeUsageSnapshots)
        .values({ runnerId, runtime, usage: read.usage, readAt: new Date(read.readAt) })
        .onConflictDoUpdate({
          target: [runtimeUsageSnapshots.runnerId, runtimeUsageSnapshots.runtime],
          set: { usage: sql`excluded.usage`, readAt: sql`excluded.read_at`, resetSpentAt: null },
          setWhere: sql`${runtimeUsageSnapshots.readAt} < excluded.read_at`,
        });
    } catch (error) {
      // It is still shown until the server restarts.
      console.error(`Keeping the ${runtime} usage of runner ${runnerId} failed:`, error);
    }
  };

  /** Asks the daemon now, joining a read of the same account already under way. */
  const readNow = (runner: Runner, runtime: string): Promise<Outcome> => {
    const key = credentialKeyOf(runner.id, runtime);
    const underWay = reading.get(key);
    if (underWay !== undefined) return underWay;
    const requestId = randomUUID();
    const account = switches.get(key) ?? 0;
    // One read at a time on a machine: each starts a runtime there, and a new machine's cards all ask at once. The
    // wait for the daemon begins when the request is sent.
    const ask = (): Promise<RuntimeUsageDto> =>
      new Promise<RuntimeUsageDto>((resolve, reject) => {
        if (isRunnerOnline(runner.id) && !runtimeEnabled(runner.id, runtime)) {
          reject(new RunnerUnavailableError(`${nameOf(runtime)} is not taking work on ${runner.name}.`));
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
        if (!send(runner.id, { type: "runtime:usage_request", request_id: requestId, runtime })) {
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
        const done: Read = { usage, readAt: now() };
        // Whoever waited for it is shown what is kept instead, which says a reset was spent since; never another account's.
        if ((switches.get(key) ?? 0) !== account) {
          return { read: { usage: { status: "unavailable", reason: "The account was switched while this was read. Refresh to read the new one." }, readAt: done.readAt } };
        }
        if (reading.get(key) !== read) return { read: reads.get(key) ?? done };
        const before = reads.get(key);
        if (usage.status !== "available" && before?.usage.status === "available") {
          // A runtime too slow this once, or a login to renew, does not hide what was read before; the page says why.
          const failed: Failed = { status: usage.status, reason: usage.reason, at: done.readAt };
          failures.set(key, failed);
          return { read: before, failed };
        }
        reads.set(key, done);
        failures.delete(key);
        await store(runner.id, runtime, done);
        return { read: done };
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

  const respond = async (actor: Actor, runner: Runner, runtime: string, { read, failed }: Outcome): Promise<RuntimeUsageResponse> => {
    const { usage } = read;
    const held = usage.status === "available" ? (usage.limit_resets?.available ?? 0) : 0;
    const redeemable = REDEEMABLE_RUNTIMES.includes(runtime);
    const spent = held > 0 && redeemable && read.resetSpentAt !== undefined;
    const note =
      usage.status !== "available"
        ? undefined
        : runtime === "claude"
          ? "Claude's limit resets are spent in Claude Code itself, with its /limit-reset command, on this computer."
          : spent
            ? "A limit reset was spent since this was read. Refresh to see what the account holds now."
            : undefined;
    // Pier's own record of the account, which its agents' turns keep up to date: no read of the runtime's.
    const limit = (await listLimits(db, new Date(now()), { runnerIds: [runner.id] })).find((each) => each.runtime === runtime);
    return {
      runner_id: runner.id,
      runtime,
      usage,
      read_at: new Date(read.readAt).toISOString(),
      ...(failed === undefined ? {} : { refresh_failed: { status: failed.status, reason: failed.reason, at: new Date(failed.at).toISOString() } }),
      ...(limit === undefined ? {} : { limit }),
      // Only the owner spends one; an admin agent reads the same account and is told it may not.
      can_redeem: isOwner(actor) && redeemable && held > 0 && !spent,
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

  return {
    moved(runnerId, runtime) {
      const key = credentialKeyOf(runnerId, runtime);
      switches.set(key, (switches.get(key) ?? 0) + 1);
    },

    async forget(runnerId, runtime) {
      const key = credentialKeyOf(runnerId, runtime);
      switches.set(key, (switches.get(key) ?? 0) + 1);
      reads.delete(key);
      failures.delete(key);
      reading.delete(key);
      try {
        await db.delete(runtimeUsageSnapshots).where(and(eq(runtimeUsageSnapshots.runnerId, runnerId), eq(runtimeUsageSnapshots.runtime, runtime)));
      } catch (error) {
        console.error(`Dropping the ${runtime} usage of runner ${runnerId} after a switch failed:`, error);
      }
    },

    async cached(actor) {
      requireOwnerOrAdminAgent(actor);
      const rows = await db.select().from(runtimeUsageSnapshots);
      const result: CachedRuntimeUsageDto[] = [];
      for (const row of rows) {
        const key = credentialKeyOf(row.runnerId, row.runtime);
        // A refresh or reset may have completed while the query was in flight.
        const current = reads.get(key);
        const storedAt = row.readAt.getTime();
        const latest = current && current.readAt >= storedAt ? current : undefined;
        const readAt = latest?.readAt ?? storedAt;
        // A reset invalidates the same reading in both stores, even when only one knows about the reset.
        if (latest?.resetSpentAt !== undefined || (row.resetSpentAt && row.resetSpentAt.getTime() >= readAt)) continue;
        const usage = latest?.usage ?? (row.usage as RuntimeUsageDto);
        if (usage.status !== "available") continue;
        result.push({
          runner_id: row.runnerId,
          runtime: row.runtime,
          read_at: new Date(readAt).toISOString(),
          windows: usage.windows,
          ...((failures.get(key)?.at ?? -Infinity) > readAt && { refresh_failed: true }),
        });
      }
      return result;
    },

    async read(actor, runnerId, runtime, { refresh }) {
      // As for the list of machines: the person Pier serves, and the agents they made admins, to plan work by (T-407).
      // Spending a reset stays the person's.
      if (!isOwnerOrAdminAgent(actor)) {
        throw new ForbiddenError("Only an owner, or an agent an owner made an admin, can read a computer's runtime usage. Ask an owner to make you an admin on the Manage page.");
      }
      checkRuntime(runtime);
      const runner = await findRunner(runnerId);
      const kept = await lastRead(runner.id, runtime);
      if (kept !== undefined) {
        const failure = failures.get(credentialKeyOf(runner.id, runtime));
        const failed = failure !== undefined && failure.at > kept.readAt ? failure : undefined;
        const tried = Math.max(kept.readAt, failed?.at ?? -Infinity);
        // Shown as it is, however old, unless someone asks for another; a machine that is away cannot be read anyway.
        // A reset spent since the last attempt to read is reason enough to read again at once.
        const spentSinceTried = kept.resetSpentAt !== undefined && kept.resetSpentAt > tried;
        const soon = now() - tried < RUNTIME_USAGE_TIMING.refreshAfterMs && !spentSinceTried;
        if (!refresh || soon || !isRunnerOnline(runner.id)) {
          return respond(actor, runner, runtime, failed === undefined ? { read: kept } : { read: kept, failed });
        }
      }
      return respond(actor, runner, runtime, await readNow(runner, runtime));
    },

    async redeem(actor, runnerId, runtime, { idempotency_key: given, reset_id: resetId }) {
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
      prune();
      const key = given.toLowerCase();
      const account = credentialKeyOf(runner.id, runtime);
      let attempt = attempts.get(key);
      if (attempt !== undefined && (attempt.runnerId !== runner.id || attempt.runtime !== runtime)) {
        throw new InvalidRequestError("That key names an attempt on another computer or runtime. Make a new key for a new attempt.");
      }

      const switching = `${runner.name} is switching to another ${nameOf(runtime)} account now. Nothing was spent; try again once it has.`;
      if (attempt === undefined) {
        if (isSwitching(runner.id, runtime)) throw new LimitResetRefusedError(switching);
        const ofAccount = [...attempts.values()].filter((each) => credentialKeyOf(each.runnerId, each.runtime) === account);
        if (ofAccount.some((each) => each.state === "pending")) {
          throw new LimitResetRefusedError("A reset is being spent on this account now. Wait for its outcome.");
        }
        if (ofAccount.filter((each) => now() - each.startedAt < RESET_ATTEMPT_WINDOW_MS).length >= RESET_ATTEMPTS_PER_WINDOW) {
          throw new LimitResetRefusedError(`At most ${RESET_ATTEMPTS_PER_WINDOW} attempts to spend a reset are taken per account in an hour. Try again later.`);
        }
        if (!isRunnerOnline(runner.id)) throw new RunnerUnavailableError(`${runner.name} is not connected. Nothing was spent.`);
        attempt = { runnerId: runner.id, runtime, startedAt: now(), account: switches.get(account) ?? 0, state: "pending" };
        attempts.set(key, attempt);
        try {
          const wait = await quotaWaitOf(db, account);
          if (wait !== undefined) attempt.wait = wait;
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
        if (!sameAccount(attempt)) {
          throw new LimitResetRefusedError(
            `${runner.name} was switched to another ${nameOf(runtime)} account since this attempt, so it is not tried again: that could spend a reset of the new account. Whether the earlier account's reset was spent shows in its usage once the computer is on it again.`,
          );
        }
        if (isSwitching(runner.id, runtime)) throw new LimitResetRefusedError(switching);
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
