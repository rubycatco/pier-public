import { describe, expect, it } from "vitest";

import {
  COMPACT_VIEWPORT_QUERY,
  computeComposerMaxHeightPx,
  computeMentionListMaxHeightPx,
  DESKTOP_COMPOSER_MAX_HEIGHT_PX,
  DESKTOP_SIDEBAR_QUERY,
  followKeyboard,
  getKeyboardViewportSnapshot,
  isCoarsePointer,
  isCompactViewport,
  isDesktopSidebarLayout,
  KEYBOARD_COMPOSER_MAX_HEIGHT_PX,
  KEYBOARD_COMPOSER_MIN_HEIGHT_PX,
  subscribeCompactViewport,
  subscribeKeyboardViewport,
  type KeyboardViewportSnapshot,
  type MatchMediaWindowLike,
} from "./viewport.ts";

const mockWin = (coarse: boolean) => ({
  matchMedia: (query: string) => ({
    matches: query === "(pointer: coarse)" ? coarse : false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }),
});

describe("mobile viewport, soft keyboard, and pointer detection", () => {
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

  it("tells its listeners when the keyboard comes, changes height and goes, but not when iOS pans the page under it", () => {
    const onVisualViewport = new Map<string, () => void>();
    const listen = { addEventListener: () => undefined, removeEventListener: () => undefined };
    const visualViewport = {
      height: 714,
      offsetTop: 0,
      scale: 1,
      addEventListener: (type: string, listener: () => void) => void onVisualViewport.set(type, listener),
      removeEventListener: (type: string) => void onVisualViewport.delete(type),
    };
    // What iOS 26.2 reports in Safari: `innerHeight` shrinks with the keyboard, only `clientHeight` keeps the full height.
    const win = {
      get innerHeight() {
        return visualViewport.height;
      },
      scrollY: 0,
      visualViewport,
      scrollTo: () => undefined,
      ...listen,
    };
    const documentElement = {
      clientHeight: 714,
      scrollHeight: 714,
      setAttribute: () => undefined,
      removeAttribute: () => undefined,
      style: { setProperty: () => undefined, removeProperty: () => undefined },
    };
    const seen: KeyboardViewportSnapshot[] = [];
    const stopListening = subscribeKeyboardViewport(() => seen.push(getKeyboardViewportSnapshot()));
    const stop = followKeyboard({ window: win, document: { activeElement: { tagName: "TEXTAREA" }, documentElement, ...listen } });
    expect(getKeyboardViewportSnapshot()).toEqual({ keyboardOpen: false, visualHeightPx: undefined });

    const report = (type: "resize" | "scroll", height: number, offsetTop: number) => {
      Object.assign(visualViewport, { height, offsetTop });
      onVisualViewport.get(type)?.();
    };
    report("resize", 377, 0);
    report("scroll", 377, 337);
    report("resize", 340, 374);
    report("resize", 714, 0);
    expect(seen).toEqual([
      { keyboardOpen: true, visualHeightPx: 377 },
      { keyboardOpen: true, visualHeightPx: 340 },
      { keyboardOpen: false, visualHeightPx: undefined },
    ]);

    report("resize", 377, 337);
    stop();
    expect(getKeyboardViewportSnapshot()).toEqual({ keyboardOpen: false, visualHeightPx: undefined });
    stopListening();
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
