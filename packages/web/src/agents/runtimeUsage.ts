/** How a runtime's account usage is worded on a computer's card: what is shown is in `ui/RuntimeUsage.tsx`. */

import type { RunnerDto, RuntimeLimitResetDto, RuntimeUsageDto, RuntimeUsageWindowDto } from "@pier/shared/protocol";

/** The runtimes on a computer whose usage can be asked: those its daemon last found installed and signed in. */
export function usageRuntimes(runner: Pick<RunnerDto, "runtimes">): string[] {
  return Object.entries(runner.runtimes ?? {})
    .filter(([, catalog]) => catalog.status === "ok")
    .map(([runtime]) => runtime);
}

/** How much is used, as a whole percentage; a little is not rounded down to nothing. */
export function percentUsed(ratio: number): string {
  if (ratio > 0 && ratio < 0.01) return "<1%";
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

/**
 * The key of an attempt to spend a reset whose outcome is not known yet, kept in this tab's session storage so that
 * trying again, even after reloading the page, is the same attempt and cannot spend a second reset.
 */
const pendingKeyName = (runnerId: string, runtime: string): string => `pier.limitReset.${runnerId}.${runtime}`;

export function pendingResetKey(runnerId: string, runtime: string): string | undefined {
  try {
    return sessionStorage.getItem(pendingKeyName(runnerId, runtime)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function keepPendingResetKey(runnerId: string, runtime: string, key: string | undefined): void {
  try {
    if (key === undefined) sessionStorage.removeItem(pendingKeyName(runnerId, runtime));
    else sessionStorage.setItem(pendingKeyName(runnerId, runtime), key);
  } catch {
    // Without storage the key lives as long as the card does.
  }
}

/** A random version 4 UUID, for an attempt's key. Not `crypto.randomUUID`: that exists only on https and localhost. */
export function randomUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
