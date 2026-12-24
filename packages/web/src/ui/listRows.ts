/** Where the rows of a message list are, for keeping the reader's place in it (messages/listEnd.ts). */

import type { RowBox, ScrollBox } from "../messages/listEnd.ts";

export function measureScrollBox(scroller: HTMLElement): Required<ScrollBox> {
  return {
    scrollHeight: scroller.scrollHeight,
    scrollTop: scroller.scrollTop,
    clientHeight: scroller.clientHeight,
    boxTop: Math.round(scroller.getBoundingClientRect().top),
  };
}

function messageRow(row: Element | undefined): RowBox | undefined {
  if (!(row instanceof HTMLElement) || row.dataset.convSeq === undefined) return undefined;
  const seq = Number(row.dataset.convSeq);
  return Number.isFinite(seq) ? { seq, offsetTop: row.offsetTop, offsetHeight: row.offsetHeight } : undefined;
}

/** Every message row, for when the list was laid out anew. */
export function measureRenderedRows(list: HTMLOListElement | null): RowBox[] {
  return [...(list?.children ?? [])].flatMap((row) => messageRow(row) ?? []);
}

/**
 * The message rows in view, for each step of a scroll: rows are stacked, so the first is found by halving, and none
 * outside the view but those few is measured.
 */
export function measureRowsInView(list: HTMLOListElement | null, { scrollTop, clientHeight }: ScrollBox): RowBox[] {
  if (list === null) return [];
  const rows = list.children as HTMLCollectionOf<HTMLElement>;
  let first = 0;
  let end = rows.length;
  while (first < end) {
    const middle = (first + end) >> 1;
    const row = rows[middle]!;
    if (row.offsetTop + row.offsetHeight <= scrollTop) first = middle + 1;
    else end = middle;
  }
  const seen: RowBox[] = [];
  for (let at = first; at < rows.length && rows[at]!.offsetTop < scrollTop + clientHeight; at += 1) {
    const row = messageRow(rows[at]);
    if (row !== undefined) seen.push(row);
  }
  return seen;
}
