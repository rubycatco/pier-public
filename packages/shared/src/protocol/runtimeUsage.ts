/**
 * How much of its account's limits each runtime on a machine has used, as the runtime itself reports it (T-19):
 * its usage windows and when each resets, Codex's credits, and the limit resets the account holds. The server
 * asks a machine's daemon the first time someone looks and then only when someone asks to refresh
 * (`runtime:usage_request`), keeps the last answer in its database and shows it with when it was read, and lets the
 * machine's owner spend a Codex limit reset (`runtime:limit_reset`).
 */

import type { ClaudeAccountRef } from "./claudeAccounts.ts";
import type { CredentialLimitDto } from "./index.ts";
import type { RunnerDto } from "./manage.ts";

/** What one answer may hold; the daemon trims what it sends to fit, so that a long label cannot cost the whole answer. */
export const RUNTIME_USAGE_LIMITS = {
  windows: 30,
  label: 200,
  id: 200,
  text: 500,
  resets: 20,
  reason: 500,
} as const;

/** A daemon's reasons that name no account, which the server knows again to log why one could not be read. */
export const USAGE_LATE = "It did not report its usage in time.";
export const ACCOUNT_NOT_SAID = "Claude Code did not say which account it is signed in to.";

/** What a usage window is tied to: the whole account, one model, or a group of models, by the runtime's names. */
export type RuntimeUsageScopeDto =
  | { readonly kind: "account" }
  | { readonly kind: "model"; readonly name: string }
  | { readonly kind: "models"; readonly name: string };

/** One limit the runtime counts usage against, such as Claude's five-hour session or Codex's week. */
export interface RuntimeUsageWindowDto {
  /** The runtime's own key for it, where it gives one. */
  readonly id?: string | undefined;
  /** The runtime's own name for it, to show. */
  readonly label: string;
  /** How much of it is used, from 0 to 1. */
  readonly used_ratio: number;
  /** When it resets, as an ISO instant, where the runtime says; a time already past means nothing. */
  readonly resets_at?: string | undefined;
  readonly duration_ms?: number | undefined;
  /** Absent when the runtime does not say. */
  readonly scope?: RuntimeUsageScopeDto | undefined;
}

/** A limit reset the account holds (Codex): spending one resets its usage limits. */
export interface RuntimeLimitResetDto {
  readonly id: string;
  readonly status: "available" | "redeeming" | "redeemed" | "unknown";
  readonly granted_at?: string | undefined;
  /** Absent when it does not expire. */
  readonly expires_at?: string | undefined;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
}

/**
 * The runtime's account as it reported it, or why it reported nothing: `reauth_required` when its login on the
 * machine must be renewed, `unsupported` when this runtime or its version cannot say, `unavailable` when it could
 * not be read now (not installed, too slow, failed).
 */
export type RuntimeUsageDto =
  | {
      readonly status: "available";
      /** The plan, in the runtime's words. */
      readonly plan?: string | undefined;
      /** Which account: its email, or the name the runtime shows for it. */
      readonly account?: string | undefined;
      /** The runtime says the account is being held back now. A window that is full can hold it back too. */
      readonly rate_limited: boolean;
      readonly windows: readonly RuntimeUsageWindowDto[];
      /** Extra usage credits (Codex); absent when the runtime does not say. `balance` is the runtime's text, with no unit. */
      readonly credits?: { readonly available: boolean; readonly unlimited?: boolean | undefined; readonly balance?: string | undefined } | undefined;
      /** The limit resets the account holds (Codex); `available` is how many, `resets` the detail the runtime gave. */
      readonly limit_resets?: { readonly available: number; readonly resets?: readonly RuntimeLimitResetDto[] | undefined } | undefined;
    }
  | { readonly status: "reauth_required" | "unsupported" | "unavailable"; readonly reason: string };

/**
 * What became of an attempt to spend a limit reset. `reset`: the limits were reset. `nothing_to_reset`: none needed
 * it, and nothing was spent. `no_reset`: the account holds none. `already_redeemed`: this attempt went through
 * earlier. `reauth_required`, `unsupported`, `not_attempted`: nothing was spent. `unknown`: a reset may have been
 * spent and the answer was not seen; trying the same attempt again cannot spend a second one.
 */
