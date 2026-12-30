/** An attempt to spend a limit reset (runtimeUsage.ts), what it came to, and how that is said. */

import type { LimitResetOutcome } from "@pier/shared/protocol";

import type { QuotaWait } from "./credentialLimits.ts";

export interface Attempt {
  readonly runnerId: string;
  readonly runtime: string;
  readonly startedAt: number;
  /** The account it was confirmed on (`Read.accountRef`). */
  readonly accountRef: string;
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
export const SPENT: ReadonlySet<LimitResetOutcome> = new Set<LimitResetOutcome>(["reset", "already_redeemed"]);

export const MESSAGES: Readonly<Record<LimitResetOutcome, (name: string) => string>> = {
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

/** Said when an attempt this server does not know is refused: it cannot tell a retry from a new one. */
export const EARLIER_ATTEMPT = "If you were retrying an earlier attempt, whether that one spent a reset shows in the usage of the account it was made on.";
