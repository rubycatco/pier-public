import { describe, expect, it } from "vitest";

import { scrollLeftRevealing } from "./boardScroll.ts";

describe("scrollLeftRevealing", () => {
  const view = { scrollLeft: 300, width: 600, inset: 16 };

  it("leaves a column that shows whole where it is", () => {
    expect(scrollLeftRevealing({ ...view, columnLeft: 16, columnWidth: 272 })).toBe(300);
    expect(scrollLeftRevealing({ ...view, columnLeft: 312, columnWidth: 272 })).toBe(300);
  });

  it("moves a column cut off on the right just far enough to show its right edge", () => {
    // The 1920 case in T-317:31: 216 of 272 pixels showed.
    expect(scrollLeftRevealing({ ...view, columnLeft: 368, columnWidth: 272 })).toBe(356);
  });

  it("moves a column cut off on the left to the left edge, never before the start", () => {
    expect(scrollLeftRevealing({ ...view, columnLeft: -100, columnWidth: 272 })).toBe(184);
    expect(scrollLeftRevealing({ ...view, scrollLeft: 20, columnLeft: -100, columnWidth: 272 })).toBe(0);
  });

  it("starts a column wider than the board at its left edge", () => {
    expect(scrollLeftRevealing({ ...view, columnLeft: 200, columnWidth: 700 })).toBe(484);
  });
});
