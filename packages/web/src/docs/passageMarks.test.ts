import { describe, expect, it } from "vitest";

import { nthIndexOf, quoteOccurrence } from "./passageMarks.ts";

describe("which occurrence of a quoted passage to mark", () => {
  // The same phrase once before the block and twice inside it.
  const content = "# it once\n\nRun it once, then run it once more.\n";
  const blockStart = content.indexOf("Run");
  const first = content.indexOf("it once", blockStart);
  const second = content.indexOf("it once", first + 1);

  it("counts the occurrences of the quote before it in its block, not those before the block", () => {
    expect(quoteOccurrence(content, blockStart, first, first + "it once".length)).toBe(0);
    expect(quoteOccurrence(content, blockStart, second, second + "it once".length)).toBe(1);
  });

  it("finds the same occurrence in the rendered text, and none past the last", () => {
    const rendered = "Run it once, then run it once more.";
    expect(nthIndexOf(rendered, "it once", 0)).toBe(4);
    expect(nthIndexOf(rendered, "it once", 1)).toBe(22);
    expect(nthIndexOf(rendered, "it once", 2)).toBe(-1);
    expect(nthIndexOf(rendered, "", 0)).toBe(-1);
  });

  it("counts overlapping occurrences the same way on both sides", () => {
    expect(quoteOccurrence("aaa", 0, 1, 3)).toBe(1);
    expect(nthIndexOf("aaa", "aa", 1)).toBe(1);
  });
});
