/**
 * What the page does on a phone while the software keyboard is up, and which pointer and width it is on.
 *
 * `@rubycatco/ios-keyboard-viewport`, taken out of this file, tells whether the keyboard is up and writes
 * `--app-height`, `--app-offset-top` and `data-keyboard-open` on `<html>`, which place `#root` and the top-level
 * portals above it (`index.css`). Here are the sizes Pier's own fields take meanwhile, and the media queries.
 */

import { installKeyboardViewport, type KeyboardViewportOptions } from "@rubycatco/ios-keyboard-viewport";

export const DESKTOP_COMPOSER_MAX_HEIGHT_PX = 200;
export const KEYBOARD_COMPOSER_MAX_HEIGHT_PX = 108;
export const KEYBOARD_COMPOSER_MIN_HEIGHT_PX = 88;

const MENTION_LIST_KEYBOARD_MAX_HEIGHT_PX = 180;
const MENTION_LIST_MIN_HEIGHT_PX = 112;
const MENTION_LIST_MIN_CONTEXT_PX = 80;
const MENTION_LIST_GAP_PX = 6;
const MENTION_LIST_TOP_CLEARANCE_PX = 8;

/**
 * Maximum auto-growing textarea height for `Composer`. Keeps desktop and hardware-keyboard
 * composing at `200px`, and caps touch software-keyboard composing so message context stays readable.
 */
export function computeComposerMaxHeightPx(keyboardOpen: boolean, visualHeightPx?: number): number {
  if (!keyboardOpen) return DESKTOP_COMPOSER_MAX_HEIGHT_PX;
  if (visualHeightPx === undefined || visualHeightPx <= 0) return KEYBOARD_COMPOSER_MAX_HEIGHT_PX;
  return Math.max(
    KEYBOARD_COMPOSER_MIN_HEIGHT_PX,
    Math.min(KEYBOARD_COMPOSER_MAX_HEIGHT_PX, Math.round(visualHeightPx * 0.24)),
  );
}

/**
 * Maximum height for the `@` mention listbox above a composer while the software keyboard is open,
 * keeping reading context visible and preventing the menu from colliding with the pane header.
 * Returns `undefined` when no software keyboard is open so CSS `max-h-64` applies unchanged.
 */
export function computeMentionListMaxHeightPx(params: {
  readonly keyboardOpen: boolean;
  readonly anchorTopPx: number;
  readonly topBoundaryPx: number;
}): number | undefined {
  if (!params.keyboardOpen) return undefined;
  const available = Math.floor(params.anchorTopPx - params.topBoundaryPx - MENTION_LIST_GAP_PX);
  const hardMax = Math.max(48, available - MENTION_LIST_TOP_CLEARANCE_PX);
  const preferred = Math.min(
    MENTION_LIST_KEYBOARD_MAX_HEIGHT_PX,
    Math.max(MENTION_LIST_MIN_HEIGHT_PX, available - MENTION_LIST_MIN_CONTEXT_PX),
  );
  return Math.min(hardMax, preferred);
}

export interface KeyboardViewportSnapshot {
  readonly keyboardOpen: boolean;
  readonly visualHeightPx: number | undefined;
}

const CLOSED_KEYBOARD_SNAPSHOT: KeyboardViewportSnapshot = {
  keyboardOpen: false,
  visualHeightPx: undefined,
};

let keyboardViewportSnapshot: KeyboardViewportSnapshot = CLOSED_KEYBOARD_SNAPSHOT;
const keyboardViewportListeners = new Set<() => void>();

function setKeyboardViewportSnapshot(next: KeyboardViewportSnapshot): void {
  if (
    keyboardViewportSnapshot.keyboardOpen === next.keyboardOpen &&
    keyboardViewportSnapshot.visualHeightPx === next.visualHeightPx
  ) {
    return;
  }
  keyboardViewportSnapshot = next.keyboardOpen ? next : CLOSED_KEYBOARD_SNAPSHOT;
  for (const listener of keyboardViewportListeners) listener();
}

export function getKeyboardViewportSnapshot(): KeyboardViewportSnapshot {
  return keyboardViewportSnapshot;
}

export function subscribeKeyboardViewport(listener: () => void): () => void {
  keyboardViewportListeners.add(listener);
  return () => {
    keyboardViewportListeners.delete(listener);
  };
}

/** Follows the software keyboard from here on, for the stylesheet and for `subscribeKeyboardViewport`. */
export function followKeyboard(options: Pick<KeyboardViewportOptions, "window" | "document"> = {}): () => void {
  return installKeyboardViewport({
    ...options,
    onChange: ({ keyboardOpen, heightPx }) => setKeyboardViewportSnapshot({ keyboardOpen, visualHeightPx: heightPx }),
  });
}

export interface MatchMediaWindowLike {
  matchMedia?(query: string): {
    readonly matches: boolean;
    addEventListener(type: "change", listener: () => void): void;
    removeEventListener(type: "change", listener: () => void): void;
  };
}

/** Keep the subscription and snapshot for a breakpoint on the same query. */
export function mediaStore(query: string, fallback = false) {
  const subscribe = (onChange: () => void, win: MatchMediaWindowLike = window): (() => void) => {
    const media = win.matchMedia?.(query);
    media?.addEventListener("change", onChange);
    return () => media?.removeEventListener("change", onChange);
  };
  const matches = (win: MatchMediaWindowLike = window): boolean => win.matchMedia?.(query).matches ?? fallback;
  return [subscribe, matches] as const;
}

export const [subscribeCoarsePointer, isCoarsePointer] = mediaStore("(pointer: coarse)");

/** Matches Tailwind's `max-sm:` phone-width breakpoint. */
export const COMPACT_VIEWPORT_QUERY = "(max-width: 39.99875rem)";
export const [subscribeCompactViewport, isCompactViewport] = mediaStore(COMPACT_VIEWPORT_QUERY);

/** Matches Tailwind's `md:` breakpoint where the left sidebar docks beside `<main>`. */
export const DESKTOP_SIDEBAR_QUERY = "(min-width: 48rem)";
export const [subscribeDesktopSidebarLayout, isDesktopSidebarLayout] = mediaStore(DESKTOP_SIDEBAR_QUERY, true);

// At 72rem, the default sidebar and 20rem comments column leave 34rem for the reader.
export const [subscribeDocSideCommentsLayout, isDocSideCommentsLayout] = mediaStore("(min-width: 72rem)", true);
