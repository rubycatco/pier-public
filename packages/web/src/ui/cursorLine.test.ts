import { describe, expect, it } from "vitest";

import { scrollForLine } from "./cursorLine.ts";

/** Six lines of 20px between 4px of padding, 128px in all, in a box the keyboard made 98px high. */
const line = (number: number, scrollTop = 0) => scrollForLine({ top: (number - 1) * 20, bottom: number * 20 + 8, scrollTop, clientHeight: 98 });

describe("scrollForLine", () => {
  it("scrolls down just far enough to show the whole line", () => {
    expect(line(5)).toBe(10);
    expect(line(6)).toBe(30);
  });

  it("does not scroll when the line is in sight, so that whoever writes at the start stays there", () => {
    expect(line(1)).toBe(0);
    expect(line(4)).toBe(0);
    expect(line(4, 10)).toBe(10);
  });

  it("scrolls up to a line above what is in sight", () => {
    expect(line(1, 30)).toBe(0);
    expect(line(2, 30)).toBe(20);
  });
});
