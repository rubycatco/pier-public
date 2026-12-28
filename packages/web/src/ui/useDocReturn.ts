import { useCallback, useLayoutEffect, useRef, type MouseEvent } from "react";

import type { DocIndexFilter } from "../docs/docsIndex.ts";
import { openFromDocs, returnRow, type DocVisit } from "../docs/visits.ts";
import { isPlainLeftClick } from "../routes.ts";
import { useSession } from "./session.ts";

/** Puts the reader back where they left the list, and keeps the focus in it when the row that has it leaves. */
export function useDocReturn(
  visit: DocVisit | undefined,
  filter: DocIndexFilter,
  visible: readonly string[],
  ready: boolean,
) {
  const { api } = useSession();
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLAnchorElement>());
  /** The row that had the focus as its element went. React says so before it takes the element off the page. */
  const left = useRef<string | undefined>(undefined);
  const registerRow = useCallback((ref: string, element: HTMLAnchorElement | null) => {
    if (element !== null) {
      rows.current.set(ref, element);
      return;
    }
    if (rows.current.get(ref) === document.activeElement) left.current = ref;
    rows.current.delete(ref);
  }, []);

  const pending = useRef(visit);
  useLayoutEffect(() => {
    const saved = pending.current;
    if (!ready || saved === undefined || scroller.current === null) return;
    pending.current = undefined;
    if (saved.hash !== location.hash) return;
    const element = scroller.current;
    element.scrollTop = saved.scrollTop;
    const row = rows.current.get(returnRow(saved, visible) ?? "");
    if (row !== undefined && document.activeElement === document.body) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
    }
  }, [ready, visible]);

  // The Doc just read is still unread in the list until the server's answer to that has come, which can be long after
  // the return. Its row then goes, and the browser would leave the focus on nothing (T-2291). The next row takes its
  // place on the screen as well, so nothing scrolls. Another filter shows another list: the focus does not go into it.
  const drawn = useRef({ filter, visible });
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = { filter, visible };
    const ref = left.current;
    left.current = undefined;
    if (ref === undefined || before.filter !== filter || document.activeElement !== document.body) return;
    rows.current.get(returnRow({ ref, index: before.visible.indexOf(ref) }, visible) ?? "")?.focus({ preventScroll: true });
  });

  const openDoc = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    const ref = event.currentTarget.dataset.docRow;
    const href = event.currentTarget.getAttribute("href");
    if (ref === undefined || href === null || scroller.current === null) return;
    event.preventDefault();
    openFromDocs(api, { hash: location.hash, filter, ref, index: visible.indexOf(ref), scrollTop: scroller.current.scrollTop }, href);
  };
  return { scroller, rows, registerRow, openDoc };
}
