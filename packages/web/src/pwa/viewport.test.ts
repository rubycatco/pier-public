import { describe, expect, it } from "vitest";

import {
  COMPACT_VIEWPORT_QUERY,
  computeComposerMaxHeightPx,
  computeMentionListMaxHeightPx,
  computeViewportLayout,
  DESKTOP_COMPOSER_MAX_HEIGHT_PX,
  DESKTOP_SIDEBAR_QUERY,
  getKeyboardViewportSnapshot,
  installVisualViewportSync,
  isCoarsePointer,
  isCompactViewport,
  isDesktopSidebarLayout,
  isEditableElement,
  KEYBOARD_COMPOSER_MAX_HEIGHT_PX,
  KEYBOARD_COMPOSER_MIN_HEIGHT_PX,
  subscribeCompactViewport,
  subscribeKeyboardViewport,
  type FocusableElementLike,
  type MatchMediaWindowLike,
  type VisualViewportLike,
} from "./viewport.ts";

const mockWin = (coarse: boolean) => ({
  matchMedia: (query: string) => ({
    matches: query === "(pointer: coarse)" ? coarse : false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

const bodyEl: FocusableElementLike = { tagName: "BODY" };
const buttonEl: FocusableElementLike = { tagName: "BUTTON" };
const textareaEl: FocusableElementLike = { tagName: "TEXTAREA" };
const textInputEl: FocusableElementLike = { tagName: "INPUT", type: "text" };
const checkboxEl: FocusableElementLike = { tagName: "INPUT", type: "checkbox" };
const contentEditableEl: FocusableElementLike = { tagName: "DIV", isContentEditable: true };

describe("mobile viewport, soft keyboard, and pointer detection", () => {
  it("distinguishes text-editable controls from non-editable elements", () => {
    expect(isEditableElement(textareaEl)).toBe(true);
    expect(isEditableElement(textInputEl)).toBe(true);
    expect(isEditableElement({ tagName: "INPUT", type: "search" })).toBe(true);
    expect(isEditableElement({ tagName: "INPUT" })).toBe(true);
    expect(isEditableElement(contentEditableEl)).toBe(true);
    expect(isEditableElement({ tagName: "DIV", shadowRoot: { activeElement: textareaEl } })).toBe(true);

    expect(isEditableElement(null)).toBe(false);
    expect(isEditableElement(undefined)).toBe(false);
    expect(isEditableElement(bodyEl)).toBe(false);
    expect(isEditableElement(buttonEl)).toBe(false);
    expect(isEditableElement(checkboxEl)).toBe(false);
    expect(isEditableElement({ tagName: "INPUT", type: "file" })).toBe(false);
    expect(isEditableElement({ tagName: "INPUT", type: "range" })).toBe(false);
    expect(isEditableElement({ tagName: "TEXTAREA", disabled: true })).toBe(false);
    expect(isEditableElement({ tagName: "SELECT" })).toBe(false);
  });

  it("overrides viewport height only when an editable control is focused, occluded, and not pinch-zoomed", () => {
    // Resting full-height viewport leaves CSS overrides unset (`100dvh`).
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 844, visualOffsetTop: 0, editableFocused: false }),
    ).toEqual({
      appHeightPx: undefined,
      offsetTopPx: undefined,
      keyboardOpen: false,
    });

    // Hardware keyboard focused on a textarea (no >100px occlusion) keeps `100dvh` and bottom nav intact.
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 844, visualOffsetTop: 0, editableFocused: true }),
    ).toEqual({
      appHeightPx: undefined,
      offsetTopPx: undefined,
      keyboardOpen: false,
    });
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 790, visualOffsetTop: 0, editableFocused: true }),
    ).toEqual({
      appHeightPx: undefined,
      offsetTopPx: undefined,
      keyboardOpen: false,
    });

    // Stale short visualViewport height after background resume with NO editable focus never pins #root or hides bottom nav.
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 508, visualOffsetTop: 336, editableFocused: false }),
    ).toEqual({
      appHeightPx: undefined,
      offsetTopPx: undefined,
      keyboardOpen: false,
    });

    // Software keyboard (~336px) with editable focus: syncs height and panned offsetTop.
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 508, visualOffsetTop: 0, editableFocused: true }),
    ).toEqual({
      appHeightPx: 508,
      offsetTopPx: 0,
      keyboardOpen: true,
    });
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 508, visualOffsetTop: 336, editableFocused: true }),
    ).toEqual({
      appHeightPx: 508,
      offsetTopPx: 336,
      keyboardOpen: true,
    });

    // Negative rubber-band offsetTop clamps to 0 while keyboard is open.
    expect(
      computeViewportLayout({ layoutHeight: 844, visualHeight: 508, visualOffsetTop: -14, editableFocused: true }),
    ).toEqual({
      appHeightPx: 508,
      offsetTopPx: 0,
      keyboardOpen: true,
    });

    // Pinch-zoom clears overrides even when focused on an editable field.
    expect(
      computeViewportLayout({
        layoutHeight: 844,
        visualHeight: 508,
        visualOffsetTop: 120,
        scale: 1.5,
        editableFocused: true,
      }),
    ).toEqual({
      appHeightPx: undefined,
      offsetTopPx: undefined,
      keyboardOpen: false,
    });
  });

  it("caps composer and @ mention menu heights only while the software keyboard is open, never overlapping the header", () => {
    expect(computeComposerMaxHeightPx(false, 844)).toBe(DESKTOP_COMPOSER_MAX_HEIGHT_PX);
    expect(computeComposerMaxHeightPx(true, 490)).toBe(KEYBOARD_COMPOSER_MAX_HEIGHT_PX);
    expect(computeComposerMaxHeightPx(true, 340)).toBe(KEYBOARD_COMPOSER_MIN_HEIGHT_PX);

    expect(computeMentionListMaxHeightPx({ keyboardOpen: false, anchorTopPx: 440, topBoundaryPx: 99 })).toBeUndefined();

    // 390x844 phone with 4-line composer above keyboard: preserves reading context above menu and clears header.
    const phone4Line = computeMentionListMaxHeightPx({ keyboardOpen: true, anchorTopPx: 380, topBoundaryPx: 99 });
    expect(phone4Line).toBe(180);
    expect(380 - 6 - phone4Line!).toBeGreaterThan(99 + 80);

    // 375x812 phone with capped multiline composer: stays below header with reading room.
    const phone5Line = computeMentionListMaxHeightPx({ keyboardOpen: true, anchorTopPx: 348, topBoundaryPx: 90 });
    expect(phone5Line).toBe(172);
    expect(348 - 6 - phone5Line!).toBeGreaterThanOrEqual(90 + 80);

    // Tight pane (e.g. TaskPanel or landscape): never collides with topBoundaryPx.
    const tight = computeMentionListMaxHeightPx({ keyboardOpen: true, anchorTopPx: 180, topBoundaryPx: 80 });
    expect(tight).toBe(86);
    expect(180 - 6 - tight!).toBeGreaterThanOrEqual(80 + 8);
  });

  it("syncs --app-height, --app-offset-top, and data-keyboard-open only for active software keyboard, and recovers 100dvh on blur, foreground resume, and pinch-zoom", () => {
    const vvListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const vv = {
      height: 812,
      offsetTop: 0,
      scale: 1,
      addEventListener(type: "resize" | "scroll", fn: () => void) {
        const set = vvListeners.get(type) ?? new Set();
        set.add(fn);
        vvListeners.set(type, set);
      },
      removeEventListener(type: "resize" | "scroll", fn: () => void) {
        vvListeners.get(type)?.delete(fn);
      },
    } satisfies VisualViewportLike;

    let scrollResets = 0;
    const props = new Map<string, string>();
    const dataset: Record<string, string | undefined> = {};
    const mockWindow = {
      innerHeight: 812,
      scrollY: 0,
      visualViewport: vv,
      scrollTo: (_x: number, y: number) => {
        mockWindow.scrollY = y;
        scrollResets += 1;
      },
      addEventListener(type: "resize" | "orientationchange" | "scroll" | "pageshow", fn: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type: "resize" | "orientationchange" | "scroll" | "pageshow", fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
    };
    const mockDoc = {
      activeElement: bodyEl as FocusableElementLike | null,
      visibilityState: "visible",
      addEventListener(type: "visibilitychange" | "focusin" | "focusout", fn: () => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: "visibilitychange" | "focusin" | "focusout", fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
      documentElement: {
        scrollHeight: 812,
        dataset,
        style: {
          setProperty: (k: string, v: string) => {
            props.set(k, v);
          },
          removeProperty: (k: string) => {
            props.delete(k);
          },
        },
      },
    };

    const snapshots: { keyboardOpen: boolean; visualHeightPx: number | undefined }[] = [];
    const unsubscribeKb = subscribeKeyboardViewport(() => snapshots.push(getKeyboardViewportSnapshot()));

    const cleanup = installVisualViewportSync(mockWindow, mockDoc);

    // At rest, --app-height and --app-offset-top remain unset so CSS falls back to 100dvh.
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");
    expect(getKeyboardViewportSnapshot()).toEqual({ keyboardOpen: false, visualHeightPx: undefined });

    // Stale short visualViewport height with no editable focus does NOT override height or hide bottom nav.
    vv.height = 500;
    vv.offsetTop = 312;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    // Focusing textarea with a hardware keyboard (full height) still keeps 100dvh and bottom nav visible.
    vv.height = 812;
    vv.offsetTop = 0;
    mockDoc.activeElement = textareaEl;
    for (const fn of docListeners.get("focusin") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    // Software keyboard opens on focused textarea: WebKit shrinks height on resize and pans offsetTop on scroll.
    vv.height = 500;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(props.get("--app-height")).toBe("500px");
    expect(props.get("--app-offset-top")).toBe("0px");
    expect(dataset.keyboardOpen).toBe("true");
    expect(getKeyboardViewportSnapshot()).toEqual({ keyboardOpen: true, visualHeightPx: 500 });

    vv.offsetTop = 312;
    for (const fn of vvListeners.get("scroll") ?? []) fn();
    expect(props.get("--app-height")).toBe("500px");
    expect(props.get("--app-offset-top")).toBe("312px");
    expect(dataset.keyboardOpen).toBe("true");
    // Document scrollY remained 0, so scrollTo(0, 0) was not spammed during the visualViewport pan.
    expect(scrollResets).toBe(0);

    // Stray document scroll on window is snapped back to (0, 0).
    mockWindow.scrollY = 48;
    for (const fn of winListeners.get("scroll") ?? []) fn();
    expect(scrollResets).toBe(1);
    expect(mockWindow.scrollY).toBe(0);

    // Focus leaves textarea (even while iOS still reports stale vv.height = 500): immediately clears overrides and restores 100dvh.
    mockDoc.activeElement = bodyEl;
    for (const fn of docListeners.get("focusout") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    // Returning from background (`pageshow` / `visibilitychange`) clears stale keyboard overrides if focus was lost while backgrounded.
    mockDoc.activeElement = textareaEl;
    for (const fn of docListeners.get("focusin") ?? []) fn();
    expect(dataset.keyboardOpen).toBe("true");
    mockDoc.activeElement = bodyEl;
    mockDoc.visibilityState = "visible";
    for (const fn of winListeners.get("pageshow") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    // Keyboard opens again, then closes cleanly when visualViewport returns to full height while textarea stays focused.
    mockDoc.activeElement = textareaEl;
    for (const fn of docListeners.get("focusin") ?? []) fn();
    expect(dataset.keyboardOpen).toBe("true");
    vv.height = 812;
    vv.offsetTop = 0;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    // Accessibility pinch-zoom clears fixed --app-height and --app-offset-top overrides even while focused.
    vv.scale = 1.5;
    vv.height = 541;
    vv.offsetTop = 120;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");

    cleanup();
    unsubscribeKb();
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBeUndefined();
    expect(snapshots.length).toBeGreaterThan(0);
    expect(getKeyboardViewportSnapshot()).toEqual({ keyboardOpen: false, visualHeightPx: undefined });
  });

  it("re-reads deferred visualViewport.offsetTop updates after resize without a trailing scroll event, avoids input-switch flicker, and cancels on cleanup", () => {
    const vvListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const vv = {
      height: 844,
      offsetTop: 0,
      scale: 1,
      addEventListener(type: "resize" | "scroll", fn: () => void) {
        const set = vvListeners.get(type) ?? new Set();
        set.add(fn);
        vvListeners.set(type, set);
      },
      removeEventListener(type: "resize" | "scroll", fn: () => void) {
        vvListeners.get(type)?.delete(fn);
      },
    } satisfies VisualViewportLike;

    let nextRafId = 1;
    const rafQueue = new Map<number, () => void>();
    const flushNextAnimationFrame = (): boolean => {
      const first = rafQueue.entries().next();
      if (first.done) return false;
      const [id, callback] = first.value;
      rafQueue.delete(id);
      callback();
      return true;
    };

    const props = new Map<string, string>();
    const dataset: Record<string, string | undefined> = {};
    const mockDoc = {
      activeElement: textareaEl as FocusableElementLike | null,
      visibilityState: "visible",
      addEventListener(type: "visibilitychange" | "focusin" | "focusout", fn: () => void) {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: "visibilitychange" | "focusin" | "focusout", fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
      documentElement: {
        scrollHeight: 844,
        dataset,
        style: {
          setProperty: (k: string, v: string) => {
            props.set(k, v);
          },
          removeProperty: (k: string) => {
            props.delete(k);
          },
        },
      },
    };
    const cleanup = installVisualViewportSync(
      {
        innerHeight: 844,
        scrollY: 0,
        visualViewport: vv,
        scrollTo: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        requestAnimationFrame: (callback) => {
          const id = nextRafId;
          nextRafId += 1;
          rafQueue.set(id, callback);
          return id;
        },
        cancelAnimationFrame: (id) => {
          rafQueue.delete(id);
        },
      },
      mockDoc,
    );

    // Home Screen PWA (WebKit 237851): `resize` fires when height shrinks to 508 while offsetTop is still 0.
    vv.height = 508;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(props.get("--app-height")).toBe("508px");
    expect(props.get("--app-offset-top")).toBe("0px");
    expect(dataset.keyboardOpen).toBe("true");

    // Frame 1 runs while offsetTop is still 0; WebKit then mutates offsetTop to 336 before frame 2 with no `scroll` event.
    expect(flushNextAnimationFrame()).toBe(true);
    expect(props.get("--app-offset-top")).toBe("0px");
    vv.offsetTop = 336;
    expect(flushNextAnimationFrame()).toBe(true);
    expect(props.get("--app-height")).toBe("508px");
    expect(props.get("--app-offset-top")).toBe("336px");
    expect(dataset.keyboardOpen).toBe("true");
    expect(rafQueue.size).toBe(0);

    // Moving focus from textarea to another text input fires focusout then focusin before rAF: no false close flicker.
    mockDoc.activeElement = bodyEl;
    for (const fn of docListeners.get("focusout") ?? []) fn();
    mockDoc.activeElement = textInputEl;
    for (const fn of docListeners.get("focusin") ?? []) fn();
    expect(dataset.keyboardOpen).toBe("true");
    expect(flushNextAnimationFrame()).toBe(true);
    expect(dataset.keyboardOpen).toBe("true");
    expect(flushNextAnimationFrame()).toBe(true);
    expect(dataset.keyboardOpen).toBe("true");

    // Blurring to body clears overrides on the next animation frame even when vv.height remains stale.
    mockDoc.activeElement = bodyEl;
    for (const fn of docListeners.get("focusout") ?? []) fn();
    expect(flushNextAnimationFrame()).toBe(true);
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBe("false");
    expect(flushNextAnimationFrame()).toBe(true);

    // Another resize schedules a fresh deferred pass, and cleanup() cancels it before any callback fires.
    mockDoc.activeElement = textareaEl;
    vv.height = 844;
    for (const fn of vvListeners.get("resize") ?? []) fn();
    expect(rafQueue.size).toBe(1);
    vv.offsetTop = 0;
    cleanup();
    expect(rafQueue.size).toBe(0);
    expect(props.has("--app-height")).toBe(false);
    expect(props.has("--app-offset-top")).toBe(false);
    expect(dataset.keyboardOpen).toBeUndefined();
  });

  it("reads a coarse pointer and desktop sidebar breakpoint", () => {
    expect(isCoarsePointer(mockWin(true))).toBe(true);
    expect(isCoarsePointer(mockWin(false))).toBe(false);
    expect(
      isDesktopSidebarLayout({
        matchMedia: (query) => ({
          matches: query === DESKTOP_SIDEBAR_QUERY,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
      }),
    ).toBe(true);
    expect(isDesktopSidebarLayout(mockWin(true))).toBe(false);
    expect(isDesktopSidebarLayout({})).toBe(true);
  });

  it("reads and subscribes to compact phone-width viewports", () => {
    const listeners = new Set<() => void>();
    let matchedQuery = "";
    let matches = true;
    const win: MatchMediaWindowLike = {
      matchMedia: (query) => {
        matchedQuery = query;
        return {
          get matches() {
            return matches;
          },
          addEventListener: (_type, fn) => {
            listeners.add(fn);
          },
          removeEventListener: (_type, fn) => {
            listeners.delete(fn);
          },
        };
      },
    };
    expect(isCompactViewport(win)).toBe(true);
    expect(matchedQuery).toBe(COMPACT_VIEWPORT_QUERY);
    let changes = 0;
    const stop = subscribeCompactViewport(() => {
      changes += 1;
    }, win);
    matches = false;
    for (const fn of listeners) fn();
    expect(changes).toBe(1);
    expect(isCompactViewport(win)).toBe(false);
    stop();
    expect(listeners.size).toBe(0);
  });
});
