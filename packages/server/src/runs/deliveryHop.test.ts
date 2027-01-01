import { describe, expect, it } from "vitest";

import { deliveryHop } from "./deliveryHop.ts";

const said = (convSeq: number, wakeDepth: number) => ({ convSeq, wakeDepth, modelChanged: false });
const changed = (convSeq: number, wakeDepth: number) => ({ convSeq, wakeDepth, modelChanged: true });

describe("the hop of a delivery", () => {
  it("is the lowest among what caused it, and that of the turn that is done again", () => {
    expect(deliveryHop([said(1, 2), said(2, 1)], undefined)).toBe(1);
    expect(deliveryHop([said(4, 3)], { through: 3, wakeDepth: 2 })).toBe(2);
    expect(deliveryHop([], { through: 3, wakeDepth: 2 })).toBe(2);
  });

  it("goes by the last change of the Task's model and what came after it, not by what the session before was given too", () => {
    expect(deliveryHop([said(1, 0), changed(2, 1), changed(5, 2)], undefined)).toBe(2);
    expect(deliveryHop([said(1, 0), changed(5, 2), said(6, 0)], undefined)).toBe(0);
    // A turn of the session before that failed, and one of the session after.
    expect(deliveryHop([said(1, 0), changed(5, 3)], { through: 4, wakeDepth: 0 })).toBe(3);
    expect(deliveryHop([changed(5, 3)], { through: 5, wakeDepth: 1 })).toBe(1);
  });
});
