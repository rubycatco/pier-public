/**
 * What stays in view while a request scrolls. A request is as tall as what it says and scrolls only where the window is
 * short, such as above a phone's keyboard, so what may stick to its edges is settled by the real heights: never more
 * than half of what scrolls, or nothing would be left to read or to type in.
 */
import { useLayoutEffect, type RefObject } from "react";

import { scrollItself, showItself } from "./pageScroll.ts";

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

/** What is asked, in the title face. */
const QUESTION = "[data-question-title], .ask-note > p:first-child > b:first-child";
/** The paper above and below what stays at the bottom. */
const PAPER = 20;

/**
 * Where a reply stands while it is written (T-1970). Like the buttons it takes the place of, it stays in view under the
 * request's text, as long as the whole question shows above it: nothing has to scroll for it then. Where the window is too
 * short for both, as over a phone's keyboard, or other requests scroll with it (`alone`), the reply comes into view whole
 * and the question leaves it whole, with room added under the reply if need be, rather than be cut in half. Once there is
 * room again, or the reply is gone, the text is back where it was, unless the reader has scrolled it. Elsewhere than
 * above a Task's messages (`pinned`) the reply only comes into view.
 */
export function keepReply(reply: HTMLElement | null, { pinned, alone }: { readonly pinned: boolean; readonly alone: boolean }) {
  let opening = true;
  let moved: { readonly view: HTMLElement; readonly from: number; readonly to: number } | undefined;
  /** Where the text was, as long as it still stands where the reply put it, or at the end where that is now out of reach. */
  const before = (): number | undefined => {
    if (!moved) return undefined;
    const { view, from, to } = moved;
    return Math.abs(view.scrollTop - Math.min(to, view.scrollHeight - view.clientHeight)) <= 1 ? from : undefined;
  };
  const moveBack = (): boolean => {
    const from = before();
    if (moved && from !== undefined) scrollItself(moved.view, from);
    moved = undefined;
    return from !== undefined;
  };
  const stop = observeReplyLayout(reply, (form, view) => {
    const question = pinned ? form.closest("[data-request-card]")?.querySelector(QUESTION) : undefined;
    const top = view.getBoundingClientRect().top + view.clientTop;
    const end = question ? question.getBoundingClientRect().bottom - top + view.scrollTop : view.clientHeight / 2;
    if (pinned && alone && end + form.offsetHeight + PAPER <= view.clientHeight) {
      form.style.marginBottom = "";
      form.toggleAttribute("data-in-view", view.scrollHeight > view.clientHeight);
      // Opened over a question scrolled halfway out, it brings that back.
      if ((moveBack() || opening) && question && view.scrollTop > 0 && view.scrollTop < end) scrollItself(view, 0);
      opening = false;
      return;
    }
    opening = false;
    form.removeAttribute("data-in-view");
    const field = document.activeElement;
    if (!form.contains(field)) return;
    const from = before() ?? view.scrollTop;
    form.style.marginBottom = "";
    // The heading goes too, and with it the room kept for it.
    view.style.scrollPaddingTop = "";
    const whole = form.offsetHeight <= view.clientHeight;
    showItself(whole ? form : field);
    const cut = question?.getBoundingClientRect();
    if (whole && cut && cut.top < top - 1 && cut.bottom > top + 1) {
      const to = Math.ceil(view.scrollTop + cut.bottom - top);
      form.style.marginBottom = `${Math.max(0, to - (view.scrollHeight - view.clientHeight))}px`;
      scrollItself(view, to);
    }
    if (pinned) moved = { view, from, to: view.scrollTop };
  });
  return () => {
    stop?.();
    moveBack();
  };
}

/** Brings the field being written in into view, and with it the row that sends where both fit. */
function showReply(view: HTMLElement) {
  const field = document.activeElement;
  const card = field instanceof HTMLInputElement ? field.closest("[data-question-card]") : null;
  if (!field || !card || !view.contains(field)) return;
  const row = card.querySelector<HTMLElement>(SEND_ROW);
  if (row && !row.hasAttribute("data-in-view")) {
    const room = view.clientHeight - (parseFloat(view.style.scrollPaddingTop) || 0);
    if (row.getBoundingClientRect().bottom - field.getBoundingClientRect().top + 8 <= room) showItself(row);
  }
  showItself(field);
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

/**
 * How much of its column, the side pane or the page, what a Task asks may take and still open whole (T-2051). The messages
 * then keep about a third of what the two share. Of 60 requests asked in a day and a half, 50 fit in a pane 829px wide and
 * 833px high: the tallest of them takes 452px, the next 501px.
 */
const MOST_OF_COLUMN = 0.56;

/** Whether `card`, or with `beside` all the requests above a Task's messages, open, is too tall to leave those room. */
export function crowdsMessages(card: HTMLElement, { beside }: { readonly beside: boolean }): boolean {
  const column = card.closest("[data-side-pane], main");
  const cards = (beside && card.closest("[data-task-requests]")?.querySelectorAll<HTMLElement>("[data-request-card]")) || [card];
  // By what each holds: the column may have cut it short.
  const height = [...cards].reduce((sum, each) => sum + each.scrollHeight + each.offsetHeight - each.clientHeight, 0);
  return column !== null && height > column.clientHeight * MOST_OF_COLUMN;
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
      // A reply takes the place of the buttons. Where it does not stay in view, neither does the heading (`keepReply`).
      const reply = about.querySelector<HTMLElement>("[data-request-reply]");
      let below = reply === null ? tallest(rows) : reply.hasAttribute("data-in-view") ? reply.offsetHeight : Infinity;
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
