import { describe, expect, it } from "vitest";

import {
  clampSidePaneWidth,
  DEFAULT_MAX_SIDE_PANE_WIDTH,
  defaultSidePaneWidth,
  maxDockedSidePaneWidth,
  maxSidePaneWidth,
  MIN_PRIMARY_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  resolveSidePaneWidth,
  sidePaneMainClass,
  sidePaneSectionClass,
} from "./sidePane.ts";

describe("SidePane side-by-side and maximized layout and sizing", () => {
  it("floats over the primary pane by default and can dock beside it until closed", () => {
    expect(sidePaneMainClass(false)).toBe("flex flex-1");
    expect(sidePaneMainClass(true)).toBe("hidden lg:flex lg:flex-1");

    const floating = sidePaneSectionClass({ maximized: false, hasCustomWidth: false });
    expect(floating).toContain("lg:absolute");
    expect(floating).toContain("lg:w-[46%]");
    expect(defaultSidePaneWidth(1126)).toBe(518);
    expect(defaultSidePaneWidth(1360)).toBe(600);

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

    const maximized = sidePaneSectionClass({ maximized: true, hasCustomWidth: true });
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

    expect(resolveSidePaneWidth({ customWidth: undefined, maximized: false, containerWidth: 1040 })).toBe(478);
    expect(resolveSidePaneWidth({ customWidth: 620, maximized: false, containerWidth: 1040 })).toBe(620);
    expect(resolveSidePaneWidth({ customWidth: 900, maximized: false, containerWidth: 1040 })).toBe(720);
    expect(resolveSidePaneWidth({ customWidth: 620, maximized: true, containerWidth: 1040 })).toBe(936);
  });
});
