import { useLayoutEffect, useRef, useState } from "react";

import { Icon, ICON_BUTTON_SM } from "@pier/design/bits";

const owners = new WeakMap<Element, Set<() => void>>();

/** A jump or a cursor crossing a fold must expose its destination before measuring it. */
export function revealFold(element: Element) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    for (const open of owners.get(node) ?? []) open();
  }
}

/** Hides `targets`, until the function returned is called or one of them has to be seen, which also calls `onReveal`. */
export function foldAway(targets: readonly HTMLElement[], onReveal: () => void): () => void {
  const release = () => {
    for (const el of targets) {
      const set = owners.get(el);
      set?.delete(reveal);
      if (!set?.size) delete el.dataset.docFolded;
    }
  };
  const reveal = () => {
    release();
    onReveal();
  };
  for (const el of targets) {
    const set = owners.get(el) ?? new Set();
    set.add(reveal);
    owners.set(el, set);
    el.dataset.docFolded = "";
  }
  return release;
}

function targetsOf(anchor: HTMLElement): HTMLElement[] {
  const list = anchor.tagName === "LI";
  if (list && anchor.parentElement?.querySelector(":scope > li[data-doc-block]") !== anchor) return [];
  const targets = list ? [...anchor.querySelectorAll<HTMLElement>(":scope > ol,:scope > ul")] : [];
  for (let el = anchor.nextElementSibling; el instanceof HTMLElement; el = el.nextElementSibling) {
    if (el.hasAttribute("data-doc-heading") && el.tagName <= anchor.tagName) break;
    if (!el.hasAttribute("data-doc-source")) targets.push(el);
  }
  return targets;
}

/** Keep the heading or the first list item visible. The source and undo history stay untouched. */
export function DocFold({ label, scope }: { readonly label: string; readonly scope: object }) {
  const handle = useRef<HTMLSpanElement>(null);
  const [available, setAvailable] = useState(false);
  const [closed, setClosed] = useState(false);
  useLayoutEffect(() => {
    const anchor = handle.current?.parentElement;
    if (!anchor) return;
    const targets = targetsOf(anchor);
    setAvailable(targets.length > 0);
    if (!targets.length) return;
    anchor.dataset.docFold = "";
    const release = closed ? foldAway(targets, () => setClosed(false)) : undefined;
    return () => {
      delete anchor.dataset.docFold;
      release?.();
    };
  }, [scope, closed]);
  const title = `${closed ? "Expand" : "Collapse"} ${label}`;
  return (
    <span ref={handle} data-fold-handle={closed ? "closed" : "open"} className="absolute top-0 right-full flex max-md:translate-x-1 print:hidden">
      {available && (
        <button
          type="button"
          className={ICON_BUTTON_SM}
          aria-label={title}
          aria-expanded={!closed}
          title={title}
          onClick={() => {
            const targets = targetsOf(handle.current!.parentElement!);
            if (!closed && targets.some((el) => el.matches("[data-doc-covered]") || el.querySelector("[data-doc-covered]"))) return;
            setClosed(!closed);
          }}
        >
          <Icon name="chevronDown" className={closed ? "size-3.5 -rotate-90" : "size-3.5"} />
        </button>
      )}
    </span>
  );
}
