import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { scrollItself } from "./pageScroll.ts";

/** WebKit can reset a list that comes back from `display: none` a frame or two after it shows again. */
const SETTLE_FRAMES = 3;

/**
 * Puts the scroll lists inside the element given the returned ref back where they stood after it was hidden (T-579).
 *
 * Below `lg` an open side pane hides the page beneath it with `display: none`, and WebKit sets every
 * scroll list inside back to the top. The lists' positions are noted from their scroll events while
 * it is on screen, and restored once `hidden` turns false again: before paint, then over the next
 * few frames, during which the reset's own scroll events are not noted.
 */
export function useKeepScroll(hidden: boolean, destination?: string): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const tops = useRef(new Map<Element, number>());
  const paused = useRef(false);

  useEffect(() => {
    if (element === null) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (paused.current || !(target instanceof Element) || element.getClientRects().length === 0) return;
      // Lists of pages left since are dropped here, so the map never holds on to detached pages.
      for (const noted of tops.current.keys()) if (!noted.isConnected) tops.current.delete(noted);
      tops.current.set(target, target.scrollTop);
    };
    element.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => element.removeEventListener("scroll", onScroll, { capture: true });
  }, [element]);

  // An explicit jump, such as a computer panel opening its filtered list, takes priority over restoration.
  useLayoutEffect(() => {
    tops.current.clear();
    paused.current = false;
  }, [destination]);

  useLayoutEffect(() => {
    if (hidden) {
      // Only below `lg`, where the pane really hides the page; beside it, the person may scroll on.
      paused.current = element !== null && element.getClientRects().length === 0;
      return;
    }
    if (!paused.current) return;
    const restore = () => {
      for (const [target, top] of tops.current) {
        if (!target.isConnected) tops.current.delete(target);
        else if (target.scrollTop !== top) scrollItself(target, top);
      }
    };
    restore();
    let left = SETTLE_FRAMES;
    let frame = 0;
    const next = () => {
      restore();
      left -= 1;
      if (left > 0) frame = requestAnimationFrame(next);
      else paused.current = false;
    };
    frame = requestAnimationFrame(next);
    return () => {
      cancelAnimationFrame(frame);
      paused.current = false;
    };
  }, [hidden, element, destination]);

  return setElement;
}
