import { describe, expect, it } from "vitest";

import { keepEnd } from "./stayAtEnd.ts";

describe("a reader at the end of a list that grows on its own", () => {
  it("leaves a newly expanded report in place when the observer repeats the dimensions of a manual resize", () => {
    const list = keepEnd(700, true, 722);
    list.resized(736, 722);
    list.scrolled(736, true, 722);
    expect(list.resized(736, 722)).toBe(false);
    expect(list.resized(800, 722)).toBe(true);
  });

  it("is kept there each time it grows", () => {
    const list = keepEnd(1000, true);
    expect(list.resized(1300)).toBe(true);
    expect(list.resized(1250)).toBe(true);
  });

  it("is left alone once they scroll away, and kept again once they scroll back", () => {
    const list = keepEnd(1000, true);
    list.scrolled(1000, false);
    expect(list.resized(1300)).toBe(false);
    list.scrolled(1300, true);
    expect(list.resized(1600)).toBe(true);
  });

  it("is not taken to have left when the list grew again before a scroll of the browser's own was heard", () => {
    const list = keepEnd(1000, true);
    // A diagram above was drawn: the browser moved the list to keep the text in place, and the reader is put at the end.
    expect(list.resized(900)).toBe(true);
    // Before that scroll is heard, a diagram below is drawn: the end is 300 px away, but nobody scrolled there.
    list.scrolled(1200, false);
    expect(list.resized(1200)).toBe(true);
    // The scroll that put the reader at the end is heard with nothing changed since: they are there.
    list.scrolled(1200, true);
    expect(list.resized(1500)).toBe(true);
  });

  it("is taken back when the browser alone pulled the list from its end, and its height is what it was", () => {
    const list = keepEnd(1000, true);
    expect(list.pulled(1000, false)).toBe(true);
    expect(list.pulled(1000, true)).toBe(false);
    // Another height is told of by itself (`resized`).
    expect(list.pulled(1040, false)).toBe(false);
    list.scrolled(1000, false);
    expect(list.pulled(1000, false)).toBe(false);
  });

  it("is not put at the end when they were not there to begin with", () => {
    const list = keepEnd(1000, false);
    expect(list.resized(1300)).toBe(false);
  });

  it("stays pinned to the end when the scroll box shrinks under an opening software keyboard", () => {
    const list = keepEnd(1200, true, 640);
    // The software keyboard shrinks the scroll box from 640px to 340px before ResizeObserver runs.
    list.scrolled(1200, false, 340);
    expect(list.resized(1200, 340)).toBe(true);
  });
});
