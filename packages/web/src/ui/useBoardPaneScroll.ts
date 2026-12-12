import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { scrollLeftRevealing } from "../tasks/boardScroll.ts";

/**
 * Keeps the column of the Task open beside the Board whole on screen, also once the side pane has settled its width,
 * and puts the Board back where it stood when the pane closes, unless the person scrolled it sideways or opened
 * another Task meanwhile.
 */
export function useBoardPaneScroll({
  scroller,
  cards,
  openTaskRef,
  ready,
  lastScrollLeft,
}: {
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly cards: RefObject<Map<string, HTMLAnchorElement>>;
  readonly openTaskRef: string | undefined;
  /** Whether the columns are drawn, so the open card can be found. */
  readonly ready: boolean;
  /** The Board's horizontal scroll as last seen by its scroll events, before a closing pane widened it. */
  lastScrollLeft(): number;
}): void {
  /** Where the Board stood before the pane opened, the Task it opened for (undefined once another was opened), and where revealing left it. */
  const opened = useRef<{ from: number; ref: string | undefined; revealed: number } | null>(null);

  const reveal = useCallback((): void => {
    const element = scroller.current;
    const card = openTaskRef === undefined ? undefined : cards.current.get(openTaskRef);
    const column = card?.closest("section");
    if (element === null || element.clientHeight === 0 || card === undefined || column == null) return;
    const columnBox = column.getBoundingClientRect();
    element.scrollLeft = scrollLeftRevealing({
      scrollLeft: element.scrollLeft,
      width: element.clientWidth,
      inset: Number.parseFloat(getComputedStyle(element).paddingLeft) || 0,
      columnLeft: columnBox.left - element.getBoundingClientRect().left,
      columnWidth: columnBox.width,
    });
    card.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (opened.current !== null) opened.current.revealed = element.scrollLeft;
  }, [scroller, cards, openTaskRef]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null || !ready) return;
    if (openTaskRef === undefined) {
      const was = opened.current;
      opened.current = null;
      if (was !== null && was.ref !== undefined && Math.abs(lastScrollLeft() - was.revealed) <= 1) element.scrollLeft = was.from;
      return;
    }
    if (opened.current === null) opened.current = { from: element.scrollLeft, ref: openTaskRef, revealed: element.scrollLeft };
    else if (opened.current.ref !== openTaskRef) opened.current.ref = undefined;
    reveal();
  }, [scroller, openTaskRef, ready, reveal, lastScrollLeft]);

  // The pane may settle its width after it opens: reveal again unless the person has scrolled since.
  useEffect(() => {
    const element = scroller.current;
    if (element === null || openTaskRef === undefined || !ready) return;
    const observer = new ResizeObserver(() => {
      if (opened.current !== null && Math.abs(element.scrollLeft - opened.current.revealed) <= 1) reveal();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scroller, openTaskRef, ready, reveal]);
}
