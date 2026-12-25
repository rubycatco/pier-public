import { describe, expect, it } from "vitest";

import { createStillControls, type ControlPlace, type Edges, type ViewPlace } from "./stillControls.ts";

/** A button in a view that is scrolled to its end, inside one that is not. */
const view: ViewPlace = { left: 0, top: 1200, end: 1200, itself: 0 };
const outer: ViewPlace = { left: 0, top: 0, end: 300, itself: 0 };
const start: ControlPlace = { screen: [300, 500, 400, 540], sticks: false, views: [view, outer], request: "one" };
const by = ([left, top, right, bottom]: Edges, x: number, y: number, wider = 0): Edges => [left + x, top + y, right + x + wider, bottom + y];
const to = (x: number, y: number, wider = 0): Partial<ControlPlace> => ({ screen: by(start.screen, x, y, wider) });
const inView = (now: Partial<ViewPlace>): Partial<ControlPlace> => ({ views: [{ ...view, ...now }, outer] });
/** The button goes down by `y` as the view is scrolled up by as much. */
const scrolled = (y: number, now: Partial<ViewPlace> = {}): Partial<ControlPlace> => ({ ...to(0, y), ...inView({ top: view.top - y, ...now }) });

describe("createStillControls (T-1725, T-1810)", () => {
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
  });

  it("holds one that was moved while the reader scrolled", () => {
    expect(sendsAfter({ ...scrolled(60), ...to(0, 300) })).toBe(false);
    expect(sendsAfter({ ...scrolled(60), ...to(20, 60) })).toBe(false);
  });

  it("holds one that comes down as the text gets shorter, also when the browser scrolls back a little later", () => {
    expect(sendsAfter(scrolled(130, { end: 1070 }))).toBe(false);
    expect(sendsAfter(inView({ end: 1070 }), {}, scrolled(130, { end: 1070 }))).toBe(false);
  });

  it("holds one that the page scrolled, however far from the end the reader was", () => {
    expect(sendsAfter(scrolled(-52, { end: 1252, itself: 1 }))).toBe(false);
    expect(sendsAfter(inView({ end: 1252 }), scrolled(-52, { end: 1252, itself: 1 }))).toBe(false);
    expect(sendsAfter(scrolled(54), scrolled(-52, { end: 1252, itself: 1 }))).toBe(false);
  });

  it("holds one at the edge of a view that got taller or shorter, though nothing scrolled", () => {
    expect(sendsAfter({ ...to(0, 52), sticks: true })).toBe(false);
    expect(sendsAfter({ ...to(0, -52), sticks: true }, {})).toBe(false);
  });

  it("holds one that has come to answer something else", () => {
    expect(sendsAfter({ request: "two" })).toBe(false);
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

  it("lets one send at once that the reader opened or moved, until something else moves it", () => {
    const { see, maySend } = createStillControls<object>();
    see(button, start, 1000, true);
    see(button, { ...start, ...to(0, 80), ...inView({ end: 1280 }) }, 1010, true);
    see(button, { ...start, ...to(0, 60), ...inView({ end: 1280, top: 1220 }) }, 1020);
    expect(maySend(button, 1030)).toBe(true);
    see(button, { ...start, ...to(0, 100), ...inView({ end: 1320, top: 1220 }) }, 1040);
    expect(maySend(button, 1050)).toBe(false);
  });

  it("lets one send at once that stayed under the finger, though its place in the text is another", () => {
    expect(sendsAfter({ ...inView({ top: 1000, end: 1000, itself: 1 }), ...to(0, -0.1) })).toBe(true);
    expect(sendsAfter(inView({ end: 1070 }))).toBe(true);
  });

  it("lets one send at once after the reader scrolled to it, also while more of the text loads or is drawn below", () => {
    expect(sendsAfter(scrolled(-300))).toBe(true);
    expect(sendsAfter(scrolled(400), inView({ top: 800, end: 1500 }), scrolled(300, { end: 1500 }))).toBe(true);
    expect(sendsAfter(scrolled(92), scrolled(92, { end: 1225 }), scrolled(92, { end: 1196 }), scrolled(54, { end: 1196 }))).toBe(true);
    expect(sendsAfter(...Array.from({ length: 20 }, (_, step) => scrolled(step + 1)))).toBe(true);
  });

  it("lets one at the edge of its view send at once after the reader scrolled, whether it stayed or left the edge", () => {
    expect(sendsAfter({ sticks: true, ...inView({ top: 900 }) })).toBe(true);
    expect(sendsAfter({ sticks: true, ...inView({ top: 900 }), ...to(0, 40) })).toBe(true);
    expect(sendsAfter({ sticks: true, ...inView({ top: 900 }), ...to(0, -40) })).toBe(false);
  });
});
