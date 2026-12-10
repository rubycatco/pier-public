/**
 * Mobile viewport, virtual keyboard (`visualViewport`), display-mode, and
 * pointer-capability synchronization.
 *
 * iOS Safari and Home Screen standalone PWAs keep the layout viewport at full
 * height when the software keyboard opens, shrinking `window.visualViewport.height`
 * and panning `window.visualViewport.offsetTop` downward so a focused bottom field
 * stays above the keyboard. Syncing `--app-height` and `--app-offset-top` alongside
 * `data-keyboard-open` ONLY while a text-editable control has focus and the visual
 * viewport is occluded keeps `#root` and top-level portals aligned with the visible
 * area above the keyboard, while clearing those overrides at rest (falling back to
 * `100dvh`) prevents stale short `visualViewport.height` readings after background
 * resume from pinning the app to half-height or hiding the mobile bottom nav bar.
 */

export const KEYBOARD_HEIGHT_THRESHOLD_PX = 100;
export const PINCH_ZOOM_SCALE_THRESHOLD = 1.01;

export const DESKTOP_COMPOSER_MAX_HEIGHT_PX = 200;
export const KEYBOARD_COMPOSER_MAX_HEIGHT_PX = 108;
export const KEYBOARD_COMPOSER_MIN_HEIGHT_PX = 88;

const MENTION_LIST_KEYBOARD_MAX_HEIGHT_PX = 180;
const MENTION_LIST_MIN_HEIGHT_PX = 112;
const MENTION_LIST_MIN_CONTEXT_PX = 80;
const MENTION_LIST_GAP_PX = 6;
const MENTION_LIST_TOP_CLEARANCE_PX = 8;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export interface FocusableElementLike {
  readonly tagName?: string | undefined;
  readonly type?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly isContentEditable?: boolean | undefined;
  readonly shadowRoot?: { readonly activeElement?: FocusableElementLike | null | undefined } | null | undefined;
}

/**
 * True when `element` is a text-editable control that can summon a mobile software keyboard.
 * Keeps `readOnly` textareas eligible so submitting a message (`readOnly={sending}`) does not
 * collapse the keyboard layout while the iOS software keyboard remains up.
 */
