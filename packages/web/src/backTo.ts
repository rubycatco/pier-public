/**
 * Where a page's back control leads when the page was opened from a list on a phone (T-579).
 *
 * Opening a conversation, thread or Doc from Activity or from the phone's conversation list pushes the new
 * history entry with `{ pierBack: <the list's fragment> }`. The page's back control then goes back to that
 * entry with `history.back()`, so the list comes back as it was (its own entry, scroll and filter) and the
 * history does not grow with every round trip. Without the marker, as for a pasted link, the back control
 * keeps its usual parent.
 */

import { ACTIVITY_HASH, ALL_THREADS_HASH, CHANNELS_HASH, INBOX_HASH, navigateHash, THREADS_HASH } from "./routes.ts";

const RETURNABLE: ReadonlyMap<string, string> = new Map([
  [ACTIVITY_HASH, "Back to Activity"],
  [INBOX_HASH, "Back to Activity"],
  [THREADS_HASH, "Back to Threads"],
  [ALL_THREADS_HASH, "Back to Threads"],
  [CHANNELS_HASH, "Back to all conversations"],
]);

/** The list a history entry was opened from, if it was opened from one that its back control returns to. */
export function pushedFrom(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null || !("pierBack" in state)) return undefined;
  const from = (state as { readonly pierBack: unknown }).pierBack;
  return typeof from === "string" && RETURNABLE.has(from) ? from : undefined;
}

/** The accessible name of a back control that returns to `from`. */
export const backLabelFor = (from: string): string => RETURNABLE.get(from) ?? "Back";

/** True when a list at `from` should open its rows with `openFrom`. */
export const isReturnableList = (from: string): boolean => RETURNABLE.has(from);

/** Opens `href` from the list at `from`, so the opened page's back control returns to it. */
export function openFrom(href: string, from: string): void {
  navigateHash(href, "push", { pierBack: from });
}

/** The current entry's list, read when a back control renders or is pressed. */
export const currentPushedFrom = (): string | undefined =>
  typeof history === "undefined" ? undefined : pushedFrom(history.state);
