/**
 * How a runtime's account usage is worded on a computer's card: what is shown is in `ui/RuntimeUsage.tsx`. The wording
 * the page shares with `pier runners --usage` is in `@pier/shared/protocol` (T-407).
 */

import type { LimitResetBody } from "@pier/shared/protocol";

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

/** An attempt to spend a reset, as it is sent: each time it is tried again too, whatever the card shows by then. */
export interface ResetAttempt {
  readonly key: string;
  /** The `account_ref` of the usage its owner confirmed on; undefined where the server named none. */
  readonly accountRef: string | undefined;
}

export const resetBody = ({ key, accountRef }: ResetAttempt): LimitResetBody => ({
  idempotency_key: key,
  // A server that names no account refuses a request that does.
  ...(accountRef === undefined ? {} : { account_ref: accountRef }),
});

/**
 * An attempt whose outcome is not known yet, kept in this tab's session storage so that trying again, even after
 * reloading the page, is the same attempt and cannot spend a second reset. Written as its key, then a space and its
 * account where it has one: a page from before accounts were named left the key alone.
 */
const pendingName = (runnerId: string, runtime: string): string => `pier.limitReset.${runnerId}.${runtime}`;

export function pendingReset(runnerId: string, runtime: string): ResetAttempt | undefined {
  try {
    const kept = sessionStorage.getItem(pendingName(runnerId, runtime));
    if (kept === null) return undefined;
    const space = kept.indexOf(" ");
    return space === -1 ? { key: kept, accountRef: undefined } : { key: kept.slice(0, space), accountRef: kept.slice(space + 1) };
  } catch {
    return undefined;
  }
}

export function keepPendingReset(runnerId: string, runtime: string, attempt: ResetAttempt | undefined): void {
  try {
    if (attempt === undefined) sessionStorage.removeItem(pendingName(runnerId, runtime));
    else sessionStorage.setItem(pendingName(runnerId, runtime), attempt.accountRef === undefined ? attempt.key : `${attempt.key} ${attempt.accountRef}`);
  } catch {
    // Without storage the attempt lives as long as the card does.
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
