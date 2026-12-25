/**
 * How a runtime's account usage is worded on a computer's card: what is shown is in `ui/RuntimeUsage.tsx`. The wording
 * the page shares with `pier runners --usage` is in `@pier/shared/protocol` (T-407).
 */

export {
  balanceText,
  heldResets,
  percentUsed,
  readAgo,
  resetCount,
  resetNote,
  upcoming,
  usageLevel,
  usageRuntimes,
} from "@pier/shared/protocol";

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
