import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from "react";

import { cameJustNow, createMovedCards, createRequestClickGuard } from "../tasks/approval.ts";

export const SENDS = "[data-send-decision], [data-waiting-option], [data-question-option], [data-question-send], [data-request-option]";

/** A fast tap on Continue reply or a navigation button cannot send anything. */
const sendsAt = ({ target }: MouseEvent): boolean => target instanceof Element && target.closest(SENDS) !== null;

export function refuse(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

export function onKeyDownCapture(event: KeyboardEvent): void {
  if (event.repeat && event.key === "Enter" && event.target instanceof HTMLButtonElement) event.preventDefault();
}

/**
 * Capture before any reply button, including a preset or the next card's button under the pointer. `key` says what the
 * buttons answer now: a second tap meant for the one before does nothing. `cameByItself` names a request the reader did
 * not choose: it can come long after their last tap, when the one before is answered slowly or ends elsewhere, so
 * nothing sends for a moment once another has come.
 */
export function useRequestGuard(key: string, cameByItself?: string | null) {
  const [allow] = useState(createRequestClickGuard);
  const came = useRef<{ readonly request: string | null | undefined; readonly at?: number }>(undefined);
  useLayoutEffect(() => {
    const before = came.current;
    if (before !== undefined && before.request === cameByItself) return;
    came.current = { request: cameByItself, ...(before !== undefined && cameByItself != null ? { at: performance.now() } : {}) };
  }, [cameByItself]);
  return {
    onClickCapture(event: MouseEvent) {
      const sends = sendsAt(event);
      if (!allow(key, event, sends) || (sends && event.detail !== 0 && cameJustNow(came.current?.at, event.timeStamp))) refuse(event);
    },
    onKeyDownCapture,
  };
}

const CARD = "data-request-card";

/**
 * The same for a list of requests, which stays while its cards come and go: each card, a child of it, says in
 * `data-request-card` what its buttons answer now. A card that has just moved sends nothing either (`createMovedCards`),
 * nor one that has just taken the place of another.
 * In a `timeline` every row and every scroll moves a card, so there one has moved only when another card went away.
 */
export function useRequestListGuard(list: RefObject<HTMLElement | null>, { timeline = false }: { readonly timeline?: boolean } = {}) {
  const [allow] = useState(createRequestClickGuard);
  const [moved] = useState(createMovedCards<Element>);
  const watch = useRef<{ readonly observer?: ResizeObserver; readonly cards: ReadonlyMap<Element, string | null> }>(undefined);
  // A card moves as cards come and go, and as one above it grows or folds. Each is seen before it is painted.
  useLayoutEffect(() => {
    const box = list.current;
    if (box === null) {
      // The list went with its last card. What comes later takes the place of none.
      watch.current?.observer?.disconnect();
      watch.current = undefined;
      return;
    }
    const cards = new Map([...box.children].filter((child) => child.hasAttribute(CARD)).map((card) => [card, card.getAttribute(CARD)]));
    const { cards: watched, observer: watching } = watch.current ?? {};
    const oneLeft = watched !== undefined && [...watched.keys()].some((card) => !cards.has(card));
    const see = () => {
      const top = box.getBoundingClientRect().top - box.scrollTop;
      for (const card of cards.keys()) moved.see(card, card.getBoundingClientRect().top - top, performance.now());
    };
    if (!timeline && cards.size > 0) see();
    for (const [card, request] of cards) {
      const known = watched?.has(card) === true;
      if (known ? watched.get(card) !== request || (timeline && oneLeft) : oneLeft) moved.move(card, performance.now());
    }
    if (timeline || (watched?.size === cards.size && !oneLeft)) {
      watch.current = { ...(watching ? { observer: watching } : {}), cards };
      return;
    }
    watching?.disconnect();
    const observer = new ResizeObserver(see);
    if (cards.size > 0) for (const each of [box, ...cards.keys()]) observer.observe(each);
    watch.current = { observer, cards };
  });
  useLayoutEffect(() => () => {
    watch.current?.observer?.disconnect();
    watch.current = undefined;
  }, []);
  return {
    onClickCapture(event: MouseEvent) {
      const card = event.target instanceof Element ? event.target.closest(`[${CARD}]`) : null;
      const sends = sendsAt(event);
      if (!allow(card?.getAttribute(CARD) ?? "", event, sends) ||
          (sends && event.detail !== 0 && card !== null && moved.justMoved(card, event.timeStamp))) refuse(event);
    },
    onKeyDownCapture,
  };
}