export function isEditableElement(element: FocusableElementLike | null | undefined): boolean {
  let current = element;
  while (current?.shadowRoot?.activeElement != null) {
    const next = current.shadowRoot.activeElement;
    if (next === current) break;
    current = next;
  }
  if (current == null || current.disabled === true) return false;
  const tag = current.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (current.type ?? "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return current.isContentEditable === true;
}

export interface ViewportMetrics {
  readonly layoutHeight: number;
  readonly visualHeight: number;
  readonly visualOffsetTop: number;
  readonly scale?: number | undefined;
  readonly editableFocused: boolean;
}

export interface ViewportLayout {
  readonly appHeightPx: number | undefined;
  readonly offsetTopPx: number | undefined;
  readonly keyboardOpen: boolean;
}

export function computeViewportLayout(metrics: ViewportMetrics): ViewportLayout {
  if ((metrics.scale ?? 1) > PINCH_ZOOM_SCALE_THRESHOLD) {
    return { appHeightPx: undefined, offsetTopPx: undefined, keyboardOpen: false };
  }
  const occludedHeight = metrics.layoutHeight - metrics.visualHeight;
  const keyboardOpen = metrics.editableFocused && occludedHeight > KEYBOARD_HEIGHT_THRESHOLD_PX;
  if (!keyboardOpen) {
    return { appHeightPx: undefined, offsetTopPx: undefined, keyboardOpen: false };
  }
  const appHeightPx = Math.max(0, Math.round(metrics.visualHeight));
  const offsetTopPx = Math.max(0, Math.round(metrics.visualOffsetTop));
  return {
    appHeightPx: appHeightPx > 0 ? appHeightPx : undefined,
    offsetTopPx,
    keyboardOpen: true,
  };
}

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

export interface VisualViewportLike {
  readonly height: number;
  readonly offsetTop: number;
  readonly scale: number;
  addEventListener(type: "resize" | "scroll", listener: () => void): void;
  removeEventListener(type: "resize" | "scroll", listener: () => void): void;
}

export interface ViewportWindowLike {
  readonly innerHeight: number;
  readonly scrollY: number;
  readonly visualViewport?: VisualViewportLike | null | undefined;
  scrollTo(x: number, y: number): void;
  addEventListener(type: "resize" | "orientationchange" | "scroll" | "pageshow", listener: () => void): void;
  removeEventListener(type: "resize" | "orientationchange" | "scroll" | "pageshow", listener: () => void): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
}

export interface ViewportDocumentLike {
  readonly activeElement?: FocusableElementLike | null | undefined;
  readonly visibilityState?: string | undefined;
  addEventListener?(type: "visibilitychange" | "focusin" | "focusout", listener: () => void): void;
  removeEventListener?(type: "visibilitychange" | "focusin" | "focusout", listener: () => void): void;
  readonly documentElement: {
    readonly scrollHeight: number;
    readonly dataset: Record<string, string | undefined>;
    readonly style: {
      setProperty(name: string, value: string): void;
      removeProperty(name: string): void;
    };
  };
}

/** Number of trailing animation frames re-sampled after a viewport resize (WebKit bug 237851). */
const DEFERRED_RESIZE_SYNC_FRAMES = 2;

/**
 * Synchronizes `--app-height`, `--app-offset-top`, and `data-keyboard-open` on
 * `<html>` whenever the software keyboard is open (editable focus + occluded visual
 * viewport + unzoomed scale). Clears `--app-height` and `--app-offset-top` whenever
 * the keyboard is closed, focus leaves editable controls, the page is pinch-zoomed,
 * or the app returns from background so CSS falls back cleanly to `100dvh`.
 */
export function installVisualViewportSync(
  win: ViewportWindowLike = window,
  doc: ViewportDocumentLike = document,
): () => void {
  const vv = win.visualViewport;
  if (vv === null || vv === undefined) return () => undefined;

  const root = doc.documentElement;
  let applied: ViewportLayout | undefined;

  const applyLayout = (layout: ViewportLayout): void => {
    if (
      applied !== undefined &&
      applied.keyboardOpen === layout.keyboardOpen &&
      applied.appHeightPx === layout.appHeightPx &&
      applied.offsetTopPx === layout.offsetTopPx
    ) {
      return;
    }
    if (!layout.keyboardOpen) {
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-offset-top");
      root.dataset.keyboardOpen = "false";
      setKeyboardViewportSnapshot(CLOSED_KEYBOARD_SNAPSHOT);
    } else {
      if (layout.appHeightPx !== undefined) {
        root.style.setProperty("--app-height", `${layout.appHeightPx}px`);
      } else {
        root.style.removeProperty("--app-height");
      }
      if (layout.offsetTopPx !== undefined) {
        root.style.setProperty("--app-offset-top", `${layout.offsetTopPx}px`);
      } else {
        root.style.removeProperty("--app-offset-top");
      }
      root.dataset.keyboardOpen = "true";
      setKeyboardViewportSnapshot({ keyboardOpen: true, visualHeightPx: layout.appHeightPx });
    }
    applied = layout;
  };

  const sync = (): void => {
    const pinchZoomed = vv.scale > PINCH_ZOOM_SCALE_THRESHOLD;
    const occluded = !pinchZoomed && win.innerHeight - vv.height > KEYBOARD_HEIGHT_THRESHOLD_PX;
    // Check viewport shrinkage before inspecting `activeElement` / `isContentEditable`
    // so resting scrolls and desktop focus moves never force a pending style recalc.
    const editableFocused = occluded && isEditableElement(doc.activeElement);
    const layout = computeViewportLayout({
      layoutHeight: win.innerHeight,
      visualHeight: vv.height,
      visualOffsetTop: vv.offsetTop,
      scale: vv.scale,
      editableFocused,
    });
    applyLayout(layout);
    if (!pinchZoomed && win.scrollY > 0 && root.scrollHeight <= win.innerHeight + 2) {
      win.scrollTo(0, 0);
    }
  };

  let pendingFrame: number | undefined;
  const cancelDeferredSync = (): void => {
    if (pendingFrame !== undefined) {
      win.cancelAnimationFrame?.(pendingFrame);
      pendingFrame = undefined;
    }
  };

  // WebKit (notably iOS Home Screen standalone PWAs; WebKit bug 237851) can fire
  // `visualViewport` `resize` while `offsetTop` still reads 0 and commit the panned
  // `offsetTop` on a subsequent compositing frame without dispatching `scroll`.
  const scheduleDeferredSync = (framesRemaining: number): void => {
    cancelDeferredSync();
    if (framesRemaining <= 0 || win.requestAnimationFrame === undefined) return;
    pendingFrame = win.requestAnimationFrame(() => {
      pendingFrame = undefined;
      sync();
      if (framesRemaining > 1) {
        scheduleDeferredSync(framesRemaining - 1);
      }
    });
  };

  const onResize = (): void => {
    sync();
    scheduleDeferredSync(DEFERRED_RESIZE_SYNC_FRAMES);
  };

  const onVisibilityChange = (): void => {
    if (doc.visibilityState !== "hidden") onResize();
  };

  // Focus transitions happen inside React commits and before `focusout` clears
  // `document.activeElement`; deferring to the next animation frame avoids forcing
  // mid-commit style recalc and prevents bottom-nav flicker when switching inputs.
  const onFocusChange = (): void => {
    if (win.requestAnimationFrame !== undefined) {
      scheduleDeferredSync(DEFERRED_RESIZE_SYNC_FRAMES);
    } else {
      sync();
    }
  };

  sync();
  vv.addEventListener("resize", onResize);
  vv.addEventListener("scroll", sync);
  win.addEventListener("resize", onResize);
  win.addEventListener("orientationchange", onResize);
  win.addEventListener("pageshow", onResize);
  win.addEventListener("scroll", sync);
  doc.addEventListener?.("visibilitychange", onVisibilityChange);
  doc.addEventListener?.("focusin", onFocusChange);
  doc.addEventListener?.("focusout", onFocusChange);

  return () => {
    cancelDeferredSync();
    vv.removeEventListener("resize", onResize);
    vv.removeEventListener("scroll", sync);
    win.removeEventListener("resize", onResize);
    win.removeEventListener("orientationchange", onResize);
    win.removeEventListener("pageshow", onResize);
    win.removeEventListener("scroll", sync);
    doc.removeEventListener?.("visibilitychange", onVisibilityChange);
    doc.removeEventListener?.("focusin", onFocusChange);
    doc.removeEventListener?.("focusout", onFocusChange);
    root.style.removeProperty("--app-height");
    root.style.removeProperty("--app-offset-top");
    delete root.dataset.keyboardOpen;
    setKeyboardViewportSnapshot(CLOSED_KEYBOARD_SNAPSHOT);
  };
}

export interface MatchMediaWindowLike {
  matchMedia?(query: string): {
    readonly matches: boolean;
    addEventListener(type: "change", listener: () => void): void;
    removeEventListener(type: "change", listener: () => void): void;
  };
}

const COARSE_POINTER_QUERY = "(pointer: coarse)";
/** Matches Tailwind's `max-sm:` (`< 40rem`) phone-width breakpoint. */
export const COMPACT_VIEWPORT_QUERY = "(max-width: 39.99875rem)";
/** Matches Tailwind's `md:` (`48rem`) breakpoint where the left sidebar docks beside `<main>` and `DocPage` places Comments beside the Doc. */
export const DESKTOP_SIDEBAR_QUERY = "(min-width: 48rem)";

/** True when the primary pointing device is touch (`pointer: coarse`). */
export function isCoarsePointer(win: MatchMediaWindowLike = window): boolean {
  return win.matchMedia?.(COARSE_POINTER_QUERY).matches === true;
}

export function subscribeCoarsePointer(onChange: () => void, win: MatchMediaWindowLike = window): () => void {
  const media = win.matchMedia?.(COARSE_POINTER_QUERY);
  if (media === undefined) return () => undefined;
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True when the viewport is phone-width (`< 40rem`, matching Tailwind's `max-sm:`). */
export function isCompactViewport(win: MatchMediaWindowLike = window): boolean {
  return win.matchMedia?.(COMPACT_VIEWPORT_QUERY).matches === true;
}

export function subscribeCompactViewport(onChange: () => void, win: MatchMediaWindowLike = window): () => void {
  const media = win.matchMedia?.(COMPACT_VIEWPORT_QUERY);
  if (media === undefined) return () => undefined;
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True when the viewport is wide enough (`>= 48rem`, 768px) for the desktop left sidebar layout. */
export function isDesktopSidebarLayout(win: MatchMediaWindowLike = window): boolean {
  const media = win.matchMedia?.(DESKTOP_SIDEBAR_QUERY);
  return media === undefined ? true : media.matches;
}

export function subscribeDesktopSidebarLayout(onChange: () => void, win: MatchMediaWindowLike = window): () => void {
  const media = win.matchMedia?.(DESKTOP_SIDEBAR_QUERY);
  if (media === undefined) return () => undefined;
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True when the viewport is wide enough (`>= 48rem`) for `DocPage` to render Comments as a right-hand column. */
export function isDocSideCommentsLayout(win: MatchMediaWindowLike = window): boolean {
  return isDesktopSidebarLayout(win);
}

export function subscribeDocSideCommentsLayout(onChange: () => void, win: MatchMediaWindowLike = window): () => void {
  return subscribeDesktopSidebarLayout(onChange, win);
}
