/**
 * Which Activity row stands for the place open beside the list. A request in a message has a row of its own beside
 * its thread's, so two rows can open one conversation; each row keeps its own id for focus and stepping (T-1186).
 */
import { messageFromHash } from "./routeHash.ts";

interface SelectableRow {
  readonly id: string;
  readonly target: string;
  readonly href: string;
  readonly selected?: boolean;
}

/** The place open beside the list: its target, and the message brought into view there (`?m=`), if any. */
export interface ShownPlace {
  readonly target: string | undefined;
  readonly message?: number | undefined;
}

/**
 * Marks the one row for the place open beside the list. The row whose link opens it at the message shown comes first,
 * so a reload keeps the row that was open; else the one last opened, else the first for that place.
 */
export function selectActivityRow<Row extends SelectableRow>(rows: readonly Row[], shown: ShownPlace, opened: string | undefined): Row[] {
  if (shown.target === undefined) return [...rows];
  const here = rows.filter((row) => row.target === shown.target);
  const exact = here.filter((row) => messageFromHash(row.href) === shown.message);
  const chosen = exact.find((row) => row.id === opened) ?? exact[0] ?? here.find((row) => row.id === opened) ?? here[0];
  // Another row for the same place may come marked already, as a Task's does: only the chosen one stays marked.
  return rows.map((row) => (row === chosen ? { ...row, selected: true } : row.selected === true && row.target === shown.target ? { ...row, selected: false } : row));
}

/**
 * Whether stepping onto `next` must open it beside the list: it opens another place, or the same thread at another
 * message, as two requests in one thread do.
 */
export function stepOpensRow(next: SelectableRow, current: SelectableRow | undefined, selected: string | undefined): boolean {
  if (next.target !== selected) return true;
  return current !== undefined && current.href !== next.href;
}
