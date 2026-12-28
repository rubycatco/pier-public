/**
 * What only one of a browser's pages may do (T-2148). `localStorage` cannot tell them apart: one that is busy still reads
 * its old copy seconds after another one wrote. A lock can, and the browser takes it back when the page is gone.
 */

import { randomKey } from "../messages/sendAttempt.ts";

/** In ms. What one page does another one sees after a few, unless it is busy. */
export const SEEN = 200;

/**
 * Takes a lock for as long as this page is open. False when another page has it; undefined in a browser without locks: it
 * has them only over https and on this machine.
 */
export function take(name: string): Promise<boolean | undefined> {
  return new Promise((tell) => {
    if (!("locks" in navigator)) return void tell(undefined);
    navigator.locks.request(name, { ifAvailable: true }, (lock) => {
      tell(lock !== null);
      return lock === null ? undefined : new Promise<never>(() => undefined);
    }).catch(() => tell(undefined));
  });
}

const lockOf = (id: string): string => `pier-page ${id}`;
/** In a browser without locks, at once. */
const hold = async (name: string, mode: LockMode, until: () => Promise<never> | undefined): Promise<void> => {
  if ("locks" in navigator) await navigator.locks.request(name, { mode }, until);
};
let own: string | undefined;

/** The browser's pages, for what one keeps there and another one may offer once it is gone. */
export interface Pages {
  /** This one. */
  id(): string;
  /** Resolves once that one is gone, or after a moment when nobody can tell (not `sure`). */
  gone(id: string): Promise<void>;
  sure(): boolean;
}

export const pages: Pages = {
  id() {
    if (own === undefined) {
      own = randomKey();
      hold(lockOf(own), "exclusive", () => new Promise<never>(() => undefined)).catch(() => undefined);
    }
    return own;
  },
  async gone(id) {
    if (id === own) return new Promise(() => undefined);
    // It may have asked for its lock only a moment ago.
    await new Promise((resolve) => setTimeout(resolve, SEEN));
    // One that is closing gives it back when it is done with that, which takes a busy browser longer than any wait would be.
    await hold(lockOf(id), "shared", () => undefined).catch(() => undefined);
  },
  sure: () => "locks" in navigator,
};
