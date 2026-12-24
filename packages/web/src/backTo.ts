/**
 * Where a page's back control leads from a list (T-579), or between a Doc and its discussion.
 *
 * Opening a conversation, thread or Doc from Activity or from the phone's conversation list pushes the new
 * history entry with `{ pierBack: <the list's fragment> }`. The page's back control then goes back to that
 * entry with `history.back()`, so the list comes back as it was (its own entry, scroll and filter) and the
 * history does not grow with every round trip. Without the marker, as for a pasted link, the back control
 * keeps its usual parent.
 *
 * A Doc may add an entry of its own above the one it was opened in, for one section shown alone (T-1724). That entry
 * keeps the marker and counts what is below it (`pierDepth`), so a control that leaves the page passes both.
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

/** Opens `href` from `from`, so the opened page's back control returns to it. */
export function openFrom(href: string, from: string): void {
  navigateHash(href, "push", { pierBack: from });
}

/** The state for an entry that `href` adds to the page it is on: the same way back, one entry further. */
export function stateAbove(state: unknown, href: string): Record<string, unknown> {
  const { pierPane, pierDepth, ...rest } = (state ?? {}) as Record<string, unknown>;
  return { ...rest, ...(pierPane === undefined || pierPane !== location.hash ? {} : { pierPane: href }), pierDepth: depthOf({ pierDepth }) + 1 };
}

const depthOf = (state: unknown): number => {
  const depth = (state as { readonly pierDepth?: unknown } | null)?.pierDepth;
  return typeof depth === "number" && Number.isInteger(depth) && depth > 0 ? depth : 0;
};

/** What an entry that takes the current one's place has to keep: the entries below it are still there. */
export const keptDepth = (): { readonly pierDepth?: number } => {
  const depth = depthOf(history.state);
  return depth === 0 ? {} : { pierDepth: depth };
};

/** Leaves the page for the entry it was opened from. */
export const goBackFromPage = (): void => history.go(-1 - depthOf(history.state));

/** The current entry's origin, read when a back control renders or is pressed. */
export const currentPushedFrom = (): string | undefined =>
  typeof history === "undefined" ? undefined : pushedFrom(history.state);
