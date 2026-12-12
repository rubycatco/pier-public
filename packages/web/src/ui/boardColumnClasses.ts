import type { BoardColumnId } from "../tasks/board.ts";

/**
 * How a Board column is drawn. An empty column is a narrow `rail` with its title and 0 at every width, giving its
 * width to the columns with cards, unless it carries a note (such as Closed saying only the newest Tasks were loaded)
 * that its 0 would hide. On a phone a column with cards (`full`) is nearly the screen's width, so one column is read
 * at a time with the next one peeking in; from `sm` it is `w-64`, and from `lg` it is at least 17rem and the columns
 * share what is left, the board scrolling sideways when they do not fit. Backlog and Closed, which are scanned rather
 * than worked in, are `compact` from `lg`: a narrower column of shorter cards, leaving the width to the columns in
 * between. The only column shown fills the board (`single`).
 */
export type BoardColumnLayout = "single" | "full" | "compact" | "rail";

/** Columns drawn narrow with short cards on a wide screen. */
const COMPACT_COLUMNS: ReadonlySet<BoardColumnId> = new Set(["backlog", "closed"]);

export function boardColumnLayout(column: {
  readonly id: BoardColumnId;
  readonly singleColumn: boolean;
  readonly empty: boolean;
  readonly hasNote: boolean;
}): BoardColumnLayout {
  if (column.singleColumn) return "single";
  if (column.empty && !column.hasNote) return "rail";
  return COMPACT_COLUMNS.has(column.id) ? "compact" : "full";
}

const WIDTH: Record<BoardColumnLayout, string> = {
  single: "w-full max-w-xl",
  full: "w-[min(20rem,calc(100vw-4.5rem))] sm:w-64 lg:w-auto lg:min-w-68 lg:flex-1 lg:basis-0",
  compact: "w-[min(20rem,calc(100vw-4.5rem))] sm:w-64 lg:w-60",
  rail: "w-10",
};

/** Extra classes for a column's parts in `layout`, added to their base classes. */
export function boardColumnClasses(layout: BoardColumnLayout) {
  const rail = layout === "rail";
  return {
    section: WIDTH[layout],
    heading: rail ? "flex-col pb-3" : "px-3 pb-2",
    title: rail ? "[writing-mode:vertical-rl]" : "",
    list: rail ? "hidden" : "",
  };
}
