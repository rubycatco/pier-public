/**
 * What the choice among an agent's Claude accounts (accountOrder.ts) knows of their usage, and when it is read (T-2322).
 *
 * There is no timer: an account is read when a turn begins on it and nothing recent is known, so none is read while nobody
 * works, nor one behind an account that can be used. Whether the turn waits for the read, as what was read before no longer
 * tells that the account is far from used up, is in accountOrder.ts (T-2589).
 *
 * A read that says nothing is no word of the account: a busy computer starts Claude Code too slowly now and then (T-2403).
 * So it is made once more, `AGAIN_AFTER_MS` later. After two the account is given up, and asked again after
 * `NOT_ASKED_FOR_MS` at the soonest, then once each time. Meanwhile it is passed over, unless the earlier reading will do.
 * That somebody else, or nobody, is signed in there, or a key is used instead, is an answer: the account is given up at once,
 * and what was read of it before counts no more, also once later reads say nothing. Two things are not held against it: what
 * failed before its computer went away, also when that is back by now, and what failed before it was last read, also by
 * someone's refresh of the Computers page. Those readings are the same ones (runtimeUsage.ts), and whoever asks for an
 * account at the same time gets the same read.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { ACCOUNT_NOT_SAID, USAGE_LATE, type ClaudeAccountRef, type RuntimeUsageDto } from "@pier/shared/protocol";

import { tellsUsage, type AccountUsage } from "./accountOrder.ts";
import { accountInKey, type ClaudeAccountsOfRunner } from "./claudeAccounts.ts";
import { credentialKeyOf } from "./credentialLimits.ts";
import type { RuntimeUsage } from "./runtimeUsage.ts";

const ATTEMPTS = 2;
const AGAIN_AFTER_MS = 15_000;
/** No longer with each time in a row: an agent may have no other account, and most turns do not wait for the read. */
const NOT_ASKED_FOR_MS = 2 * 60_000;

export interface AccountUsages {
  /** What is known now of an account, by what is known of its computer's. */
  of(runnerId: string, account: ClaudeAccountRef, on: ClaudeAccountsOfRunner): AccountUsage;
  /** Reads it, unless that is under way or failed just now. Settles once more is known of it, or it is given up for now; never rejects. */
  read(runnerId: string, account: ClaudeAccountRef): Promise<void>;
}

/** When an account was last given up. */
interface GivenUp {
  readonly at: number;
  /** When the first of the reads failed that it was given up for: one that said something after it came in between, or since. */
  readonly failing: number;
  /** When it last said that it is not signed in as chosen, if reads said nothing since: only what was read later counts. */
  readonly refusedAt: number | undefined;
}

/** Why a read said nothing, and whether that is an answer, not a failure that may pass. */
interface Unread {
  readonly why: string;
  readonly refused: boolean;
}

/** An account and whose it was: what is known of one says nothing of another signed in there since. */
const keyOf = (runnerId: string, { name, who }: ClaudeAccountRef): string => `${credentialKeyOf(runnerId, "claude", accountInKey(name))} ${who}`;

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
    givenUp.set(key, { at: now(), failing: refused ? now() : failing, refusedAt: refused ? now() : givenUp.get(key)?.refusedAt });
    console.error(`The usage of the Claude account ${name} on runner ${runnerId} was not read: ${why}. It is not asked again for ${NOT_ASKED_FOR_MS / 60_000} minutes.`);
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
      const counts = given.refusedAt === undefined || (last !== undefined && last.readAt > given.refusedAt);
      return { last: counts ? last : undefined, failedUntil: given.at + NOT_ASKED_FOR_MS };
    },
    read(runnerId, account) {
      const key = keyOf(runnerId, account);
      const already = underWay.get(key);
      if (already !== undefined) return already;
      const given = givenUp.get(key);
      if (given !== undefined && now() < given.at + NOT_ASKED_FOR_MS) return Promise.resolve();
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
