/**
 * What the choice among an agent's Claude accounts (accountOrder.ts) knows of their usage, and when it is read (T-2322).
 *
 * There is no timer: an account is read when a turn would begin on it and nothing recent enough is known, so none is read
 * while nobody works, nor one behind an account that can be used. How long a reading counts is in accountOrder.ts. What was
 * read earlier never stands in for a read that failed.
 *
 * A read that says nothing is no word of the account: a busy computer starts Claude Code too slowly now and then (T-2403).
 * So it is made once more, `AGAIN_AFTER_MS` later, and the turn waits. After two the account is given up and passed over,
 * the first time for two minutes, and longer each time in a row, when it is asked once. That somebody else, or nobody, is
 * signed in there, or a key is used instead, is an answer: the account is given up at once, and what was read of it before
 * counts no more. Two things are not held against
 * it: what failed before its computer went away, also when that is back by now, and what failed before it was last read,
 * also by someone's refresh of the Computers page. Those readings are the same ones (runtimeUsage.ts), and whoever asks for
 * an account at the same time gets the same read.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { ACCOUNT_NOT_SAID, USAGE_LATE, type ClaudeAccountRef, type RuntimeUsageDto } from "@pier/shared/protocol";

import { tellsUsage, type AccountUsage } from "./accountOrder.ts";
import { accountInKey, type ClaudeAccountsOfRunner } from "./claudeAccounts.ts";
import { credentialKeyOf } from "./credentialLimits.ts";
import type { RuntimeUsage } from "./runtimeUsage.ts";

const ATTEMPTS = 2;
const AGAIN_AFTER_MS = 15_000;
/** How long an account is passed over, by how often in a row it was given up; the last for each time after. */
const PASSED_OVER_MINUTES = [2, 4, 8, 15] as const;

export interface AccountUsages {
  /** What is known now of an account, by what is known of its computer's. */
  of(runnerId: string, account: ClaudeAccountRef, on: ClaudeAccountsOfRunner): AccountUsage;
  /** Reads it, unless that is under way. Settles once more is known of it, or it is given up for now; never rejects. */
  read(runnerId: string, account: ClaudeAccountRef): Promise<void>;
}

/** When an account was last given up, and how often in a row. */
interface GivenUp {
  readonly at: number;
  /** When the first of the reads failed that it was given up for: one that said something after it came in between, or since. */
  readonly failing: number;
  readonly times: number;
  /** It is not signed in as chosen. */
  readonly refused: boolean;
}

/** Why a read said nothing, and whether that is an answer, not a failure that may pass. */
interface Unread {
  readonly why: string;
  readonly refused: boolean;
}

/** An account and whose it was: what is known of one says nothing of another signed in there since. */
const keyOf = (runnerId: string, { name, who }: ClaudeAccountRef): string => `${credentialKeyOf(runnerId, "claude", accountInKey(name))} ${who}`;

const minutesPassedOver = (times: number): number => PASSED_OVER_MINUTES[Math.min(times, PASSED_OVER_MINUTES.length) - 1] ?? 0;

/** Why a read said nothing, for the log: in words of Pier's own, since a daemon's may name whose account it is. */
function whyUnread(said: RuntimeUsageDto | undefined): string {
  if (said === undefined) return "its computer did not answer";
  switch (said.status) {
    case "available":
      return "Claude Code named none of the account's own limits";
    case "reauth_required":
      return "it is not signed in as chosen, or has to be signed in to again";
    case "unsupported":
      return "Claude Code there cannot say";
    case "unavailable":
      if (said.reason === USAGE_LATE) return "Claude Code did not answer in time";
      return said.reason.includes(ACCOUNT_NOT_SAID) ? "Claude Code did not say who is signed in" : "Claude Code could not say";
  }
}

/** Nothing is known and nothing read: an account in an order is then waited for, not used unread. */
export const NO_ACCOUNT_USAGE: AccountUsages = { of: () => ({}), read: () => Promise.resolve() };

