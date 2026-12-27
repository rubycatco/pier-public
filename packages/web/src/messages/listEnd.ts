/** Closer to the end than this counts as being at the end. */
const AT_END_PX = 48;

/** What a scrolling box says of itself; an `HTMLElement` is one. */
export interface ScrollBox {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly clientHeight: number;
  /** Viewport Y of the scroll box's top edge (`getBoundingClientRect().top`), when available. */
  readonly boxTop?: number | undefined;
}

/** Whether the box is scrolled to its end, or nearly. */
export const atEnd = (box: ScrollBox): boolean => box.scrollHeight - box.scrollTop - box.clientHeight < AT_END_PX;

/** Whether the box takes up room on the page. One that is hidden has no height. */
export const isShown = (box: ScrollBox): boolean => box.clientHeight > 0;

/**
 * Whether the end of the list is before the reader. A hidden box measures
 * nothing at all, which by the numbers alone is being at the end: it is asked
 * first whether it is there to be read.
 */
export const endInView = (box: ScrollBox): boolean => isShown(box) && atEnd(box);

/**
 * Where a list's box should stand as it opens, hides behind a thread on a
 * narrow screen, comes back, or changes width when a thread opens beside it.
 */
export interface BoxPlace {
  /**
   * The list mounted or its box changed size. Answers the `scrollTop` to move
   * to, or `undefined` when the browser's own scroll position is to be kept.
   */
  sized(box: ScrollBox, newLineTop: number | undefined): number | undefined;
  /** The next `sized` places the list as when it mounted. */
  openAgain(): void;
  /** The box was scrolled while shown, or `sized` just placed it. */
  scrolled(box: ScrollBox): void;
  /** Whether the reader was at the end when last seen in a shown box. */
  readonly atEnd: boolean;
}

export function trackPlace(): BoxPlace {
  let placed = false;
  let wasShown = false;
  let savedScrollTop = 0;
  let keptAtEnd = true;
  return {
    sized(box, newLineTop) {
      if (!isShown(box)) {
        wasShown = false;
        return undefined;
      }
      if (!placed) {
        placed = true;
        wasShown = true;
        return newLineTop === undefined ? box.scrollHeight : Math.max(0, newLineTop - 24);
      }
      if (keptAtEnd) {
        wasShown = true;
        return box.scrollHeight;
      }
      if (!wasShown) {
        wasShown = true;
        return savedScrollTop;
      }
      savedScrollTop = box.scrollTop;
      return undefined;
    },
    openAgain() {
      placed = false;
    },
    scrolled(box) {
      if (!isShown(box)) return;
      savedScrollTop = box.scrollTop;
      keptAtEnd = atEnd(box);
    },
    get atEnd() {
      return keptAtEnd;
    },
  };
}

/**
 * Initial `newLineTop` argument for `BoxPlace.sized` when a message list opens:
 * keeps `Load earlier messages` completely uncut (`preambleOffsetTop`) whenever
 * earlier unreads exist above the loaded page or `New` sits on the very first
 * rendered item, instead of slicing 40px into the top button with `newLineTop - 24`.
 */
export function initialTargetLineTop({
  emptyWithTop,
  hasEarlierUnread,
  firstItemStartsNew,
  newLineOffsetTop,
  preambleOffsetTop = 0,
}: {
  readonly emptyWithTop: boolean;
  readonly hasEarlierUnread: boolean;
  readonly firstItemStartsNew: boolean;
  readonly newLineOffsetTop: number | undefined;
  readonly preambleOffsetTop?: number | undefined;
}): number | undefined {
  if (emptyWithTop) return 0;
  if (hasEarlierUnread || firstItemStartsNew) return Math.max(0, preambleOffsetTop) + 24;
  return newLineOffsetTop;
}

/** Measured geometry of one rendered message row (`[data-conv-seq]`) inside the scroll box. */
export interface RowBox {
  readonly seq: number;
  readonly offsetTop: number;
  readonly offsetHeight: number;
}

/**
 * Snapshot of visible message rows taken while the scroll box sits at a stable width,
 * used to compensate `scrollTop` when opening, dragging, or closing a `SidePane`
 * reflows message wrapping.
 */
export interface ScrollAnchorSnapshot {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly boxTop: number;
  /** First row visible near the top edge of the scroll viewport, if any. */
  readonly topVisibleSeq: number | undefined;
  /** Every row intersecting the scroll viewport, keyed by `conv_seq`. */
  readonly visibleRows: ReadonlyMap<number, RowBox>;
}

/** Ignore a 1–4px trailing border/padding sliver at the very top edge when a full row sits right below it. */
const MIN_TOP_SLIVER_PX = 4;

/** Records which rendered message rows intersect `box`'s viewport at its current stable width. */
export function captureScrollAnchor(box: ScrollBox, rows: readonly RowBox[]): ScrollAnchorSnapshot {
  const boxTop = box.boxTop ?? 0;
  if (!isShown(box) || rows.length === 0) {
    return {
      scrollTop: box.scrollTop,
      clientHeight: box.clientHeight,
      boxTop,
      topVisibleSeq: undefined,
      visibleRows: new Map(),
    };
  }
  const viewTop = box.scrollTop;
  const viewBottom = box.scrollTop + box.clientHeight;
  const visibleRows = new Map<number, RowBox>();
  let firstIntersectingSeq: number | undefined;
  let topVisibleSeq: number | undefined;

  for (const row of rows) {
    const rowBottom = row.offsetTop + row.offsetHeight;
    if (rowBottom <= viewTop || row.offsetTop >= viewBottom) continue;
    visibleRows.set(row.seq, row);
    if (firstIntersectingSeq === undefined) firstIntersectingSeq = row.seq;
    if (topVisibleSeq === undefined && rowBottom > viewTop + MIN_TOP_SLIVER_PX) {
      topVisibleSeq = row.seq;
    }
  }

  return {
    scrollTop: box.scrollTop,
    clientHeight: box.clientHeight,
    boxTop,
    topVisibleSeq: topVisibleSeq ?? firstIntersectingSeq,
    visibleRows,
  };
}

