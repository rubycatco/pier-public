import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Keeps the Task open beside the Board in sight on it: when it opens, and when the Board's size changes, as it does
 * side by side with the pane. A floating pane lies over the Board and changes nothing on it (T-512, T-1049).
 *
 * Opened from its address, the Board can first draw what the browser kept, and its lists then come one by one
 * (`kept/kept.ts`). Each can put lines above the Task or move it to another group, so it is brought back into sight
 * every time, until all of them are drawn or the reader scrolls (T-2199).
 *
 * Returns what to call whenever the lines were drawn anew. The data can come well before that: the Overview holds its
 * lines still for a moment after any scroll, this one's too (`StillWhileScrolled`).
 */
export function useBoardPaneScroll({
  scroller,
  cards,
  openTaskRef,
  ready,
  listsToCome,
}: {
  readonly scroller: RefObject<HTMLDivElement | null>;
  readonly cards: RefObject<Map<string, HTMLAnchorElement>>;
  readonly openTaskRef: string | undefined;
  /** Whether the open Task is drawn on the Board, so it can be found. */
  readonly ready: boolean;
  /** Whether the server has yet to answer for any of the lists the Board is drawn from. */
  readonly listsToCome: boolean;
}): () => void {
  /** Where the page last left the Board, for as long as it follows the Task. Anywhere else, the reader scrolled. */
  const following = useRef<{ top: number }>(undefined);

  const reveal = useCallback((): void => {
    const view = scroller.current;
    if (openTaskRef === undefined || view === null || view.clientHeight === 0) return;
    // The whole line or card, not only its title, which is what is registered.
    cards.current.get(openTaskRef)?.closest("li")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (following.current) following.current.top = view.scrollTop;
  }, [scroller, cards, openTaskRef]);

  const follow = useEffectEvent(() => {
    following.current = openTaskRef !== undefined && listsToCome ? { top: scroller.current?.scrollTop ?? 0 } : undefined;
  });

  useLayoutEffect(() => {
    if (!ready) return;
    follow();
    reveal();
  }, [ready, reveal]);

  useEffect(() => {
    const element = scroller.current;
    if (element === null || openTaskRef === undefined || !ready) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(element);
    const scrolled = (): void => {
      if (following.current && Math.abs(element.scrollTop - following.current.top) > 1) following.current = undefined;
    };
    element.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", scrolled);
    };
  }, [scroller, openTaskRef, ready, reveal]);

  return () => {
    if (following.current === undefined) return;
    reveal();
    if (!listsToCome) following.current = undefined;
  };
}
