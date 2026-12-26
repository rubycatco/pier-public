/**
 * What a long list that changes by itself needs to stay put under a reader who scrolls it (T-1916): when they are
 * scrolling, and how far its lines in view have moved. A line that comes or goes above them moves everything below it by
 * its height, and in the middle of a scroll WebKit's own scroll anchoring makes that several lines.
 */

/** A scroll has ended once no event of it came for this long: Safari before 26 does not say so itself. */
export const SETTLED_MS = 200;
/** A finger that rests on the list holds it no longer than this, since the end of a touch can go unheard. */
export const RESTING_MS = 5_000;

/** Tells when the reader begins to scroll `view`, or puts a finger on it, and when that has ended, until the returned function is called. */
export function watchScrolling(view: EventTarget, tell: (scrolling: boolean) => void): () => void {
  let scrolling = false;
  let finger = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  const end = (): void => {
    scrolling = finger = false;
    tell(false);
  };
  const forget = (): void => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  };
  const goOn = (): void => {
    forget();
    // After a long task the timer runs before the scroll events that waited for it too. They come before the next frame.
    timer = setTimeout(() => { frame = requestAnimationFrame(end); }, finger ? RESTING_MS : SETTLED_MS);
    if (scrolling) return;
    scrolling = true;
    tell(true);
  };
  const touched = (event: Event): void => {
    finger = event.type === "touchstart" || ((event as TouchEvent).touches?.length ?? 0) > 0;
    goOn();
  };
  const listening = new AbortController();
  const options = { passive: true, signal: listening.signal };
  view.addEventListener("scroll", goOn, options);
  for (const type of ["touchstart", "touchend", "touchcancel"]) view.addEventListener(type, touched, options);
  return () => {
    listening.abort();
    forget();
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