export const LIMIT_RESET_OUTCOMES = [
  "reset",
  "nothing_to_reset",
  "no_reset",
  "already_redeemed",
  "reauth_required",
  "unsupported",
  "not_attempted",
  "unknown",
] as const;
export type LimitResetOutcome = (typeof LIMIT_RESET_OUTCOMES)[number];

/** The runtimes whose limit resets Pier spends. Claude's can be spent only in Claude Code's own `/limit-reset`. */
export const REDEEMABLE_RUNTIMES: readonly string[] = ["codex"];

/**
 * A daemon that says this in `runner:ready` may be asked to spend a limit reset: it never switched any of those runtimes
 * to another account itself. One from before T-2300 may just have, for the server before this one, and its word of that
 * can still be on its way when a reset confirmed on the account before would reach it.
 */
export const LIMIT_RESET_FEATURE = "limit_reset";

// --- Server to daemon ---

/** Read the account usage of `runtime` on this machine. Answered by `runtime:usage` with the same `request_id`. */
export interface RuntimeUsageRequestFrame {
  readonly type: "runtime:usage_request";
  readonly request_id: string;
  readonly runtime: string;
  /** The Claude account to read (T-2321, only to a `claude_accounts` daemon); absent for the computer's own sign-in. */
  readonly claude_account?: ClaudeAccountRef | undefined;
}

/**
 * Spend one limit reset of `runtime`'s account on this machine. `idempotency_key` names the attempt: sent again
 * with the same key, it spends nothing more. Answered by `runtime:limit_reset_result` with the same `request_id`.
 */
export interface RuntimeLimitResetFrame {
  readonly type: "runtime:limit_reset";
  readonly request_id: string;
  readonly runtime: string;
  readonly idempotency_key: string;
  /** Which reset to spend; absent lets the runtime choose. */
  readonly reset_id?: string | undefined;
}

// --- Daemon to server ---

export interface RuntimeUsageFrame {
  readonly type: "runtime:usage";
  readonly request_id: string;
  readonly runtime: string;
  readonly usage: RuntimeUsageDto;
}

export interface RuntimeLimitResetResultFrame {
  readonly type: "runtime:limit_reset_result";
  readonly request_id: string;
  readonly runtime: string;
  readonly outcome: LimitResetOutcome;
  /** The runtime's reason, for an outcome that has one. */
  readonly reason?: string | undefined;
}

/**
 * How a switch to another account ended that a server from before T-2390 had asked for, by daemons that made them. Only
 * what `runs/earlierSwitches.ts` needs of it is read here.
 */
export interface RuntimeAccountResultFrame {
  readonly type: "runtime:account_result";
  readonly request_id: string;
  readonly runtime: string;
  /** `switched`, or `unknown` where it may have been; of the others, none changed anything. */
  readonly outcome: string;
}

// --- HTTP ---

/**
 * `GET /api/runners/:id/runtime-usage/:runtime`; `?refresh=true` reads again unless the last read is very recent, and
 * `?account=<name>` reads one of the computer's other Claude accounts. An admin agent is not told whose account it is.
 */
export interface RuntimeUsageResponse {
  readonly runner_id: string;
  readonly runtime: string;
  /** The Claude account asked for with `?account=` (claudeAccounts.ts); absent for the computer's own sign-in. */
  readonly account?: string | undefined;
  /** What the runtime reported when it was last read; it may be old, and is read again only when someone asks. */
  readonly usage: RuntimeUsageDto;
  /** When the runtime was read. */
  readonly read_at: string;
  /**
   * The last refresh, when it got no usage (`reauth_required`, `unsupported`, `unavailable`) while an earlier read
   * did: `usage` is that earlier read, kept, and this says why it was not replaced.
   */
  readonly refresh_failed?: { readonly status: "reauth_required" | "unsupported" | "unavailable"; readonly reason: string; readonly at: string } | undefined;
  /** The account waits for a limit now: Pier's own record, from its agents' turns, newer than any read. */
  readonly limit?: CredentialLimitDto | undefined;
  /** The caller may spend one of the account's limit resets here now. */
  readonly can_redeem: boolean;
  /** With `can_redeem`: names the account this usage is of, to send with the reset. Another once the runtime's sign-in changed or may have. */
  readonly account_ref?: string | undefined;
  /** Why not, when the account holds a reset the caller cannot spend from here. */
  readonly redeem_note?: string | undefined;
}

