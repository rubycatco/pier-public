import { describe, expect, it } from "vitest";

import { clampDecisionSide, decisionSideWidth, maxDecisionSide, minDecisionSide } from "./decisionSplit.ts";

const at16 = (row: number) => ({ row, rem: 16 });

describe("the Decisions view's two columns", () => {
  it("gives the reply column 35.5% of the row by default, never under 22rem", () => {
    // The narrowest row that still shows two columns (52rem), then a wide desk (82rem).
    expect(decisionSideWidth(at16(832), undefined)).toBe(352);
    expect(decisionSideWidth(at16(1312), undefined)).toBe(466);
    expect(decisionSideWidth(at16(1312), undefined, true)).toBe(813);
    expect(decisionSideWidth(at16(832), undefined, true)).toBe(496);
    expect(decisionSideWidth(at16(1312), 405, true)).toBe(405);
  });

  it("keeps a chosen width between 22rem and what leaves the request 20rem and the 1rem gap", () => {
    expect(maxDecisionSide(at16(1312))).toBe(1312 - 336);
    expect(maxDecisionSide(at16(832))).toBe(496);
    expect(decisionSideWidth(at16(1312), 700)).toBe(700);
    expect(decisionSideWidth(at16(1312), 1200)).toBe(976);
    expect(decisionSideWidth(at16(832), 700)).toBe(496);
    expect(clampDecisionSide(200, at16(1312))).toBe(352);
    expect(clampDecisionSide(640.6, at16(1312))).toBe(641);
  });

  it("follows the reader's root font size, as the stylesheet's rem bounds do", () => {
    expect(minDecisionSide(20)).toBe(440);
    // 35.5% of 1142px is 405px, under 22rem at 20px: the column is drawn 440px wide, and says so.
    expect(decisionSideWidth({ row: 1142, rem: 20 }, undefined)).toBe(440);
    expect(maxDecisionSide({ row: 1142, rem: 20 })).toBe(1142 - 420);
    expect(clampDecisionSide(437, { row: 1142, rem: 20 })).toBe(440);
    expect(decisionSideWidth({ row: 1142, rem: 14 }, 320)).toBe(320);
  });

  it("keeps the reply column at its least width when the row has no room for more", () => {
    // Before the row is measured, or in a row narrower than both minimums.
    expect(decisionSideWidth(at16(0), undefined)).toBe(352);
    expect(decisionSideWidth(at16(500), 900)).toBe(352);
    expect(maxDecisionSide(at16(0))).toBe(352);
  });
});
