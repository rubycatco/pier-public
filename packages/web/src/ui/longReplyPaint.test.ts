import { describe, expect, it } from "vitest";

import { layerReaches, paintCover, rowPaint } from "./longReplyPaint.ts";

describe("rowPaint", () => {
  it("paints a long message even when it fits in a tall phone viewport (T-1488)", () => {
    expect(rowPaint(713, 735, 1)).toBe("whole");
    expect(rowPaint(600, 670, 1)).toBe("whole");
    expect(rowPaint(512, 735, 1)).toBe("list");
    expect(rowPaint(460, 400, 1)).toBe("whole");
  });

  it("splits a reply only when WebKit cannot paint it whole (T-1131, T-1211)", () => {
    expect(rowPaint(900, 670, 1)).toBe("whole");
    expect(rowPaint(1024, 670, 1)).toBe("whole");
    expect(rowPaint(1662, 730, 1)).toBe("parts");
  });

  it("counts the page's zoom, as WebKit does", () => {
    expect(rowPaint(900, 670, 1.5)).toBe("parts");
    expect(rowPaint(713, 735, 1.5)).toBe("parts");
  });

  it("leaves a hidden list alone", () => {
    expect(rowPaint(900, 0, 1)).toBe("list");
  });
});

describe("paintCover", () => {
  interface Part { readonly height: number; readonly parts?: readonly Part[] }
  const cover = (parts: readonly Part[]) =>
    paintCover(parts, (part) => part.height, (part) => part.parts ?? [], 1024).map((part) => part.height);

  it("takes the largest parts that are short enough, and the parts of one that is not (T-1211)", () => {
    expect(cover([{ height: 900 }, { height: 1400, parts: [{ height: 700 }, { height: 690 }] }])).toEqual([900, 700, 690]);
  });

  it("leaves a block too tall with no parts to the list", () => {
    expect(cover([{ height: 300 }, { height: 1800 }, { height: 200 }])).toEqual([300, 200]);
  });
});

/** Parts stacked from the top with `gap` px between them. */
function stack(heights: readonly number[], gap = 8) {
  let top = 0;
  return heights.map((height) => {
    const span = { top, bottom: top + height };
    top += height + gap;
    return span;
  });
}

describe("layerReaches", () => {
  it("reaches each part down into the next, and the last up into the one before (T-1211)", () => {
    // #heymoney:116:2 in two groups: the first ends 187 px above the screen after New messages.
    expect(layerReaches(stack([783, 868]), 1024)).toEqual([239, -154]);
    expect(layerReaches(stack([600, 500, 600]), 1024)).toEqual([240, 240, -240]);
  });

  it("keeps the layer short enough to be painted whole, also when the page is zoomed", () => {
    expect(layerReaches(stack([1022, 400]), 1024)).toEqual([0, -240]);
    expect(layerReaches(stack([600, 600]), 1024 / 1.5)).toEqual([80, -80]);
  });

  it("stays within the neighbor, and reaches no part that does not directly follow", () => {
    expect(layerReaches(stack([500, 100]), 1024)).toEqual([100, -240]);
    expect(layerReaches(stack([500, 500], 400), 1024)).toEqual([0, 0]);
    expect(layerReaches(stack([500]), 1024)).toEqual([0]);
  });
});
