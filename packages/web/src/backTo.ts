/**
 * Where a page's back control leads from a list (T-579), or between a Doc and its discussion.
 *
 * Opening a conversation, thread or Doc from Activity or from the phone's conversation list pushes the new
 * history entry with `{ pierBack: <the list's fragment> }`. The page's back control then goes back to that
 * entry with `history.back()`, so the list comes back as it was (its own entry, scroll and filter) and the
 * history does not grow with every round trip. Without the marker, as for a pasted link, the back control
 * keeps its usual parent.
 */

import { ACTIVITY_HASH, ALL_THREADS_HASH, CHANNELS_HASH, INBOX_HASH, boardScope, hashForBoard, navigateHash, placeFromHash, THREADS_HASH } from "./routes.ts";

const RETURNABLE: ReadonlyMap<string, string> = new Map([
  [ACTIVITY_HASH, "Back to Activity"],
  [INBOX_HASH, "Back to Activity"],
  [THREADS_HASH, "Back to Threads"],
  [ALL_THREADS_HASH, "Back to Threads"],
  [CHANNELS_HASH, "Back to all conversations"],
]);

/** Only a plain overview, possibly grouped or in a channel. A decision or an open Task is not a list. */
function isOverview(hash: string): boolean {
  const place = placeFromHash(hash);
  return place?.kind === "board" && !place.outcome && hash === hashForBoard(undefined, boardScope(place), place.home);
}

/** A round trip between a Doc and its discussion should also return to the exact entry, including any pane. */
function returnLabel(from: string): string | undefined {
  const doc = /^#\/(d|t)\/D-[1-9]\d{0,14}$/.exec(from);
  if (doc) return doc[1] === "d" ? "Back to Doc" : "Back to discussion";
  return RETURNABLE.get(from) ?? (isOverview(from) ? "Back to Overview" : undefined);
}

/** The destination to which this entry's back control can return. */
export function pushedFrom(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null || !("pierBack" in state)) return undefined;
  const from = (state as { readonly pierBack: unknown }).pierBack;
  return typeof from === "string" && returnLabel(from) !== undefined ? from : undefined;
}

/** The accessible name of a back control that returns to `from`. */
export const backLabelFor = (from: string): string => returnLabel(from) ?? "Back";

/** True when a list at `from` should open its rows with `openFrom`. */
export const isReturnableList = (from: string): boolean => RETURNABLE.has(from) || isOverview(from);

/** Opens `href` from `from`, so the opened page's back control returns to it. */
export function openFrom(href: string, from: string): void {
  navigateHash(href, "push", { pierBack: from });
}

/** The current entry's origin, read when a back control renders or is pressed. */
export const currentPushedFrom = (): string | undefined =>
  typeof history === "undefined" ? undefined : pushedFrom(history.state);
