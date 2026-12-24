/** The line that says which versions of a Doc an agent wrote for a conversation (T-1723). */

import type { DocSpanDto, TaskResponse } from "@pier/shared/protocol";

/** A stretch with a version before it to compare with: the Doc was not made there. */
export type ComparedSpan = DocSpanDto & { readonly from: number };

export const comparedSpans = (spans: readonly DocSpanDto[]): ComparedSpan[] => spans.filter((span): span is ComparedSpan => span.from !== null);

export const spanLabel = ({ from, to }: DocSpanDto): string => (from === null ? "New" : `v${from} → v${to}`);

/** Others changed the Doc between two stretches, so it never reads as one comparison from the first to the last. */
export function spansLabel(spans: readonly DocSpanDto[]): string {
  const [first, ...rest] = spans.map(spanLabel);
  if (first === undefined) return "";
  return rest.length < 2 ? [first, ...rest].join(", ") : `${first} and ${rest.length} more`;
}

/**
 * A Task as the answer to a change of it gives it, with the Docs it was held with: only reading the Task says which it changed,
 * and without them its list would go away, closing what is open in it, until the Task is read again.
 */
export const keepingDocChanges = (changed: TaskResponse) => (held: TaskResponse | undefined): TaskResponse =>
  held?.task.doc_changes === undefined || changed.task.doc_changes !== undefined ? changed : { task: { ...changed.task, doc_changes: held.task.doc_changes } };
