/**
 * The Board's choice of one piece of work (T-593): the Docs open Tasks are labelled `outcome=<a Doc>` with. How the
 * Tasks of one piece of work are summed up is shared with `pier doc show`: `@pier/shared/protocol` `outcome.ts`.
 */

import { outcomeGroupOf, outcomeOf, type TaskDto } from "@pier/shared/protocol";

const docNumber = (doc: string): number => Number(doc.slice(2));

/** One piece of work the Board can show on its own: a Doc some open Task is labelled with. */
export interface OutcomeOption {
  readonly doc: string;
  /** Its open Tasks: the Board reads every open Task, so this is the whole count. */
  readonly open: number;
  readonly onYou: number;
}

/**
 * The Docs open Tasks are labelled with, what waits on the reader first, then the most open work. Closed Tasks are
 * left out: the Board reads only the newest of them, so a count of them would be short (T-593:10).
 */
export function outcomeOptions(openTasks: readonly TaskDto[], me: string): OutcomeOption[] {
  const byDoc = new Map<string, { open: number; onYou: number }>();
  for (const task of openTasks) {
    const doc = outcomeOf(task.labels);
    if (doc === undefined || task.status === "done" || task.status === "canceled") continue;
    const counts = byDoc.get(doc) ?? { open: 0, onYou: 0 };
    counts.open += 1;
    if (outcomeGroupOf(task, me) === "you") counts.onYou += 1;
    byDoc.set(doc, counts);
  }
  return [...byDoc]
    .map(([doc, counts]) => ({ doc, ...counts }))
    .toSorted((a, b) => b.onYou - a.onYou || b.open - a.open || docNumber(b.doc) - docNumber(a.doc));
}

/** `D-82 iOS route · 3 open · 1 waits on you`, the title left out when the Doc is not listed. */
export function outcomeOptionLabel(option: OutcomeOption, title: string | undefined): string {
  const parts = [title === undefined ? option.doc : `${option.doc} ${title}`, `${option.open} open`];
  if (option.onYou > 0) parts.push(`${option.onYou} ${option.onYou === 1 ? "waits" : "wait"} on you`);
  return parts.join(" · ");
}
