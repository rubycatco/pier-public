/**
 * What a reader has open under a line of a Doc (T-1724): only on their screen, never in the text. The line is known by
 * its own source, so it stays the same line when others change the text around it. When that source is no longer in
 * the text exactly once, nothing says which line it was: it closes.
 */

import { createContext } from "react";

export interface UnderSectionItem {
  readonly kind: "section";
  readonly docRef: string;
  readonly section: string;
  readonly heading?: string | undefined;
}

/** A Task that waits on the reader, with the requests (`waiting_event_id`) they saw waiting when they opened it (T-1725). */
export interface UnderTaskItem {
  readonly kind: "task";
  readonly taskRef: string;
  readonly requests: readonly string[];
}

/** What opens there. Another kind may follow: a question and its answer (T-1726). */
export type UnderItem = UnderSectionItem | UnderTaskItem;

/**
 * Asked before the panel closes. True when it holds words that are kept nowhere else: it then asks the reader first,
 * and goes on with `then` once they agree. Empty when there is nothing to ask.
 */
export interface UnderGuard {
  current: ((then: () => void) => boolean) | undefined;
}

export interface UnderLine {
  /** Where the line's source starts, in the text it was last found in. */
  readonly start: number;
  readonly source: string;
}

/** Offered to the references in a Doc's own text; absent elsewhere, and inside what is open under a line. */
export interface DocUnderControls {
  /** Opens `item` under the line `element` is in, or closes it when it is what is open there. */
  toggle(element: Element, item: UnderItem): void;
  isOpen(element: Element | null, item: UnderItem): boolean;
}

export const DocUnderContext = createContext<DocUnderControls | undefined>(undefined);

/** A Task is the same one whatever it asks now: what is open answers only the requests it was opened for, and a click closes it. */
export const sameItem = (a: UnderItem, b: UnderItem): boolean =>
  a.kind === "task" ? b.kind === "task" && a.taskRef === b.taskRef
    : b.kind === "section" && a.docRef === b.docRef && a.section === b.section && a.heading === b.heading;

/** Where the text of `line` is in `content` now; undefined when it is gone or there are several. The line there may say more. */
export function findLine(line: UnderLine, before: string, content: string): UnderLine | undefined {
  if (before === content) return line;
  const first = content.indexOf(line.source);
  return first === -1 || content.indexOf(line.source, first + 1) !== -1 ? undefined : { start: first, source: line.source };
}