export function createAccountUsages({
  usage,
  isRunnerOnline,
  onRead,
  now = () => Date.now(),
  wait = (ms) => sleep(ms, undefined, { ref: false }),
}: {
  readonly usage: Pick<RuntimeUsage, "claudeReading" | "loadClaudeReading" | "readClaude">;
  readonly isRunnerOnline: (runnerId: string) => boolean;
  /** More is known of an account, or it was given up for now. */
  readonly onRead: () => void;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}): AccountUsages & {
  /** The runner's daemon went away. */
  disconnected(runnerId: string): void;
} {
  const underWay = new Map<string, Promise<void>>();
  /** By an account's key and whose it was. One read since is taken out as soon as it is looked at (`of`). */
  const givenUp = new Map<string, GivenUp>();
  /** The accounts of which it was looked whether the database has a reading, from before this server started. */
  const loaded = new Set<string>();
  /** How often each runner's daemon went away: it may be back before anyone looks whether it is there. */
  const wentAway = new Map<string, number>();

  const giveUp = (runnerId: string, { name }: ClaudeAccountRef, key: string, { why, refused }: Unread, failing: number): void => {
    const times = (givenUp.get(key)?.times ?? 0) + 1;
    givenUp.set(key, { at: now(), failing: refused ? now() : failing, times, refused });
    console.error(`The usage of the Claude account ${name} on runner ${runnerId} was not read: ${why}. It is passed over for ${minutesPassedOver(times)} minutes.`);
  };

  /** Reads it once. Undefined when that said what it has used. */
  const readOnce = async (runnerId: string, account: ClaudeAccountRef): Promise<Unread | undefined> => {
    try {
      const said = await usage.readClaude(runnerId, account);
      return said !== undefined && tellsUsage(said) ? undefined : { why: whyUnread(said), refused: said?.status === "reauth_required" };
    } catch {
      // Nothing of the error is logged: it may hold what was read, such as an email.
      return { why: "reading it failed in Pier itself", refused: false };
    }
  };

  const learn = async (runnerId: string, account: ClaudeAccountRef, key: string, away: () => boolean): Promise<void> => {
    if (!loaded.has(key)) {
      loaded.add(key);
      // Judged anew: it may still count, or say that the account is used up until later than now.
      if (await usage.loadClaudeReading(runnerId, accountInKey(account.name)).catch(() => false)) return;
    }
    let failing: number | undefined;
    // Given up before and not read since, it is asked once: a turn waits for each of these.
    for (let left = givenUp.has(key) ? 1 : ATTEMPTS; ; left -= 1) {
      // oxlint-disable-next-line no-await-in-loop -- the second only when the first said nothing.
      const unread = await readOnce(runnerId, account);
      if (unread === undefined) return void givenUp.delete(key);
      if (away()) return;
      failing ??= now();
      if (left === 1 || unread.refused) return giveUp(runnerId, account, key, unread, failing);
      console.error(`The usage of the Claude account ${account.name} on runner ${runnerId} was not read: ${unread.why}. It is read again in ${AGAIN_AFTER_MS / 1_000} seconds.`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await wait(AGAIN_AFTER_MS);
      if (away()) return;
    }
  };

  return {
    of(runnerId, account, on) {
      const last = usage.claudeReading(runnerId, accountInKey(account.name), on);
      const key = keyOf(runnerId, account);
      const given = givenUp.get(key);
      if (given === undefined) return { last };
      if (last !== undefined && tellsUsage(last.usage) && last.readAt > given.failing) {
        givenUp.delete(key);
        return { last };
      }
      return { last: given.refused ? undefined : last, failedUntil: given.at + minutesPassedOver(given.times) * 60_000 };
    },
    read(runnerId, account) {
      const key = keyOf(runnerId, account);
      const already = underWay.get(key);
      if (already !== undefined) return already;
      const before = wentAway.get(runnerId);
      const away = (): boolean => !isRunnerOnline(runnerId) || wentAway.get(runnerId) !== before;
      const learning = learn(runnerId, account, key, away).finally(() => {
        underWay.delete(key);
        onRead();
      });
      underWay.set(key, learning);
      return learning;
    },
    disconnected(runnerId) {
      wentAway.set(runnerId, (wentAway.get(runnerId) ?? 0) + 1);
    },
  };
}
