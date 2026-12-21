import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clampSidePaneWidth,
  DEFAULT_MAX_SIDE_PANE_WIDTH,
  defaultSidePaneWidth,
  loadSidePaneDocked,
  maxDockedSidePaneWidth,
  maxSidePaneWidth,
  MIN_PRIMARY_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  resolveSidePaneWidth,
  saveSidePaneDocked,
  sidePaneMainClass,
  sidePaneSectionClass,
} from "./sidePane.ts";

describe("SidePane layout preference", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("remembers either explicit layout separately from the pane width", () => {
    const values = new Map([["pier.sidePaneWidth", "480"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    expect(loadSidePaneDocked()).toBeUndefined();
    for (const docked of [false, true]) {
      saveSidePaneDocked(docked);
      expect(loadSidePaneDocked()).toBe(docked);
    }
    expect(values.get("pier.sidePaneWidth")).toBe("480");
  });

  it("keeps the responsive default for invalid settings and tolerates unavailable storage", () => {
    vi.stubGlobal("localStorage", { getItem: () => "invalid" });
    expect(loadSidePaneDocked()).toBeUndefined();
    vi.stubGlobal("localStorage", undefined);
    expect(loadSidePaneDocked()).toBeUndefined();
    saveSidePaneDocked(false);
  });
});

describe("SidePane side-by-side and maximized layout and sizing", () => {
  it("overlays the primary pane only when floating or maximized", () => {
    expect(sidePaneMainClass(false)).toBe("flex flex-1");
    expect(sidePaneMainClass(true)).toBe("hidden lg:flex lg:flex-1");

    const floating = sidePaneSectionClass({ docked: false, maximized: false, hasCustomWidth: false });
    expect(floating).toContain("lg:absolute");
    expect(floating).toContain("lg:w-[46%]");
    expect(defaultSidePaneWidth(1126, false)).toBe(518);
    expect(defaultSidePaneWidth(1360, false)).toBe(600);

    const dockedDefault = sidePaneSectionClass({ docked: true, maximized: false, hasCustomWidth: false });
    expect(dockedDefault).toContain("flex ");
    expect(dockedDefault).toContain("lg:relative");
    expect(dockedDefault).not.toContain("lg:absolute");
    expect(dockedDefault).toContain("lg:w-[42%]");
    expect(dockedDefault).toContain("lg:max-w-[min(34rem,calc(100%-20rem))]");

    const dockedCustom = sidePaneSectionClass({ docked: true, maximized: false, hasCustomWidth: true });
    expect(dockedCustom).toContain("lg:relative");
    expect(dockedCustom).not.toContain("lg:absolute");
    expect(dockedCustom).toContain("lg:w-[var(--side-pane-width)]");
    expect(dockedCustom).toContain("lg:max-w-[min(90%,calc(100%-20rem))]");

    const maximized = sidePaneSectionClass({ docked: true, maximized: true, hasCustomWidth: true });
    expect(maximized).toContain("lg:absolute");
    expect(maximized).toContain("lg:right-0");
    expect(maximized).toContain("lg:w-[90%]");
  });

  it("computes default, docked-clamped, and 90% maximized widths while reserving >= 320px for the primary pane", () => {
    // At 1280px viewport with 240px left Sidebar, main container is 1040px.
    expect(defaultSidePaneWidth(1040, true)).toBe(437);
    expect(maxDockedSidePaneWidth(1040)).toBe(1040 - MIN_PRIMARY_PANE_WIDTH); // 720px
    expect(maxSidePaneWidth(1040)).toBe(936);

    // At 1024px (`lg` edge) with 240px left Sidebar, main container is 784px.
    expect(defaultSidePaneWidth(784, true)).toBe(329);
    expect(maxDockedSidePaneWidth(784)).toBe(464);

    // Wide monitor caps default width at 544px (34rem) while allowing docked drag up to container - 320px and maximize to 90%.
    expect(defaultSidePaneWidth(1600, true)).toBe(DEFAULT_MAX_SIDE_PANE_WIDTH);
    expect(maxDockedSidePaneWidth(1600)).toBe(1280);
    expect(maxSidePaneWidth(1600)).toBe(1440);

    expect(clampSidePaneWidth(180, 1040)).toBe(MIN_SIDE_PANE_WIDTH);
    expect(clampSidePaneWidth(620, 1040)).toBe(620);
    expect(clampSidePaneWidth(1200, 1040)).toBe(720);

    expect(resolveSidePaneWidth({ docked: false, customWidth: undefined, maximized: false, containerWidth: 1040 })).toBe(478);
    expect(resolveSidePaneWidth({ docked: false, customWidth: 620, maximized: false, containerWidth: 1040 })).toBe(620);
    expect(resolveSidePaneWidth({ docked: false, customWidth: 900, maximized: false, containerWidth: 1040 })).toBe(720);
    expect(resolveSidePaneWidth({ docked: false, customWidth: 620, maximized: true, containerWidth: 1040 })).toBe(936);
  });
});