/**
 * `snapshot` for rows that got others above them: held at the first one in view that is as high as it was. The first of
 * the list shows who wrote it, and no more once an earlier message of theirs stands above it.
 */
export function heldAtSteadyRow(snapshot: ScrollAnchorSnapshot | undefined, nextRows: readonly RowBox[]): ScrollAnchorSnapshot | undefined {
  const heights = new Map(nextRows.map(({ seq, offsetHeight }) => [seq, offsetHeight]));
  const steady = [...(snapshot?.visibleRows.values() ?? [])].find(({ seq, offsetHeight }) => heights.get(seq) === offsetHeight);
  return snapshot === undefined || steady === undefined ? snapshot : { ...snapshot, topVisibleSeq: steady.seq };
}

function computeRowAnchoredTop(
  snapshot: ScrollAnchorSnapshot,
  prevRow: RowBox,
  nextBox: ScrollBox,
  nextRow: RowBox,
  isPreferred: boolean,
): number {
  const prevViewportOffset = prevRow.offsetTop - snapshot.scrollTop;
  const boxTopShift = (nextBox.boxTop ?? snapshot.boxTop) - snapshot.boxTop;
  let targetViewportOffset: number;

  if (prevViewportOffset >= 0) {
    // Compensate for any header/banner wrapping above the scroller while never clipping the anchor's top edge.
    const screenStableOffset = Math.max(0, prevViewportOffset - boxTopShift);
    if (isPreferred && screenStableOffset + nextRow.offsetHeight > nextBox.clientHeight) {
      targetViewportOffset = Math.max(0, Math.min(screenStableOffset, nextBox.clientHeight - nextRow.offsetHeight));
    } else {
      targetViewportOffset = screenStableOffset;
    }
  } else if (isPreferred && prevViewportOffset + prevRow.offsetHeight <= snapshot.clientHeight) {
    // Keep the visible bottom action row (`Reply in thread`) of a tall clipped root message in place.
    targetViewportOffset = prevViewportOffset + prevRow.offsetHeight - boxTopShift - nextRow.offsetHeight;
  } else if (prevRow.offsetHeight > 0) {
    targetViewportOffset = Math.round(prevViewportOffset * (nextRow.offsetHeight / prevRow.offsetHeight)) - boxTopShift;
  } else {
    targetViewportOffset = prevViewportOffset - boxTopShift;
  }

  const maxScrollTop = Math.max(0, nextBox.scrollHeight - nextBox.clientHeight);
  return Math.max(0, Math.min(maxScrollTop, Math.round(nextRow.offsetTop - targetViewportOffset)));
}

/**
 * Computes the `scrollTop` after a container width change so the reader's anchor
 * message stays at the same viewport offset despite line-wrap reflow:
 * - prioritizes `preferredSeq` (such as `threads?.open`) when it
 *   was visible in `snapshot` — even if `atEnd` was true and reflowing messages below
 *   it would otherwise push `preferredSeq` off the top of the viewport;
 * - otherwise keeps `nextBox.scrollHeight` when `atEnd` was true, or anchors on
 *   `snapshot.topVisibleSeq` when reading mid-stream (`!atEnd`).
 */
export function anchoredScrollTop({
  snapshot,
  nextBox,
  nextRows,
  atEnd: wasAtEnd,
  preferredSeq,
}: {
  readonly snapshot: ScrollAnchorSnapshot | undefined;
  readonly nextBox: ScrollBox;
  readonly nextRows: readonly RowBox[];
  readonly atEnd: boolean;
  readonly preferredSeq?: number | undefined;
}): number | undefined {
  if (!isShown(nextBox)) return undefined;
  const maxScrollTop = Math.max(0, nextBox.scrollHeight - nextBox.clientHeight);
  const nextBySeq = new Map(nextRows.map((row) => [row.seq, row]));

  const preferredPrev = preferredSeq === undefined ? undefined : snapshot?.visibleRows.get(preferredSeq);
  const preferredNext = preferredSeq === undefined ? undefined : nextBySeq.get(preferredSeq);

  if (wasAtEnd) {
    if (
      snapshot !== undefined &&
      preferredPrev !== undefined &&
      preferredNext !== undefined &&
      preferredNext.offsetTop < maxScrollTop
    ) {
      return computeRowAnchoredTop(snapshot, preferredPrev, nextBox, preferredNext, true);
    }
    return nextBox.scrollHeight;
  }

  if (snapshot === undefined || snapshot.visibleRows.size === 0 || nextBySeq.size === 0) return undefined;

  if (preferredPrev !== undefined && preferredNext !== undefined) {
    return computeRowAnchoredTop(snapshot, preferredPrev, nextBox, preferredNext, true);
  }

  if (snapshot.topVisibleSeq !== undefined) {
    const topPrev = snapshot.visibleRows.get(snapshot.topVisibleSeq);
    const topNext = nextBySeq.get(snapshot.topVisibleSeq);
    if (topPrev !== undefined && topNext !== undefined) {
      return computeRowAnchoredTop(snapshot, topPrev, nextBox, topNext, false);
    }
  }

  for (const prev of snapshot.visibleRows.values()) {
    const next = nextBySeq.get(prev.seq);
    if (next !== undefined) {
      return computeRowAnchoredTop(snapshot, prev, nextBox, next, false);
    }
  }

  return undefined;
}
