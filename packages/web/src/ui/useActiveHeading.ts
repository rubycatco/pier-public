import { useEffect, type RefObject } from "react";

import { activeTocSlugFromTops, type DocOutline } from "../docs/toc.ts";

/** Marks in the contents the heading that is on screen, without touching the address. `redrawn` is what moves the headings. */
export function useActiveHeading({ wrap: wrapRef, article: articleRef, outline, pinned, quietUntil, onActive }: {
  readonly wrap: RefObject<HTMLElement | null>;
  readonly article: RefObject<HTMLElement | null>;
  readonly outline: DocOutline;
  /** The heading last jumped to: at the end of the text it stays marked though another is higher on the screen. */
  readonly pinned: RefObject<string | undefined>;
  /** When a jump is over: what scrolls before is not the reader. */
  readonly quietUntil: RefObject<number>;
  onActive(slug: string | undefined): void;
}, redrawn: readonly unknown[]): void {
  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap === null || !outline.showToc) return;

    let rafId = 0;
    const measure = (): void => {
      rafId = 0;
      if (Date.now() < quietUntil.current) return;
      const article = articleRef.current;
      if (article === null) return;
      const articleOverflow = getComputedStyle(article).overflowY;
      const articleScrolls = articleOverflow === "auto" || articleOverflow === "scroll";
      const scroller = articleScrolls ? article : wrap;
      const scrollerRect = scroller.getBoundingClientRect();
      const topTocEl = wrap.querySelector<HTMLElement>(".doc-toc-top");
      const topTocHeight =
        !articleScrolls && topTocEl !== null && getComputedStyle(topTocEl).display !== "none"
          ? topTocEl.getBoundingClientRect().height
          : 0;
      const visibleTop = scrollerRect.top + topTocHeight;
      const viewportHeight = Math.max(1, scrollerRect.height - topTocHeight);
      const atBottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;

      const tops = outline.toc.flatMap((item) => {
        const element = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(item.domId)}`) ?? null;
        return element === null || element.hasAttribute("data-doc-folded") ? [] : [{ slug: item.slug, top: element.getBoundingClientRect().top - visibleTop }];
      });

      if (atBottom && pinned.current !== undefined) {
        const pinnedTop = tops.find((entry) => entry.slug === pinned.current)?.top;
        if (pinnedTop !== undefined && pinnedTop >= -16 && pinnedTop <= viewportHeight) {
          onActive(pinned.current);
          return;
        }
      }
      pinned.current = undefined;
      onActive(activeTocSlugFromTops(tops, { thresholdPx: 56, atBottom, viewportHeight }));
    };

    const onScroll = (): void => {
      if (rafId === 0) rafId = requestAnimationFrame(measure);
    };
    wrap.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll, { passive: true });
    measure();
    return () => {
      wrap.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
      if (rafId !== 0) cancelAnimationFrame(rafId);
    };
  }, [outline, ...redrawn]);
}
