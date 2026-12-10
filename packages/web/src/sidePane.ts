/**
 * Sizing, layout classes, keyboard/pointer resize math, and `localStorage`
 * persistence for the right-hand `SidePane` shared by channel threads, Task
 * workrooms, channel details, and message wake-trace timelines.
 */

export const SIDE_PANE_WIDTH_STORAGE_KEY = "pier.sidePaneWidth";

/** Minimum width of `SidePane` on wide screens (`>= lg`, 1024px), in CSS pixels. */
export const MIN_SIDE_PANE_WIDTH = 320;

/** Minimum width preserved for the primary pane beside a docked (`!maximized`) `SidePane`, in CSS pixels. */
export const MIN_PRIMARY_PANE_WIDTH = 320;

/** Upper cap of the default 42% docked pane width (`34rem`), in CSS pixels. */
export const DEFAULT_MAX_SIDE_PANE_WIDTH = 544;

/** Default width of `SidePane` as a fraction of the main workspace container. */
export const DEFAULT_SIDE_PANE_RATIO = 0.42;

/** Maximized overlay width of `SidePane` as a fraction of the main workspace container. */
export const MAX_SIDE_PANE_RATIO = 0.9;

/** Width adjustment per `ArrowLeft` or `ArrowRight` key press on the resize handle, in CSS pixels. */
export const SIDE_PANE_KEY_STEP = 32;

const MAX_STORED_SIDE_PANE_WIDTH = 10_000;

export type SidePaneStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Classes for the primary workspace pane alongside (or, when maximized, underneath)
 * a `SidePane`. On wide screens (`>= lg`) the primary pane stays visible and flexes
 * to the remaining width beside a docked `SidePane`; on narrow screens (`< lg`), an
 * open `SidePane` covers the primary pane in full.
 */
export const sidePaneMainClass = (open: boolean): string => (!open ? "flex flex-1" : "hidden lg:flex lg:flex-1");

/**
 * Classes for the `<section>` root of `SidePane`:
 * - `< lg`: full-width view replacing the primary pane;
 * - `>= lg` and `!maximized`: side-by-side flex sibling (`lg:relative lg:flex-none`) so
 *   the primary pane keeps its own scrollbar, header actions, wakes bar, and composer;
 * - `>= lg` and `maximized`: 90%-wide right-aligned floating overlay (`lg:absolute`).
 */
export function sidePaneSectionClass({
  hidden = false,
  maximized,
  hasCustomWidth,
}: {
  readonly hidden?: boolean | undefined;
  readonly maximized: boolean;
  readonly hasCustomWidth: boolean;
}): string {
  const visibility = hidden ? "hidden" : "flex";
  const base =
    "min-h-0 min-w-0 w-full flex-1 flex-col bg-ink-50 outline-none focus-visible:outline-none max-lg:max-w-full max-lg:overflow-x-hidden lg:flex-none lg:border-l lg:border-ink-200 dark:bg-ink-900 lg:dark:border-ink-800";
  if (maximized) {
    return `${visibility} ${base} lg:absolute lg:inset-y-0 lg:right-0 lg:z-30 lg:w-[90%] lg:min-w-80 lg:max-w-[90%] lg:shadow-[-12px_0_28px_-10px_oklch(21.6%_0.017_255/0.14),-1px_0_0_0_oklch(21.6%_0.017_255/0.04)] lg:dark:shadow-[-16px_0_32px_-10px_rgb(0_0_0/0.55)]`;
  }
  const dockedWidth = hasCustomWidth
    ? "lg:w-[var(--side-pane-width)] lg:min-w-80 lg:max-w-[min(90%,calc(100%-20rem))]"
    : "lg:w-[42%] lg:min-w-80 lg:max-w-[min(34rem,calc(100%-20rem))]";
  return `${visibility} ${base} lg:relative ${dockedWidth}`;
}

/** Maximized overlay pixel width of `SidePane` (90% of `containerWidth`, at least 320px). */
export function maxSidePaneWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return DEFAULT_MAX_SIDE_PANE_WIDTH;
  return Math.max(MIN_SIDE_PANE_WIDTH, Math.round(containerWidth * MAX_SIDE_PANE_RATIO));
}

/**
 * Maximum docked (`!maximized`) pixel width of `SidePane` inside `containerWidth`,
 * reserving at least `MIN_PRIMARY_PANE_WIDTH` (320px) for the primary pane beside it.
 */
export function maxDockedSidePaneWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return DEFAULT_MAX_SIDE_PANE_WIDTH;
  return Math.max(
    MIN_SIDE_PANE_WIDTH,
    Math.min(maxSidePaneWidth(containerWidth), Math.round(containerWidth) - MIN_PRIMARY_PANE_WIDTH),
  );
}

