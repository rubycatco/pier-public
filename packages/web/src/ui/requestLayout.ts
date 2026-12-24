/**
 * What stays in view while a request scrolls. A request is as tall as what it says and scrolls only where the window is
 * short, such as above a phone's keyboard, so what may stick to its edges is settled by the real heights: never more
 * than half of what scrolls, or nothing would be left to read or to type in.
 */
import { useLayoutEffect, type RefObject } from "react";

const SEND_ROW = "[data-question-actions]:has([data-question-send])";

/** What `from` scrolls in: itself, or the nearest around it. */
export function scrollerOf(from: HTMLElement | null | undefined): HTMLElement | null {
  let scroller = from ?? null;
  while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  return scroller;
}

/** The keyboard can resize a reply's scroll area without changing the visual viewport relative to the window. */
export function observeReplyLayout(card: HTMLElement | null, fit: (card: HTMLElement, view: HTMLElement) => void) {
  const scroller = scrollerOf(card?.parentElement);
  if (!card || !scroller) return;
  const view = scroller;
  const measure = () => fit(card, view);
  measure();
  const observer = new ResizeObserver(measure);
  // What scrolls can grow while its view cannot.
  for (const each of new Set([view, card, ...view.children])) observer.observe(each);
  return () => observer.disconnect();
}

/** Brings the field being written in into view, and with it the row that sends where both fit. */
function showReply(view: HTMLElement) {
  const field = document.activeElement;
  const card = field instanceof HTMLInputElement ? field.closest("[data-question-card]") : null;
  if (!field || !card || !view.contains(field)) return;
  const row = card.querySelector<HTMLElement>(SEND_ROW);
  if (row && !row.hasAttribute("data-in-view")) {
    const room = view.clientHeight - (parseFloat(view.style.scrollPaddingTop) || 0);
    if (row.getBoundingClientRect().bottom - field.getBoundingClientRect().top + 8 <= room) row.scrollIntoView({ block: "nearest" });
  }
  field.scrollIntoView({ block: "nearest" });
}

/** More room than this left empty under a short question looks like something is missing. */
const MOST_EMPTY = 96;

/**
 * Of the questions that take turns in one place, the one shown takes the height of the others as well, so the button
 * under them stays under the finger. One far taller, such as six long options after a yes or no, is left out.
 * The questions keep their own heights in that place (`items-start`), or measuring one would read what was set here.
 */
function keepSendStill(card: HTMLElement) {
  const place = card.querySelector<HTMLElement>("[data-questions]");
  const heights = [...(place?.children ?? [])].map((each) => ({ height: each.getBoundingClientRect().height, shown: !each.classList.contains("invisible") }));
  const own = heights.find(({ shown }) => shown)?.height ?? 0;
  const kept = heights.every(({ shown }) => shown) ? 0 : Math.max(...heights.map(({ height }) => height).filter((height) => height <= own + MOST_EMPTY));
  if (place) place.style.minHeight = kept > own ? `${kept}px` : "";
}

/**
 * Lets nothing that sticks in a card of questions cover what it is about: the row that sends, and the answers under a
 * question's details, stay in view only while they leave half of what scrolls to read in. The field of "Other…" is
 * brought above that row as it opens, as the row wraps, and once the software keyboard is up.
 */
export function fitQuestions(card: HTMLElement, view: HTMLElement) {
  keepSendStill(card);
  const row = card.querySelector<HTMLElement>(SEND_ROW);
  const sending = row && row.offsetHeight <= view.clientHeight / 2 ? row.offsetHeight : 0;
  row?.toggleAttribute("data-in-view", sending > 0);
  card.style.setProperty("--send-height", `${sending}px`);
  for (const answers of card.querySelectorAll<HTMLElement>("[data-answers-under-details]")) {
    answers.toggleAttribute("data-in-view", answers.offsetHeight <= (view.clientHeight - sending) / 2);
  }
  showReply(view);
}

/** The heading `usePinnedRequest` keeps in view. Give it the padding of what scrolls as its own, and `data-in-view:-top-…` the same. */
export const PINNED_HEADING = "z-1 bg-inherit data-in-view:sticky";

const tallest = (elements: Iterable<HTMLElement>): number => Math.max(0, ...Array.from(elements, (each) => each.offsetHeight));

/**
 * Keeps a request's heading and the buttons that answer it (`data-request-actions`) in view while its text scrolls. The
 * buttons come first: the heading stays only while both leave half of the view. A new `request` is measured afresh.
 * Several requests can scroll in one view (T-1155): each heading and row of buttons sticks only within its own card, so
 * each has that half to itself. A heading above them all, the Task's title on its page, goes with the tallest row.
 */
export function usePinnedRequest(heading: RefObject<HTMLElement | null>, enabled: boolean, request: string | null) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const head = heading.current;
    const card = head?.closest<HTMLElement>("[data-request-card]");
    let rows: HTMLElement[] = [];
    let scroller: HTMLElement | undefined;
    const stop = observeReplyLayout(head, (top, view) => {
      scroller = view;
      const half = view.scrollHeight > view.clientHeight ? view.clientHeight / 2 : 0;
      const about = card ?? view;
      rows = [...about.querySelectorAll<HTMLElement>("[data-request-actions]")];
      for (const row of rows) row.toggleAttribute("data-in-view", row.offsetHeight <= half);
      let below = tallest(rows);
      for (const each of about.querySelectorAll<HTMLElement>(`${SEND_ROW}, [data-answers-under-details][data-in-view]`)) below += each.offsetHeight;
      top.toggleAttribute("data-in-view", top.offsetHeight + below <= half);
      // What is brought into view stops beside what sticks.
      const above = tallest(view.querySelectorAll<HTMLElement>("[data-request-heading][data-in-view]"));
      const under = tallest(view.querySelectorAll<HTMLElement>("[data-request-actions][data-in-view]"));
      view.style.scrollPaddingTop = above > 0 ? `${above}px` : "";
      view.style.scrollPaddingBottom = under > 0 ? `${under + 20}px` : "";
      showReply(view);
    });
    return () => {
      stop?.();
      head?.removeAttribute("data-in-view");
      for (const row of rows) row.removeAttribute("data-in-view");
      scroller?.style.removeProperty("scroll-padding-top");
      scroller?.style.removeProperty("scroll-padding-bottom");
    };
  }, [heading, enabled, request]);
}
