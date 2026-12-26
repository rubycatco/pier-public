import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { leastMove, RESTING_MS, SETTLED_MS, watchScrolling } from "./scrollHold.ts";

function watched() {
  const view = new EventTarget();
  const told: boolean[] = [];
  const stop = watchScrolling(view, (scrolling) => told.push(scrolling));
  const say = (type: string, touches?: number) => view.dispatchEvent(Object.assign(new Event(type), touches === undefined ? {} : { touches: { length: touches } }));
  return { told, stop, say };
}

describe("watchScrolling", () => {
  const FRAME_MS = 16;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, FRAME_MS));
    vi.stubGlobal("cancelAnimationFrame", (frame: ReturnType<typeof setTimeout>) => clearTimeout(frame));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("tells once that a scroll began, and that it ended when no event of it came for a while", () => {
    const { told, say } = watched();
    for (let event = 0; event < 20; event++) {
      say("scroll");
      vi.advanceTimersByTime(SETTLED_MS - 1);
    }
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(1 + FRAME_MS);
    expect(told).toEqual([true, false]);
    say("scroll");
    expect(told).toEqual([true, false, true]);
  });

  it("does not end between a long task and the scroll events that waited for it", () => {
    const { told, say } = watched();
    say("scroll");
    vi.advanceTimersByTime(SETTLED_MS);
    say("scroll");
    vi.advanceTimersByTime(SETTLED_MS);
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(told).toEqual([true, false]);
  });

  it("goes on while a finger rests, through the glide after it, but not for ever", () => {
    const { told, say } = watched();
    say("touchstart", 1);
    say("scroll");
    vi.advanceTimersByTime(SETTLED_MS * 5);
    // One of two fingers is lifted.
    say("touchend", 1);
    vi.advanceTimersByTime(SETTLED_MS * 5);
    expect(told).toEqual([true]);
    say("touchend", 0);
    vi.advanceTimersByTime(SETTLED_MS - 1);
    say("scroll");
    vi.advanceTimersByTime(SETTLED_MS - 1);
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(1 + FRAME_MS);
    expect(told).toEqual([true, false]);

    say("touchstart", 1);
    vi.advanceTimersByTime(RESTING_MS + FRAME_MS);
    expect(told).toEqual([true, false, true, false]);
  });

  it("tells nothing once stopped", () => {
    const { told, stop, say } = watched();
    say("scroll");
    stop();
    vi.advanceTimersByTime(RESTING_MS);
    say("scroll");
    expect(told).toEqual([true]);
  });
});

describe("leastMove", () => {
  it("follows what all lines did", () => expect(leastMove([86, 86, 86])).toBe(86));
  it("leaves the lines above one that came or went among them", () => expect(leastMove([0, 0, -86])).toBe(0));
  it("does not follow a line that went elsewhere in the list", () => expect(leastMove([1400, -86, -86])).toBe(-86));
  it("is nothing without lines", () => expect(leastMove([])).toBe(0));
});
