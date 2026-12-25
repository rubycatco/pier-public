/**
 * The page's own scrolling, such as following a new message. Afterwards nothing tells it from the reader's, and a button
 * it moved is not where they aimed (`useRequestsGuard`): whatever scrolls a view without the reader does it through here.
 */

const times = new WeakMap<Element, number>();

/** How often the page has moved what is in `view`. */
export const timesScrolled = (view: Element): number => times.get(view) ?? 0;

/** Where each view was last seen, when the reader last scrolled it, and whether the event of that is still to come. */
const seen = new WeakMap<Element, { readonly top: number; readonly at: number; readonly due: boolean }>();

/** The events of one scroll come closer together than this, and the first of them this soon after the wheel. */
const SCROLLING_MS = 100;

/**
 * To be told where `view` stands on each of its scroll events, and after each change of the layout. The browser scrolls
 * too, to hold its place while something above changes (scroll anchoring, `overflow-anchor`): that is there at once, with
 * no event yet, and counts as the page's own. The reader's scrolling can also be there before its event, but then it is
 * still going on: they have just turned the wheel (`turnedWheel`), or others came just before it, and it has not ended
 * (`endedScroll`).
 */
export function sawScroll(view: Element, inItsEvent: boolean): void {
  const before = seen.get(view), top = view.scrollTop, now = performance.now();
  if (before === undefined) return void seen.set(view, { top, at: -Infinity, due: false });
  const moved = top !== before.top;
  if (inItsEvent) {
    // Otherwise it is the event of what the browser did, or of a scroll sideways, and says nothing of the reader.
    if (moved || before.due) seen.set(view, { top, at: now, due: false });
  } else if (moved) {
    const due = now - before.at < SCROLLING_MS;
    if (!due) times.set(view, timesScrolled(view) + 1);
    seen.set(view, { top, at: before.at, due });
  }
}

/**
 * To be told of the wheel. It is about to scroll the nearest view around what is under it, unless that is at its end.
 * Whether one further out scrolls then is not known before its own event: taken for the reader's too early, a shift by
 * the browser would let a press through.
 */
export function turnedWheel({ target, deltaX, deltaY, ctrlKey }: WheelEvent): void {
  // Sideways, or to zoom.
  if (Math.abs(deltaY) <= Math.abs(deltaX) || ctrlKey) return;
  for (let each = target instanceof Element ? target : null; each; each = each.parentElement) {
    const { scrollTop: top, scrollHeight, clientHeight } = each;
    if (scrollHeight <= clientHeight || !/auto|scroll/.test(getComputedStyle(each).overflowY)) continue;
    const before = seen.get(each), left = deltaY < 0 ? top : scrollHeight - clientHeight - top;
    // It may be at its end only now, having scrolled before this came.
    if (before !== undefined && (left >= 1 || top !== before.top)) seen.set(each, { ...before, at: performance.now() });
    return;
  }
}

/** To be told when a scroll has ended: what moves that view next is not the reader still going on. */
export function endedScroll({ target }: Event): void {
  const before = target instanceof Element ? seen.get(target) : undefined;
  if (before !== undefined) seen.set(target as Element, { ...before, at: -Infinity });
}

function noting(from: Element, scroll: () => void): void {
  const tops = new Map<Element, number>();
  for (let each: Element | null = from; each; each = each.parentElement) tops.set(each, each.scrollTop);
  scroll();
  for (const [view, top] of tops) if (view.scrollTop !== top) times.set(view, timesScrolled(view) + 1);
}

export const scrollItself = (view: Element, top: number): void => noting(view, () => { view.scrollTop = top; });

export function showItself(element: Element | null | undefined): void {
  if (element) noting(element, () => element.scrollIntoView({ block: "nearest" }));
}

/** No browser glides for longer; Safari before 26 does not say when it has ended. */
const GLIDE_MS = 1_000;

/** Brings it to the middle of the view, slowly enough to be followed. */
export function glideItself(element: Element): void {
  // On the window, to have counted before `useRequestsGuard` looks. Another pane may be scrolled by the reader meanwhile.
  window.addEventListener("scroll", ({ target }) => {
    if (target instanceof Element && target.contains(element)) times.set(target, timesScrolled(target) + 1);
  }, { capture: true, passive: true, signal: AbortSignal.timeout(GLIDE_MS) });
  element.scrollIntoView({ block: "center", behavior: "smooth" });
}
