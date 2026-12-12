/**
 * Where the Board's horizontal scroller should stand so one column shows whole, moving as little as it can: a column
 * cut off on the left is brought to the left edge, one cut off on the right to the right edge, and one wider than the
 * board starts at the left edge. Positions are in pixels, the column's relative to the scroller's visible left edge.
 */
export function scrollLeftRevealing(view: {
  readonly scrollLeft: number;
  readonly width: number;
  /** Room to keep between the column and the scroller's edges, as its padding does. */
  readonly inset: number;
  readonly columnLeft: number;
  readonly columnWidth: number;
}): number {
  const { scrollLeft, width, inset, columnLeft, columnWidth } = view;
  const overLeft = inset - columnLeft;
  const overRight = columnLeft + columnWidth - (width - inset);
  if (overLeft > 0 || columnWidth > width - 2 * inset) return Math.max(0, scrollLeft - overLeft);
  if (overRight > 0) return scrollLeft + overRight;
  return scrollLeft;
}
