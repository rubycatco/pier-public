import { useCallback, useEffect, useRef, type RefObject } from "react";

import { isShown } from "../messages/listEnd.ts";
import { keepEnd, type EndKeeper } from "../messages/stayAtEnd.ts";
import { sawScroll, scrollItself, timesScrolled } from "./pageScroll.ts";

/**
 * Keeps the end of a scrolling list before a reader who was there while what
 * is in the list grows without a message being added (a picture loads, a
 * diagram is drawn) or while the scroll box shrinks for a software keyboard.
 * One who has scrolled away is left where they are.
 *
 * Returns a `sync` callback to invoke right after setting `scroller.scrollTop`
 * programmatically so `ResizeObserver` immediately respects the new `atEnd` state.
 */
export function useStayAtEnd(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  isAtEnd: (box: HTMLElement) => boolean,
): () => void {
  const endRef = useRef<EndKeeper | undefined>(undefined);

  const sync = useCallback((): void => {
    const box = scroller.current;
    const list = content.current;
    const end = endRef.current;
    if (box === null || list === null || end === undefined || !isShown(box)) return;
    end.resized(list.offsetHeight, box.clientHeight);
    end.scrolled(list.offsetHeight, isAtEnd(box), box.clientHeight);
  }, [scroller, content, isAtEnd]);

  useEffect(() => {
    const box = scroller.current;
    const list = content.current;
    if (box === null || list === null) return;
    const end = keepEnd(list.offsetHeight, isAtEnd(box), box.clientHeight);
    endRef.current = end;
    // A hidden list has no height, which by the numbers is being at its end: it says nothing of its reader.
    sawScroll(box, false);
    let times = timesScrolled(box);
    const onScroll = (): void => {
      sawScroll(box, true);
      times = timesScrolled(box);
      if (isShown(box)) end.scrolled(list.offsetHeight, isAtEnd(box), box.clientHeight);
    };
    // WebKit lays a size container out once before what was just put into it has any size, such as code that is coloured.
    // The list is shorter for that moment, which pulls it up from its end, and has its old height before anyone is told.
    const replaced = new MutationObserver(() => {
      if (!isShown(box)) return;
      sawScroll(box, false);
      const before = times;
      times = timesScrolled(box);
      if (times !== before && end.pulled(list.offsetHeight, isAtEnd(box), box.clientHeight)) scrollItself(box, box.scrollHeight);
    });
    // Called after the new height is laid out and before it is painted: the reader never sees the gap.
    const observer = new ResizeObserver(() => {
      if (end.resized(list.offsetHeight, box.clientHeight) && isShown(box)) scrollItself(box, box.scrollHeight);
    });
    box.addEventListener("scroll", onScroll, { passive: true });
    observer.observe(list);
    observer.observe(box);
    replaced.observe(list, { childList: true, subtree: true });
    return () => {
      endRef.current = undefined;
      box.removeEventListener("scroll", onScroll);
      observer.disconnect();
      replaced.disconnect();
    };
  }, [scroller, content, isAtEnd]);

  return sync;
}
