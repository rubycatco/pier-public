import { useCallback, useEffect, useLayoutEffect, type RefObject } from "react";

/**
 * Keeps the Task open beside the Board in sight on it: when it opens, and when the Board's size changes, as it does
 * side by side with the pane. A floating pane lies over the Board and changes nothing on it (T-512, T-1049).
 */
export function useBoardPaneScroll({
  scroller,
  cards,
  openTaskRef,
  ready,
}: {
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly cards: RefObject<Map<string, HTMLAnchorElement>>;
  readonly openTaskRef: string | undefined;
  /** Whether the open Task is drawn on the Board, so it can be found. */
  readonly ready: boolean;
}): void {
  const reveal = useCallback((): void => {
    if (openTaskRef === undefined || scroller.current === null || scroller.current.clientHeight === 0) return;
    // The whole line or card, not only its title, which is what is registered.
    cards.current.get(openTaskRef)?.closest("li")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [scroller, cards, openTaskRef]);

  useLayoutEffect(() => {
    if (ready) reveal();
  }, [ready, reveal]);

  useEffect(() => {
    const element = scroller.current;
    if (element === null || openTaskRef === undefined || !ready) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scroller, openTaskRef, ready, reveal]);
}
