/**
 * What a long list that changes by itself needs to stay put under a reader who scrolls it (T-1916): when they are
 * scrolling, and how far its lines in view have moved. A line that comes or goes above them moves everything below it by
 * its height, and in the middle of a scroll WebKit's own scroll anchoring makes that several lines.
 */

/** A scroll has ended once no event of it came for this long: Safari before 26 does not say so itself. */
export const SETTLED_MS = 200;
/** A finger that rests on the list holds it no longer than this, since the end of a touch can go unheard. */
export const RESTING_MS = 5_000;

/** No redraw waits longer than this for a scroll to end. */
export const HELD_MS = 5_000;

/** The lists the reader scrolls right now, of those that are all there is to see, and what waits until they are done. */
const scrolled = new Set<EventTarget>();
let held: (() => void)[] = [];
let heldTooLong: ReturnType<typeof setTimeout> | undefined;

/** All at once, so that React draws the page once for everything that changed meanwhile. */
function letGo(): void {
  clearTimeout(heldTooLong);
  heldTooLong = undefined;
  const works = held;
  held = [];
  for (const work of works) {
    try {
      work();
    } catch (error) {
      reportError(error);
    }
  }
}

/**
 * Runs `work` now, or once the reader has stopped scrolling a list that is all they see of the page
 * (`StillWhileScrolled`). For what draws the page again as news comes in. An iPhone paints a long list only some 170 px
 * ahead of the finger, on the thread that draws the page: while that is busy, the list scrolls into what is not painted
 * yet (T-1916).
 */
export function whenStill(work: () => void): void {
  if (scrolled.size === 0) return work();
  held.push(work);
  heldTooLong ??= setTimeout(letGo, HELD_MS);
}

/**
 * Tells when the reader begins to scroll `view`, or puts a finger on it, and when that has ended, until the returned
 * function is called. With `alone`, the list is all they see of the page, and the rest of it waits too (`whenStill`).
 */
export function watchScrolling(view: Pick<HTMLElement, "addEventListener" | "contains"> & EventTarget, alone: boolean, tell: (scrolling: boolean) => void): () => void {
  let scrolling = false;
  /** Those that came down on the list. One elsewhere, as on the header, does not tell the list when it is lifted. */
  const fingers = new Set<number>();
  /** Whether the list has moved since the first finger came down. */
  let moved = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  const hold = (): void => {
    if (alone) scrolled.add(view);
  };
  const release = (): void => {
    if (scrolled.delete(view) && scrolled.size === 0) letGo();
  };
  const forget = (): void => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  };
  const end = (): void => {
    forget();
    scrolling = false;
    fingers.clear();
    tell(false);
    release();
  };
  const goOn = (): void => {
    forget();
    // After a long task the timer runs before the scroll events that waited for it too. They come before the next frame.
    timer = setTimeout(() => { frame = requestAnimationFrame(end); }, fingers.size > 0 ? RESTING_MS : SETTLED_MS);
    if (scrolling) return;
    scrolling = true;
    tell(true);
  };
  const moves = (): void => {
    moved = true;
    hold();
    goOn();
  };
  const touched = (event: Event): void => {
    const { changedTouches, touches } = event as TouchEvent;
    if (event.type === "touchstart") {
      if (!scrolled.has(view)) moved = false;
      for (const { identifier, target } of changedTouches) if (view.contains(target as Node)) fingers.add(identifier);
      hold();
    } else {
      for (const { identifier } of changedTouches) fingers.delete(identifier);
    }
    // The end of a touch goes unheard when the line it began on is gone.
    const down = new Set(Array.from(touches, ({ identifier }) => identifier));
    for (const finger of fingers) if (!down.has(finger)) fingers.delete(finger);
    goOn();
    // A tap moved nothing, and what it opens is not kept waiting.
    if (fingers.size === 0 && !moved) release();
  };
  const listening = new AbortController();
  const options = { passive: true, signal: listening.signal };
  view.addEventListener("scroll", moves, options);
  for (const type of ["touchstart", "touchend", "touchcancel"]) view.addEventListener(type, touched, options);
  // A page out of view has no frames, so a scroll in it would not end, and its title still counts what is unread.
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (scrolling && document.hidden) end();
  }, options);
  return () => {
    listening.abort();
    forget();
    release();
  };
}

/** The lines in view, and how far each is from the top of it. A line is told by its Task, which it keeps when it is drawn anew in another group. */
export type Place = ReadonlyMap<string | Element, number>;

function linesOf(view: Element): readonly (readonly [name: string | Element, line: Element])[] {
  return [...view.querySelectorAll("li")].map((line) => [line.querySelector("[data-task-card]")?.getAttribute("data-task-card") ?? line, line]);
}

/** To be asked right before the lines change. At the very top there is no place to keep: what is new should show there. */
export function placeIn(view: Element): Place {
  const place = new Map<string | Element, number>();
  if (view.scrollTop <= 0) return place;
  const { top, bottom } = view.getBoundingClientRect();
  for (const [name, line] of linesOf(view)) {
    const box = line.getBoundingClientRect();
    if (box.bottom > top && box.top < bottom) place.set(name, box.top - top);
  }
  return place;
}

/**
 * How far to scroll so that what was in view stays there. The line that moved least decides: one of them can have gone
 * to another place in the list, and one that went from among them moves only those below it.
 */
export function leastMove(moves: readonly number[]): number {
  return moves.reduce((least, move) => (Math.abs(move) < Math.abs(least) ? move : least), moves[0] ?? 0);
}

/** How far the lines of `before` have moved, whether by the change itself or by a scroll the browser cut short at the new end of the list. */
export function movedSince(view: Element, before: Place): number {
  if (before.size === 0) return 0;
  const { top } = view.getBoundingClientRect();
  return leastMove(linesOf(view).flatMap(([name, line]) => {
    const at = before.get(name);
    return at === undefined ? [] : [line.getBoundingClientRect().top - top - at];
  }));
}
