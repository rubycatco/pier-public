import { useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";

import type { DocIndexFilter } from "../docs/docsIndex.ts";
import { openFromDocs, returnRow, type DocVisit } from "../docs/visits.ts";
import { isPlainLeftClick } from "../routes.ts";
import { useSession } from "./session.ts";

export function useDocReturn(
  visit: DocVisit | undefined,
  filter: DocIndexFilter,
  visible: readonly string[],
  rows: RefObject<Map<string, HTMLAnchorElement>>,
  ready: boolean,
) {
  const { api } = useSession();
  const scroller = useRef<HTMLDivElement>(null);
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
  }, [ready, rows, visible]);

  const openDoc = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    const ref = event.currentTarget.dataset.docRow;
    const href = event.currentTarget.getAttribute("href");
    if (ref === undefined || href === null || scroller.current === null) return;
    event.preventDefault();
    openFromDocs(api, { hash: location.hash, filter, ref, index: visible.indexOf(ref), scrollTop: scroller.current.scrollTop }, href);
  };
  return { scroller, openDoc };
}
