/**
 * What the All accounts popup (ui/AccountsUsage.tsx, T-828) says of each computer's runtime accounts: the accounts
 * magpie keeps there, and what it last read of each one's usage. It is read only when the owner opens the popup or
 * presses Refresh, through the owner's list of accounts (protocol/runtimeAccounts.ts); nothing of it is kept.
 *
 * | Block                                  | Shown                                                     |
 * |----------------------------------------|-----------------------------------------------------------|
 * | Computer offline                       | `offline`: not asked                                      |
 * | Asked, no answer yet                   | `reading`, with the seconds it has taken                  |
 * | Request failed, or magpie did not list | `failed`, with the reason the server or the daemon gave   |
 * | Listed, no account                     | `none`                                                    |
 * | Listed                                 | `accounts`; an account without windows or balance says so |
 *
 * Steps: closed, nothing is read; opening it reads every block once; Refresh reads them all again, and an answer to an
 * earlier read is dropped.
 */

import {
  percentUsed,
  usageLevel,
  type RunnerDto,
  type RuntimeAccountDto,
  type RuntimeAccountsResponse,
  type RuntimeAccountWindowDto,
} from "@pier/shared/protocol";

/** magpie reads accounts not in use less often: a read older than this is marked as old. */
export const STALE_READ_MS = 60 * 60_000;

export type AccountsBlock =
  | { readonly kind: "offline" }
  | { readonly kind: "reading"; readonly startedAt: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "none" }
  | { readonly kind: "accounts"; readonly accounts: readonly RuntimeAccountDto[] };

/** What a block shows once its answer came. */
export function blockOf(answer: RuntimeAccountsResponse): AccountsBlock {
  if (answer.outcome !== "listed") {
    return { kind: "failed", reason: answer.message ?? "magpie did not list the accounts." };
  }
  if (answer.accounts.length === 0) return { kind: "none" };
  return { kind: "accounts", accounts: answer.accounts };
}

/** The computers the popup asks, online first, then by name; an offline one is shown but not asked. */
export function computersToAsk(runners: readonly RunnerDto[]): readonly RunnerDto[] {
  return runners.toSorted((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

const money = (value: number, unit: string): string =>
  unit === "USD" ? `$${value.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${value.toLocaleString("en", { maximumFractionDigits: 2 })} ${unit}`;

export interface WindowView {
  readonly name: string;
  /** How much is used, 0 to 1, where it can be told. */
  readonly ratio: number | undefined;
  readonly level: "normal" | "high" | "full";
  /** `35%`, or `$65.74 of $100.00` for an amount. */
  readonly used: string;
}

/** One allowance as the popup shows it: a percentage, or an amount with its unit (Claude's usage credits, in USD). */
export function windowView(window: RuntimeAccountWindowDto): WindowView {
  if (window.unit === undefined) {
    const ratio = window.used / 100;
    return { name: window.name, ratio, level: usageLevel(ratio), used: percentUsed(ratio) };
  }
  const total = window.remaining === undefined ? undefined : window.used + window.remaining;
  const ratio = total === undefined || total <= 0 ? undefined : window.used / total;
  return {
    name: window.name,
    ratio,
    level: ratio === undefined ? "normal" : usageLevel(ratio),
    used: total === undefined ? money(window.used, window.unit) : `${money(window.used, window.unit)} of ${money(total, window.unit)}`,
  };
}

/** magpie reported nothing of the account's usage: no window and no balance. */
export const noUsage = (account: RuntimeAccountDto): boolean => (account.windows ?? []).length === 0 && account.balance === undefined;

/** The read is older than `STALE_READ_MS`. */
export function staleRead(readAt: string | undefined, now: number): boolean {
  if (readAt === undefined) return false;
  const at = Date.parse(readAt);
  return Number.isFinite(at) && now - at > STALE_READ_MS;
}

/** `12 s` taken so far by a read still under way. */
export const waited = (startedAt: number, now: number): string => `${Math.max(0, Math.floor((now - startedAt) / 1000))} s`;
