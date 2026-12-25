import { useCallback, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from "react";

import { cameJustNow, createRequestClickGuard } from "../tasks/approval.ts";
import { createStillControls, type ControlPlace, type ViewPlace } from "../tasks/stillControls.ts";
import { endedScroll, sawScroll, timesScrolled, turnedWheel } from "./pageScroll.ts";

const SENDS = "[data-send-decision], [data-waiting-option], [data-question-option], [data-question-send], [data-request-option]";

/** A fast tap on Continue reply or a navigation button cannot send anything. */
const sendsAt = ({ target }: MouseEvent): boolean => target instanceof Element && target.closest(SENDS) !== null;

function refuse(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function onKeyDownCapture(event: KeyboardEvent): void {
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

/** One request among others, which says here what its buttons answer now. */
const CARDS = ["data-request-card", "data-under-request"] as const;
const CARD = CARDS.map((name) => `[${name}]`).join();

function requestAt(element: Element | null | undefined): string {
  const card = element?.closest(CARD);
  return CARDS.map((name) => card?.getAttribute(name)).find((request) => request != null) ?? "";
}

function placeOf(control: Element, laidOut: boolean): ControlPlace {
  const { left, top, right, bottom } = control.getBoundingClientRect();
  let sticks = false;
  const views: ViewPlace[] = [];
  for (let each = control.parentElement; each; each = each.parentElement) {
    const { overflowY, position } = getComputedStyle(each);
    sticks ||= position === "sticky";
    if (!/auto|scroll/.test(overflowY)) continue;
    if (laidOut) sawScroll(each, false);
    views.push({ left: each.scrollLeft, top: each.scrollTop, end: each.scrollHeight - each.clientHeight, itself: timesScrolled(each) });
  }
  return { request: requestAt(control), screen: [left, top, right, bottom], sticks, views };
}

/** On a request, or on a part of it: how often the reader has changed something there. */
const CHANGES = "data-reader-changes";

/**
 * That count, and what adds to it. To be called where the reader opens a part of a request, or answers in it, so that
 * the count and the change are drawn at once: what moves in the request then is their doing. What another window or an
 * answer given elsewhere changes there is not.
 */
export const useReaderChanges = (): [number, () => void] => useReducer((times: number) => times + 1, 0);

/**
 * Calls `see` after whatever can move a control in `root`: what is in it, a size, a scroll. A move seen only at the press
 * would hold a control that has long stood still.
 */
function watchLayout(root: HTMLElement, see: () => void): () => void {
  const around: Node[] = [];
  for (let each: HTMLElement | null = root; each; each = each.parentElement) around.push(each);
  const sizes = new ResizeObserver(see);
  const watch = () => {
    sizes.disconnect();
    const within = new Set(around as HTMLElement[]);
    for (const control of root.querySelectorAll(SENDS)) {
      for (let each = control.parentElement; each && !within.has(each); each = each.parentElement) within.add(each);
    }
    // What stands beside a control, or beside what it is in, can move it and leave the size of all around as it was.
    for (const each of within) for (const part of each.children) sizes.observe(part);
  };
  const parts = new MutationObserver((changes) => {
    if (changes.some(({ type, target }) => type === "childList" && (around.includes(target) || (target as Element).closest(CARD)))) watch();
    see();
  });
  for (const each of around) parts.observe(each, each === root ? { childList: true, subtree: true, attributeFilter: [CHANGES] } : { childList: true });
  watch();
  const watching = new AbortController();
  // Each in a function of its own: of one given twice the browser keeps one, and the first list to go would take it along.
  const listen = <Type extends "scroll" | "scrollend" | "wheel">(type: Type, told: (event: DocumentEventMap[Type]) => void) =>
    document.addEventListener(type, (event) => told(event), { capture: true, passive: true, signal: watching.signal });
  listen("scroll", ({ target }) => {
    if (target instanceof Element) sawScroll(target, true);
    see();
  });
  listen("scrollend", endedScroll);
  listen("wheel", turnedWheel);
  return () => {
    sizes.disconnect();
    parts.disconnect();
    watching.abort();
  };
}

/**
 * The same around several requests: a list whose cards come and go, the messages of a conversation, or the text of a
 * Doc. A control in it sends only once it has stood still for a moment, whatever moved it or brought it, unless the
 * reader did, by scrolling or in its request (`useReaderChanges`). With `everyTap` a second tap does nothing whatever it
 * lands on.
 */
export function useRequestsGuard(root: RefObject<HTMLElement | null>, { everyTap = false }: { readonly everyTap?: boolean } = {}) {
  const [allow] = useState(createRequestClickGuard);
  const [still] = useState(createStillControls<Element>);
  const watched = useRef<{ readonly root: HTMLElement; stop(): void }>(undefined);
  const [parts] = useState(() => new WeakMap<Element, { readonly request: string; readonly times: string | null }>());
  const see = useCallback((first = false, laidOut = true) => {
    const now = performance.now();
    const changed = new Set<Element | null>();
    for (const part of root.current?.querySelectorAll(`[${CHANGES}]`) ?? []) {
      const [before, request, times] = [parts.get(part), requestAt(part), part.getAttribute(CHANGES)];
      if (before?.request === request && before.times !== times) changed.add(part.closest(CARD));
      parts.set(part, { request, times });
    }
    for (const control of root.current?.querySelectorAll(SENDS) ?? []) {
      still.see(control, placeOf(control, laidOut), now, first || changed.has(control.closest(CARD)));
    }
  }, [root, still, parts]);
  useLayoutEffect(() => {
    const now = root.current;
    // What it opened with has not come under the finger.
    const first = watched.current?.root !== (now ?? undefined);
    if (first) {
      watched.current?.stop();
      watched.current = now === null ? undefined : { root: now, stop: watchLayout(now, () => see()) };
    }
    see(first);
  });
  useLayoutEffect(() => () => {
    watched.current?.stop();
    watched.current = undefined;
  }, []);
  return {
    onClickCapture(event: MouseEvent) {
      // It may have moved since the last frame, also by the reader, whose scroll event is still to come.
      see(false, false);
      const target = event.target instanceof Element ? event.target : null;
      const control = target?.closest(SENDS) ?? null;
      if (!allow(requestAt(target), event, everyTap || control !== null) ||
          (control !== null && event.detail !== 0 && !still.maySend(control, event.timeStamp))) refuse(event);
    },
    onKeyDownCapture,
  };
}