/** `POST /api/runners/:id/runtime-usage/:runtime/limit-reset`. A new `idempotency_key` for each attempt; the same one to retry it. */
export interface LimitResetBody {
  readonly idempotency_key: string;
  /** The `account_ref` of the usage the owner confirmed on. */
  readonly account_ref?: string | undefined;
  readonly reset_id?: string | undefined;
}

export interface LimitResetResponse {
  readonly outcome: LimitResetOutcome;
  /** False for `unknown`: retry with the same key to learn what happened. */
  readonly settled: boolean;
  /** What happened, in a sentence to show. Read the usage again for what the account holds now. */
  readonly message: string;
}

// --- Wording, shared by the Manage page and `pier runners --usage` (T-407) ---

/** The runtimes on a computer whose usage can be asked: enabled ones its daemon last found installed and signed in. */
export function usageRuntimes(runner: Pick<RunnerDto, "runtimes" | "disabled_runtimes">): string[] {
  return Object.entries(runner.runtimes ?? {})
    .filter(([runtime, catalog]) => catalog.status === "ok" && !runner.disabled_runtimes?.includes(runtime))
    .map(([runtime]) => runtime);
}

/** How much is used, as a whole percentage; a little is not rounded down to nothing. */
export function percentUsed(ratio: number): string {
  if (ratio > 0 && ratio < 0.01) return "<1%";
  if (ratio >= 0.995 && ratio < 1) return ">99%";
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
}

/** `full` from 100 %, `high` from 80 %: a full window holds agents back even when the runtime does not say so. */
export function usageLevel(ratio: number): "normal" | "high" | "full" {
  if (ratio >= 1) return "full";
  return ratio >= 0.8 ? "high" : "normal";
}

/** A time the runtime said is still to come, or nothing: one already past, or none at all (some say 1970), means nothing. */
export function upcoming(iso: string | undefined, now: Date): Date | undefined {
  if (iso === undefined) return undefined;
  const at = Date.parse(iso);
  return Number.isFinite(at) && at > now.getTime() ? new Date(at) : undefined;
}

/** `3 d 4 h`, `3 h 20 min`, `12 min`, `under a minute`. */
export function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}

/** When a window resets, with times as `at` writes them; nothing when the runtime gave no time still to come. */
export function resetNote(window: Pick<RuntimeUsageWindowDto, "resets_at">, now: Date, at: (iso: string) => string): string | undefined {
  const when = upcoming(window.resets_at, now);
  return when === undefined ? undefined : `Resets in ${span(when.getTime() - now.getTime())}, ${at(when.toISOString())}`;
}

/** The credits balance as the runtime gave it, without a unit; a long number is shortened to two decimals. */
export function balanceText(balance: string): string {
  const value = Number(balance);
  if (balance.trim() === "" || !Number.isFinite(value)) return balance;
  return value.toLocaleString("en", { maximumFractionDigits: 2 });
}

/** The account's limit resets that can be spent now. */
export function heldResets(usage: RuntimeUsageDto): readonly RuntimeLimitResetDto[] {
  if (usage.status !== "available") return [];
  return (usage.limit_resets?.resets ?? []).filter((reset) => reset.status === "available");
}

/** `1 limit reset`, `2 limit resets`. */
export const resetCount = (count: number): string => `${count} limit reset${count === 1 ? "" : "s"}`;

/** How long ago the runtime was read. */
export function readAgo(readAt: string, now: Date): string {
  const ms = now.getTime() - Date.parse(readAt);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  return `${span(ms)} ago`;
}
