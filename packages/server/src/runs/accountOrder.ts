/**
 * Which of the Claude accounts in an agent's order its next turn is on (T-2322, docs/DESIGN.md §4.5): the first that has
 * included usage left, looked for from the first one each time. Only worked out here, from what is known; what is read for
 * it, and when, is in accountUsage.ts. It is the same for a turn, a review of the agent's Tasks and what people are shown.
 *
 * An account counts as used up at `USED_UP`, before it is full: past its included usage it may go on at the owner's expense,
 * and nothing Claude Code says tells for certain that it does not. An agent with no order of its own is none of this: it
 * uses its computer's default until that reaches its limit, as before (claudeAccounts.ts).
 */

import type { ClaudeAccountObstacle, ClaudeAccountRef, RuntimeUsageDto, RuntimeUsageWindowDto } from "@pier/shared/protocol";

import { wantedAccount, type ClaudeAccountsOfRunner, type WantedAccount } from "./claudeAccounts.ts";
import type { AccountWait } from "./credentialLimits.ts";

/** How much of a window makes an account used up. Only readings are judged by it: none of it is written to `credential_limits`. */
export const USED_UP = 0.95;
/** A reading counts for this long, and for the shorter time once a window is past `NEARLY`. */
const COUNTS_FOR_MS = 5 * 60_000;
const NEARLY = 0.8;
const NEARLY_COUNTS_FOR_MS = 60_000;

/** What Claude Code last said an account has used. */
export interface AccountReading {
  readonly usage: RuntimeUsageDto;
  readonly readAt: number;
}

/** What is known of an account's usage. */
export interface AccountUsage {
  /** The last read that said it, however old. */
  readonly last?: AccountReading | undefined;
  /** It was given up since `last`, as reads of it said nothing: it is not asked again before then. */
  readonly failedUntil?: number | undefined;
}

export type AccountStanding =
  | { readonly kind: "usable" }
  /** Nothing recent enough is known: it is read before a turn begins on it. */
  | { readonly kind: "to_read" }
  | { readonly kind: "used_up"; readonly until?: Date | undefined }
  /** Held back for a moment, which is waited for: no reason to go to another account. */
  | { readonly kind: "rate_limited"; readonly until: Date }
  | { readonly kind: "unread"; readonly until: Date }
  | { readonly kind: "unavailable"; readonly obstacle: ClaudeAccountObstacle };

const FAMILIES = ["fable", "opus", "sonnet", "haiku"];
/** The one family of models a name is of; undefined when it names none, or it cannot be told. */
function familyOf(name: string | null | undefined): string | undefined {
  const words = (name ?? "").toLowerCase().split(/[^a-z]+/);
  const named = FAMILIES.filter((family) => words.includes(family));
  return named.length === 1 ? named[0] : undefined;
}

/** Whether a window holds up turns of `model`: the account's own, and the week of that model. Of a model it cannot tell, every model's. */
function counts(window: RuntimeUsageWindowDto, model: string | null): boolean {
  const { id = "", scope } = window;
  if (id === "five_hour" || id === "seven_day") return true;
  const ofModels = id.startsWith("model_scoped:") || id === "seven_day_opus" || id === "seven_day_sonnet";
  if (!ofModels) return false;
  const [its, wanted] = [familyOf(scope === undefined || scope.kind === "account" ? id.replaceAll("_", " ") : scope.name), familyOf(model)];
  return its === undefined || wanted === undefined || its === wanted;
}

/** Whether a reading says what the account has used: one with neither of its own windows, only a model's or another app's, does not. */
export const tellsUsage = (usage: RuntimeUsageDto): usage is Extract<RuntimeUsageDto, { readonly status: "available" }> =>
  usage.status === "available" && usage.windows.some(({ id }) => id === "five_hour" || id === "seven_day");

/** When a window resets; not a number where the runtime does not say. */
const resets = (window: RuntimeUsageWindowDto): number => Date.parse(window.resets_at ?? "");

