import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HELD_MS, leastMove, RESTING_MS, SETTLED_MS, watchScrolling, whenStill } from "./scrollHold.ts";

/** Every list the test began to watch: one still scrolled would keep the next test's drawing waiting. */
const stops: (() => void)[] = [];

function watched(alone = true) {
  const inList = new EventTarget();
  const view = Object.assign(new EventTarget(), { contains: (target: unknown) => target === inList });
  const told: boolean[] = [];
  const stop = watchScrolling(view, alone, (scrolling) => told.push(scrolling));
  stops.push(stop);
  /** The fingers on the screen: those that came down on the list, and on another part of the page. */
  const down = new Map<number, EventTarget>();
  const touches = (fingers: Iterable<number>) => [...fingers].map((identifier) => ({ identifier, target: down.get(identifier) }));
  return {
    told,
    stop,
    scroll: () => view.dispatchEvent(new Event("scroll")),
    touch(...fingers: number[]) {
      for (const finger of fingers) down.set(finger, inList);
      view.dispatchEvent(Object.assign(new Event("touchstart"), { changedTouches: touches(fingers), touches: touches(down.keys()) }));
    },
    /** The list hears nothing of these, except in what is on the screen at an event of its own. */
    touchElsewhere: (finger: number) => void down.set(finger, new EventTarget()),
    liftElsewhere: (finger: number) => void down.delete(finger),
    lift(finger: number, type = "touchend") {
      const changedTouches = touches([finger]);
      down.delete(finger);
      view.dispatchEvent(Object.assign(new Event(type), { changedTouches, touches: touches(down.keys()) }));
    },
  };
}

const FRAME_MS = 16;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, FRAME_MS));
  vi.stubGlobal("cancelAnimationFrame", (frame: ReturnType<typeof setTimeout>) => clearTimeout(frame));
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("watchScrolling", () => {
  it("tells once that a scroll began, and that it ended when no event of it came for a while", () => {
    const { told, scroll } = watched();
    for (let event = 0; event < 20; event++) {
      scroll();
      vi.advanceTimersByTime(SETTLED_MS - 1);
    }
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(1 + FRAME_MS);
    expect(told).toEqual([true, false]);
    scroll();
    expect(told).toEqual([true, false, true]);
  });

  it("does not end between a long task and the scroll events that waited for it", () => {
    const { told, scroll } = watched();
    scroll();
    vi.advanceTimersByTime(SETTLED_MS);
    scroll();
    vi.advanceTimersByTime(SETTLED_MS);
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(told).toEqual([true, false]);
  });

  it("goes on while a finger rests, through the glide after it, but not for ever", () => {
    const { told, scroll, touch, lift } = watched();
    touch(1);
    touch(2);
    scroll();
    vi.advanceTimersByTime(SETTLED_MS * 5);
    lift(2);
    vi.advanceTimersByTime(SETTLED_MS * 5);
    expect(told).toEqual([true]);
    lift(1);
    vi.advanceTimersByTime(SETTLED_MS - 1);
    scroll();
    vi.advanceTimersByTime(SETTLED_MS - 1);
    expect(told).toEqual([true]);
    vi.advanceTimersByTime(1 + FRAME_MS);
    expect(told).toEqual([true, false]);

    touch(1);
    vi.advanceTimersByTime(RESTING_MS + FRAME_MS);
    expect(told).toEqual([true, false, true, false]);
  });

  it("tells nothing once stopped", () => {
    const { told, stop, scroll } = watched();
    scroll();
    stop();
    vi.advanceTimersByTime(RESTING_MS);
    scroll();
    expect(told).toEqual([true]);
  });
});

/** Lists being scrolled, and what was drawn so far. */
function drawing(alone = true) {
  const lists = [watched(alone), watched(alone)] as const;
  const drawn: string[] = [];
  return { lists, drawn, draw: (what: string) => whenStill(() => drawn.push(what)) };
}