/** Clamps a candidate docked pixel width into `[MIN_SIDE_PANE_WIDTH, maxDockedSidePaneWidth(containerWidth)]`. */
export function clampSidePaneWidth(width: number, containerWidth: number): number {
  const rounded = Math.round(width);
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return Math.max(MIN_SIDE_PANE_WIDTH, Math.min(MAX_STORED_SIDE_PANE_WIDTH, rounded));
  }
  return Math.min(maxDockedSidePaneWidth(containerWidth), Math.max(MIN_SIDE_PANE_WIDTH, rounded));
}

/** Default pixel width of `SidePane` (~42% of the main container, between 320px and 544px). */
export function defaultSidePaneWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return DEFAULT_MAX_SIDE_PANE_WIDTH;
  const target = Math.min(DEFAULT_MAX_SIDE_PANE_WIDTH, Math.round(containerWidth * DEFAULT_SIDE_PANE_RATIO));
  return clampSidePaneWidth(target, containerWidth);
}

/** Effective rendered pixel width of `SidePane` on wide screens (`>= lg`). */
export function resolveSidePaneWidth({
  customWidth,
  maximized,
  containerWidth,
}: {
  readonly customWidth: number | undefined;
  readonly maximized: boolean;
  readonly containerWidth: number;
}): number {
  if (maximized) return maxSidePaneWidth(containerWidth);
  if (customWidth !== undefined) return clampSidePaneWidth(customWidth, containerWidth);
  return defaultSidePaneWidth(containerWidth);
}

/**
 * Width resulting from dragging the left-edge resize handle from `startX` to `currentX`.
 * Because the pane is anchored on the right, dragging left (`currentX < startX`) widens it.
 */
export function draggedSidePaneWidth(
  startWidth: number,
  startX: number,
  currentX: number,
  containerWidth: number,
): number {
  return clampSidePaneWidth(startWidth + (startX - currentX), containerWidth);
}

/**
 * Width resulting from pressing `ArrowLeft` (widen by 32px) or `ArrowRight` (narrow by 32px)
 * while the left-edge resize handle is focused, or `undefined` for unrelated keys.
 */
export function steppedSidePaneWidth(
  currentWidth: number,
  key: string,
  containerWidth: number,
): number | undefined {
  if (key === "ArrowLeft") return clampSidePaneWidth(currentWidth + SIDE_PANE_KEY_STEP, containerWidth);
  if (key === "ArrowRight") return clampSidePaneWidth(currentWidth - SIDE_PANE_KEY_STEP, containerWidth);
  return undefined;
}

function defaultStorage(): SidePaneStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function parseStoredWidth(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(MAX_STORED_SIDE_PANE_WIDTH, Math.max(MIN_SIDE_PANE_WIDTH, Math.round(parsed)));
}

/** Reads the saved `SidePane` pixel width from `localStorage`, returning `undefined` when unset or unavailable. */
export function loadSidePaneWidth(storage: SidePaneStorage | undefined = defaultStorage()): number | undefined {
  if (storage === undefined) return undefined;
  try {
    return parseStoredWidth(storage.getItem(SIDE_PANE_WIDTH_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

/** Writes the user's chosen `SidePane` pixel width to `localStorage`, ignoring storage errors. */
export function saveSidePaneWidth(
  width: number,
  storage: SidePaneStorage | undefined = defaultStorage(),
): void {
  if (!Number.isFinite(width) || storage === undefined) return;
  const normalized = Math.min(MAX_STORED_SIDE_PANE_WIDTH, Math.max(MIN_SIDE_PANE_WIDTH, Math.round(width)));
  try {
    storage.setItem(SIDE_PANE_WIDTH_STORAGE_KEY, String(normalized));
  } catch {
    // Private browsing or quota exhaustion still keeps the in-memory width for the current session.
  }
}

/** Removes any custom `SidePane` width from `localStorage` so the pane returns to its default width. */
export function clearSidePaneWidth(storage: SidePaneStorage | undefined = defaultStorage()): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(SIDE_PANE_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage access failures.
  }
}

export interface SidePaneWidthStore {
  get(): number | undefined;
  set(width: number): void;
  reset(): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Shared store keeping the custom `SidePane` width synchronized across threads,
 * Tasks, and debug timelines while persisting changes to `localStorage`.
 */
export function createSidePaneWidthStore(
  storage: SidePaneStorage | undefined = defaultStorage(),
): SidePaneWidthStore {
  let width = loadSidePaneWidth(storage);
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  return {
    get: () => width,
    set(next) {
      if (!Number.isFinite(next)) return;
      const normalized = Math.min(MAX_STORED_SIDE_PANE_WIDTH, Math.max(MIN_SIDE_PANE_WIDTH, Math.round(next)));
      saveSidePaneWidth(normalized, storage);
      if (normalized === width) return;
      width = normalized;
      notify();
    },
    reset() {
      clearSidePaneWidth(storage);
      if (width === undefined) return;
      width = undefined;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const sidePaneWidthStore = createSidePaneWidthStore();
