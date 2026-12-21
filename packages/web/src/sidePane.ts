/**
 * Sizing, layout classes and the saved width of the right-hand `SidePane` shared by channel threads, Task
 * workrooms and channel details. Dragging and storage are shared with other panes (`paneResize.ts`).
 */

import { createWidthStore } from "./paneResize.ts";

export const SIDE_PANE_WIDTH_STORAGE_KEY = "pier.sidePaneWidth";

/** Minimum width of `SidePane` on wide screens (`>= lg`, 1024px), in CSS pixels. */
export const MIN_SIDE_PANE_WIDTH = 320;

/** Minimum width preserved for the primary pane beside a docked (`!maximized`) `SidePane`, in CSS pixels. */
export const MIN_PRIMARY_PANE_WIDTH = 320;

/** Upper cap of the default 42% docked pane width (`34rem`), in CSS pixels. */
export const DEFAULT_MAX_SIDE_PANE_WIDTH = 544;

/** Default width of `SidePane` as a fraction of the main workspace container. */
export const DEFAULT_SIDE_PANE_RATIO = 0.42;

const FLOATING_RATIO = 0.46;
const FLOATING_CAP = 600;

/** Maximized overlay width of `SidePane` as a fraction of the main workspace container. */
export const MAX_SIDE_PANE_RATIO = 0.9;

/** Width adjustment per `ArrowLeft` (wider) or `ArrowRight` (narrower) key press on the resize handle, in CSS pixels. */
export const SIDE_PANE_KEY_STEP = 32;

const MAX_STORED_SIDE_PANE_WIDTH = 10_000;

/**
 * Classes for the primary workspace pane alongside (or, when maximized, underneath)
 * a `SidePane`. On wide screens (`>= lg`) the primary pane stays visible and flexes
 * to the remaining width beside a docked `SidePane`; on narrow screens (`< lg`), an
 * open `SidePane` covers the primary pane in full.
 */
export const sidePaneMainClass = (open: boolean): string => (!open ? "flex flex-1" : "hidden lg:flex lg:flex-1");

const LAYOUT_KEY = "pier.sidePaneLayout";

/** No choice yet means the layout can follow the window as it resizes. */
export function loadSidePaneDocked(): boolean | undefined {
  try {
    const saved = localStorage.getItem(LAYOUT_KEY);
    return saved === "docked" ? true : saved === "floating" ? false : undefined;
  } catch {
    return undefined;
  }
}

export function saveSidePaneDocked(docked: boolean): void {
  try {
    localStorage.setItem(LAYOUT_KEY, docked ? "docked" : "floating");
  } catch {
    // The choice still lasts for this visit if storage is unavailable.
  }
}

/** Only a split takes space from the main column. */
export function sidePaneSectionClass({
  docked,
  maximized,
  hasCustomWidth,
}: {
  readonly docked: boolean;
  readonly maximized: boolean;
  readonly hasCustomWidth: boolean;
}): string {
  const base =
    "min-h-0 min-w-0 w-full flex-1 flex-col bg-ink-50 outline-none focus-visible:outline-none max-lg:max-w-full max-lg:overflow-x-hidden lg:flex-none lg:border-l lg:border-ink-200 dark:bg-ink-900 lg:dark:border-ink-800";
  const overlay =
    "lg:absolute lg:inset-y-0 lg:right-0 lg:z-30 lg:shadow-[-8px_0_36px_rgb(51_28_48/0.11),0_6px_12px_rgb(51_28_48/0.06)] lg:dark:border-ink-700 lg:dark:shadow-[-8px_0_40px_rgb(0_0_0/0.42),0_4px_12px_rgb(0_0_0/0.3)]";
  const width = maximized ? "lg:w-[90%] lg:min-w-80 lg:max-w-[90%]"
    : hasCustomWidth ? "lg:w-[var(--side-pane-width)] lg:min-w-80 lg:max-w-[min(90%,calc(100%-20rem))]"
    : docked ? "lg:w-[42%] lg:min-w-80 lg:max-w-[min(34rem,calc(100%-20rem))]"
    : "lg:w-[46%] lg:min-w-80 lg:max-w-[min(600px,calc(100%-20rem))]";
  return `flex ${base} ${docked && !maximized ? "lg:relative" : overlay} ${width}`;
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

/** Floating panels have more room for long replies. A split keeps the original compact default. */
export function defaultSidePaneWidth(containerWidth: number, docked: boolean): number {
  const cap = docked ? DEFAULT_MAX_SIDE_PANE_WIDTH : FLOATING_CAP;
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return cap;
  const target = Math.min(cap, Math.round(containerWidth * (docked ? DEFAULT_SIDE_PANE_RATIO : FLOATING_RATIO)));
  return clampSidePaneWidth(target, containerWidth);
}

/** Effective rendered pixel width of `SidePane` on wide screens (`>= lg`). */
export function resolveSidePaneWidth({
  customWidth,
  docked,
  maximized,
  containerWidth,
}: {
  readonly customWidth: number | undefined;
  readonly docked: boolean;
  readonly maximized: boolean;
  readonly containerWidth: number;
}): number {
  if (maximized) return maxSidePaneWidth(containerWidth);
  if (customWidth !== undefined) return clampSidePaneWidth(customWidth, containerWidth);
  return defaultSidePaneWidth(containerWidth, docked);
}

/** The chosen `SidePane` width, shared by threads, Tasks and details, saved in `localStorage`. */
export const sidePaneWidthStore = createWidthStore({
  key: SIDE_PANE_WIDTH_STORAGE_KEY,
  min: MIN_SIDE_PANE_WIDTH,
  max: MAX_STORED_SIDE_PANE_WIDTH,
});