describe("whenStill", () => {
  it("draws at once while nothing scrolls, and all that waited, in order, in the task in which the scroll ends", () => {
    const { lists: [list], drawn, draw } = drawing();
    draw("before");
    expect(drawn).toEqual(["before"]);
    list.touch(1);
    draw("under the finger");
    list.scroll();
    draw("in the scroll");
    list.lift(1);
    draw("in the glide");
    vi.advanceTimersByTime(SETTLED_MS);
    expect(drawn).toEqual(["before"]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(drawn).toEqual(["before", "under the finger", "in the scroll", "in the glide"]);
    draw("after");
    expect(drawn.at(-1)).toBe("after");
  });

  it("does not keep waiting what a tap opens", () => {
    const { lists: [list], drawn, draw } = drawing();
    list.touch(1);
    draw("news");
    list.lift(1);
    expect(drawn).toEqual(["news"]);
    draw("the menu");
    expect(drawn).toEqual(["news", "the menu"]);
  });

  it.each(["touchend", "touchcancel"])("does not wait for a finger elsewhere on the page once the one on the list is gone (%s)", (type) => {
    const { lists: [list], drawn, draw } = drawing();
    list.touch(1);
    list.touchElsewhere(2);
    draw("news");
    list.lift(1, type);
    expect(drawn).toEqual(["news"]);
    list.liftElsewhere(2);
    draw("more news");
    expect(drawn).toEqual(["news", "more news"]);
    vi.advanceTimersByTime(SETTLED_MS + FRAME_MS);
    expect(list.told).toEqual([true, false]);
  });

  it("waits for each finger on the list, and not for one whose end went unheard", () => {
    const { lists: [list], drawn, draw } = drawing();
    list.touch(1);
    list.touch(2);
    draw("news");
    list.lift(1);
    expect(drawn).toEqual([]);
    list.touch(3);
    // The line under it was taken from the page.
    list.liftElsewhere(2);
    list.lift(3);
    expect(drawn).toEqual(["news"]);
  });

  it("goes on waiting when the glide is caught by a finger that does not move", () => {
    const { lists: [list], drawn, draw } = drawing();
    list.scroll();
    list.touch(1);
    draw("news");
    list.lift(1);
    expect(drawn).toEqual([]);
    vi.advanceTimersByTime(SETTLED_MS + FRAME_MS);
    expect(drawn).toEqual(["news"]);
  });

  it("waits no longer than a while for a scroll that does not end", () => {
    const { lists: [list], drawn, draw } = drawing();
    list.scroll();
    draw("news");
    for (let passed = 0; passed < HELD_MS; passed += 100) {
      expect(drawn).toEqual([]);
      vi.advanceTimersByTime(100);
      list.scroll();
    }
    expect(drawn).toEqual(["news"]);
    draw("more news");
    expect(drawn).toEqual(["news"]);
  });

  it("waits for every list that is scrolled, and for none that is gone", () => {
    const { lists: [one, other], drawn, draw } = drawing();
    one.scroll();
    other.scroll();
    draw("news");
    one.stop();
    expect(drawn).toEqual([]);
    other.stop();
    expect(drawn).toEqual(["news"]);
  });

  it("ends with the scroll or the touch when they leave the page, where no frame comes any more", () => {
    const page = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", page);
    const { lists: [list], drawn, draw } = drawing();
    const leave = (hidden: boolean) => {
      page.hidden = hidden;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    list.touch(1);
    list.scroll();
    draw("before they went");
    leave(true);
    expect(drawn).toEqual(["before they went"]);
    draw("while they were away");
    leave(false);
    // The finger still down when they left says nothing any more.
    draw("back again");
    expect(drawn).toEqual(["before they went", "while they were away", "back again"]);
    expect(list.told).toEqual([true, false]);
  });

  it("holds only the list, and none of the page, where the list is not alone in view", () => {
    const { lists: [list], drawn, draw } = drawing(false);
    list.touch(1);
    list.scroll();
    draw("a reply in the pane beside it");
    expect(drawn).toEqual(["a reply in the pane beside it"]);
    expect(list.told).toEqual([true]);
  });

  it("draws the rest when one of them fails", () => {
    const { lists: [list], drawn, draw } = drawing();
    const reported = vi.fn();
    vi.stubGlobal("reportError", reported);
    list.scroll();
    whenStill(() => { throw new Error("No such line"); });
    draw("the rest");
    list.stop();
    expect(drawn).toEqual(["the rest"]);
    expect(reported).toHaveBeenCalledOnce();
  });
});

describe("leastMove", () => {
  it("follows what all lines did", () => expect(leastMove([86, 86, 86])).toBe(86));
  it("leaves the lines above one that came or went among them", () => expect(leastMove([0, 0, -86])).toBe(0));
  it("does not follow a line that went elsewhere in the list", () => expect(leastMove([1400, -86, -86])).toBe(-86));
  it("is nothing without lines", () => expect(leastMove([])).toBe(0));
});
