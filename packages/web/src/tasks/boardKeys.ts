import type { BoardColumn } from "./board.ts";

export type BoardDirection = "up" | "down" | "left" | "right";

type CardColumn = Pick<BoardColumn, "cards">;

/** The first Task card visible on the board across left-to-right columns, or `undefined` when empty. */
export function firstVisibleBoardCard(columns: readonly CardColumn[]): string | undefined {
  for (const column of columns) {
    const first = column.cards[0]?.task.ref;
    if (first !== undefined) return first;
  }
  return undefined;
}

/** True when `ref` appears in any of the given `columns`. */
export function hasBoardCard(columns: readonly CardColumn[], ref: string): boolean {
  const wanted = ref.toUpperCase();
  return columns.some((column) => column.cards.some((card) => card.task.ref === wanted));
}

/**
 * The next card to move focus to from `currentRef` on the 2D board:
 * `up` / `down` move within the same column; `left` / `right` move to the
 * nearest non-empty column in that direction, clamping the row index.
 */
export function stepBoardCard(
  columns: readonly CardColumn[],
  currentRef: string,
  direction: BoardDirection,
): string | undefined {
  const wanted = currentRef.toUpperCase();
  const colIndex = columns.findIndex((column) => column.cards.some((card) => card.task.ref === wanted));
  if (colIndex === -1) return undefined;
  const column = columns[colIndex];
  if (column === undefined) return undefined;
  const rowIndex = column.cards.findIndex((card) => card.task.ref === wanted);
  if (rowIndex === -1) return undefined;

  if (direction === "up") return column.cards[rowIndex - 1]?.task.ref;
  if (direction === "down") return column.cards[rowIndex + 1]?.task.ref;

  const delta = direction === "right" ? 1 : -1;
  for (let nextCol = colIndex + delta; nextCol >= 0 && nextCol < columns.length; nextCol += delta) {
    const cards = columns[nextCol]?.cards;
    if (cards !== undefined && cards.length > 0) {
      return cards[Math.min(rowIndex, cards.length - 1)]?.task.ref;
    }
  }
  return undefined;
}

/**
 * Resolves a window-level board navigation keypress (`h` / `j` / `k` / `l` or arrows):
 * focuses the first visible card when no visible card is focused yet, and otherwise steps
 * from `currentRef` across cards and columns.
 */
export function resolveBoardKeyTarget(
  columns: readonly CardColumn[],
  currentRef: string | undefined,
  direction: BoardDirection,
): string | undefined {
  if (currentRef === undefined || !hasBoardCard(columns, currentRef)) {
    return firstVisibleBoardCard(columns);
  }
  return stepBoardCard(columns, currentRef, direction);
}

/** Maps a key pressed on the board to a 2D board move (case-insensitive), or undefined. */
export function directionForBoardKey(key: string): BoardDirection | undefined {
  switch (key) {
    case "j":
    case "J":
    case "ArrowDown":
      return "down";
    case "k":
    case "K":
    case "ArrowUp":
      return "up";
    case "h":
    case "H":
    case "ArrowLeft":
      return "left";
    case "l":
    case "L":
    case "ArrowRight":
      return "right";
    default:
      return undefined;
  }
}
