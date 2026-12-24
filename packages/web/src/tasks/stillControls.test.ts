import { describe, expect, it } from "vitest";

import { createStillControls, type ControlPlace, type Edges } from "./stillControls.ts";

/** A button near the end of a text of 2,000 px, in a view of 800 that is scrolled to its end. */
const start: ControlPlace = { screen: [300, 500, 400, 540], page: [60, 1600, 160, 1640], view: [240, 100], end: 1200 };
const by = ([left, top, right, bottom]: Edges, x: number, y: number, wider = 0): Edges => [left + x, top + y, right + x + wider, bottom + y];
const to = (x: number, y: number, wider = 0): Partial<ControlPlace> => ({ screen: by(start.screen, x, y, wider), page: by(start.page, x, y, wider) });
const scrolled = (y: number): Partial<ControlPlace> => ({ screen: by(start.screen, 0, y) });

describe("createStillControls (T-1725)", () => {
  const button = {};
  /** Whether it may send right after `changes`, one every 16 ms, of what has stood there for a second. */
  const sendsAfter = (...changes: Partial<ControlPlace>[]) => {
    const { see, maySend } = createStillControls<object>();
    see(button, start, 1000);
    let at = 2000;
    let place = start;
    for (const change of changes) see(button, (place = { ...place, ...change }), (at += 16));
    expect(maySend(button, at + 500)).toBe(true);
    return maySend(button, at + 100);
  };

  it("holds one that was moved up, down or aside, or that got wider over its neighbor", () => {
    expect(sendsAfter(to(0, -200))).toBe(false);
    expect(sendsAfter(to(0, 240))).toBe(false);
    expect(sendsAfter(to(144, 0))).toBe(false);
    expect(sendsAfter(to(0, 0, 90))).toBe(false);
    expect(sendsAfter({ screen: by(start.screen, 0, 40), view: [240, 140] })).toBe(false);
  });

  it("holds one that comes down as the text gets shorter, also when the browser scrolls back a little later", () => {
    expect(sendsAfter({ ...scrolled(130), end: 1070 })).toBe(false);
    expect(sendsAfter({ end: 1070 }, {}, scrolled(130))).toBe(false);
  });

  it("holds one that creeps, a part of a pixel at a time", () => {
    expect(sendsAfter(...Array.from({ length: 20 }, (_, step) => to(0, -0.5 * (step + 1))))).toBe(false);
  });

  it("holds one that has only just come, and one it was never told of", () => {
    const { see, maySend } = createStillControls<object>();
    expect(maySend(button, 1000)).toBe(false);
    see(button, start, 1000);
    expect(maySend(button, 1499)).toBe(false);
    expect(maySend(button, 1500)).toBe(true);
  });

  it("lets one send at once that stayed under the finger, though its place in the text is another", () => {
    expect(sendsAfter({ page: by(start.page, 0, -200), end: 1000, screen: by(start.screen, 0, -0.1) })).toBe(true);
    expect(sendsAfter({ end: 1070 })).toBe(true);
  });

  it("lets one send at once after the reader scrolled to it, also while more of the text loads below", () => {
    expect(sendsAfter(scrolled(-300))).toBe(true);
    expect(sendsAfter(scrolled(-100), { ...scrolled(-200), end: 1500 }, scrolled(-300))).toBe(true);
  });
});