/** What a reading says of an account now, for turns of `model`. */
export function standingBy({ usage, readAt }: AccountReading, model: string | null, now: number): Extract<AccountStanding, { readonly kind: "usable" | "to_read" | "used_up" }> {
  if (!tellsUsage(usage)) return { kind: "to_read" };
  const windows = usage.windows.filter((window) => counts(window, model));
  const full = windows.filter((window) => window.used_ratio >= USED_UP);
  // Until the last of them resets, and not asked meanwhile: it says when that is.
  const ahead = full.map(resets).filter((at) => at > now);
  if (full.length > 0 && ahead.length === full.length) return { kind: "used_up", until: new Date(Math.max(...ahead)) };
  const countsFor = windows.some((window) => window.used_ratio > NEARLY) ? NEARLY_COUNTS_FOR_MS : COUNTS_FOR_MS;
  // What a window held before it reset says nothing of what it holds now.
  const outdated = now - readAt >= countsFor || windows.some((window) => resets(window) > readAt && resets(window) <= now);
  if (outdated) return { kind: "to_read" };
  return full.length > 0 ? { kind: "used_up" } : { kind: "usable" };
}

export interface OrderedAccount {
  readonly ref: ClaudeAccountRef;
  readonly wanted: WantedAccount;
  readonly standing: AccountStanding;
}

/** What the accounts of an order are judged by, on one computer. */
export interface AccountFacts {
  readonly runnerId: string;
  readonly on: ClaudeAccountsOfRunner;
  /** Its daemon says `claude_accounts`. */
  readonly daemonKnows: boolean;
  /** The accounts that wait for a limit now, by `credential_key`. */
  readonly limits: ReadonlyMap<string, AccountWait>;
  readonly usageOf: (account: ClaudeAccountRef) => AccountUsage;
  /** The model that would be used on an account. */
  readonly modelOf: (account: ClaudeAccountRef) => string | null;
  readonly now: Date;
}

/** How each account of the order stands, in the order. */
export function standingsOf(order: readonly ClaudeAccountRef[], { runnerId, on, daemonKnows, limits, usageOf, modelOf, now }: AccountFacts): OrderedAccount[] {
  return order.map((ref) => {
    const wanted = wantedAccount(runnerId, "claude", [ref], on, daemonKnows);
    return { ref, wanted, standing: standingOf(ref, wanted) };
  });

  function standingOf(ref: ClaudeAccountRef, { key, unavailable }: WantedAccount): AccountStanding {
    if (unavailable !== undefined) return { kind: "unavailable", obstacle: unavailable };
    const { last, failedUntil } = usageOf(ref);
    const said = last === undefined ? ({ kind: "to_read" } as const) : standingBy(last, modelOf(ref), now.getTime());
    const limit = limits.get(key);
    if (limit?.failure === "rate_limited" && said.kind !== "used_up") return { kind: "rate_limited", until: limit.until };
    if (limit !== undefined) return { kind: "used_up", until: said.kind === "used_up" && said.until !== undefined && said.until > limit.until ? said.until : limit.until };
    return said.kind === "to_read" && failedUntil !== undefined && failedUntil > now.getTime() ? { kind: "unread", until: new Date(failedUntil) } : said;
  }
}

/** The account a turn may begin on now, or the one that is waited for; undefined for an empty order. */
export function firstOf(accounts: readonly OrderedAccount[]): OrderedAccount | undefined {
  // One still to be read, or held back for a moment, is waited for: the ones after it are for when it is used up.
  const first = accounts.find(({ standing }) => standing.kind === "usable" || standing.kind === "to_read" || standing.kind === "rate_limited");
  if (first !== undefined) return first;
  // None can be used: the one that can be soonest, the first of those alike. One that is not there may never be.
  const soonest = accounts.reduce<OrderedAccount | undefined>((best, each) => (best === undefined || waitsUntil(each.standing) < waitsUntil(best.standing) ? each : best), undefined);
  return soonest;
}

/** For comparing: when an account may be used again, last of all one of which that is not known. */
const waitsUntil = (standing: AccountStanding): number =>
  standing.kind === "unavailable" ? Infinity : "until" in standing && standing.until !== undefined ? standing.until.getTime() : Number.MAX_SAFE_INTEGER;
