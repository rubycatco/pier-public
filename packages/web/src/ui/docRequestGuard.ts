/**
 * What `requestGuard.ts` does for a list of requests, for those open under the lines of a Doc (T-1725). It is loaded with
 * the Doc: the guard for lists is part of the first load.
 */
import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";

import { createRequestClickGuard } from "../tasks/approval.ts";
import { createStillControls, type Edges } from "../tasks/stillControls.ts";
import { onKeyDownCapture, refuse, SENDS } from "./requestGuard.ts";
import { scrollerOf } from "./requestLayout.ts";

const PLACE = "data-under-request";

/** Calls `see` after whatever can move something in `page`: its text and what is open in it, a size, a scroll. */
function watchLayout(page: HTMLElement, see: () => void): () => void {
  const sizes = new ResizeObserver(see);
  const watch = () => {
    sizes.disconnect();
    // What is around it can move it and leave its own size as it was.
    for (let each: HTMLElement | null = page; each; each = each.parentElement) sizes.observe(each);
    for (const each of page.children) sizes.observe(each);
  };
  const parts = new MutationObserver((changes) => {
    if (changes.some(({ target }) => target === page)) watch();
    see();
  });
  parts.observe(page, { childList: true, subtree: true });
  watch();
  document.addEventListener("scroll", see, { capture: true, passive: true });
  return () => {
    sizes.disconnect();
    parts.disconnect();
    document.removeEventListener("scroll", see, { capture: true });
  };
}

/**
 * Requests that stand here and there in the text: each says in `data-under-request` what it answers. A second tap does
 * nothing whatever it lands on, as the text moves too when a request goes. A control sends only once it has stood still
 * for a moment, whatever in `page` moved it or brought it, unless the reader scrolled there (`createStillControls`).
 */
export function useRequestsInTextGuard(page: RefObject<HTMLElement | null>) {
  const [allow] = useState(createRequestClickGuard);
  const [still] = useState(createStillControls<Element>);
  const see = useCallback(() => {
    const places = page.current?.querySelectorAll(`[${PLACE}]`) ?? [];
    const scroller = places.length > 0 ? scrollerOf(page.current) : null;
    if (scroller === null) return;
    const { left, top } = scroller.getBoundingClientRect();
    const end = scroller.scrollHeight - scroller.clientHeight;
    const inPage = ([x, y, right, bottom]: Edges): Edges => {
      const [across, down] = [scroller.scrollLeft - left, scroller.scrollTop - top];
      return [x + across, y + down, right + across, bottom + down];
    };
    for (const place of places) {
      for (const control of place.querySelectorAll(SENDS)) {
        const screen = edgesOf(control);
        // In a row that sticks to the edge of the view, scrolling alone moves it in the text.
        const around = control.closest("[data-in-view]") === null ? screen : edgesOf(place);
        still.see(control, { screen, page: inPage(around), view: [left, top], end }, performance.now());
      }
    }
  }, [page, still]);
  const watched = useRef<{ readonly page: HTMLElement; stop(): void }>(undefined);
  useLayoutEffect(() => {
    const now = page.current;
    if (watched.current?.page !== (now ?? undefined)) {
      watched.current?.stop();
      watched.current = now === null ? undefined : { page: now, stop: watchLayout(now, see) };
    }
    see();
  });
  useLayoutEffect(() => () => {
    watched.current?.stop();
    watched.current = undefined;
  }, []);
  return {
    onClickCapture(event: MouseEvent) {
      // It may have moved since the last frame.
      see();
      const pressed = event.target instanceof Element ? event.target : null;
      const place = pressed?.closest(`[${PLACE}]`);
      const control = place && pressed?.closest(SENDS);
      if (!allow(place?.getAttribute(PLACE) ?? "", event, true) ||
          (control && event.detail !== 0 && !still.maySend(control, event.timeStamp))) refuse(event);
    },
    onKeyDownCapture,
  };
}

function edgesOf(element: Element): Edges {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return [left, top, right, bottom];
}
