/**
 * Whether a reader who was at the end of a list is still to be kept there
 * while what is in the list changes height on its own (a picture loads, a
 * diagram is drawn in place of its source) or while the scroll box shrinks
 * under an opening software keyboard.
 *
 * The list tells of two things: that it was scrolled, and that its height or
 * its box's height changed. Scrolling is how a reader leaves the end, but the
 * browser scrolls too, to keep what is in view in its place while something
 * grows or the viewport contracts. Such a scroll is heard a moment later, and
 * by then the heights may already differ from those last reported. So a scroll
 * heard while either height differs from the one last reported says nothing
 * about the reader: the resize report that follows decides.
 */
export interface EndKeeper {
  /** The list was scrolled. `height` is what is in it now, `atEnd` whether its end is in view. */
  scrolled(height: number, atEnd: boolean, viewHeight?: number): void;
  /** What is in the list (or the box showing it) changed height. Answers whether to go to the end. */
  resized(height: number, viewHeight?: number): boolean;
  /** The browser scrolled the list by itself as something in it was replaced. Answers whether to go back to the end. */
  pulled(height: number, atEnd: boolean, viewHeight?: number): boolean;
}

export function keepEnd(height: number, atEnd: boolean, viewHeight = 0): EndKeeper {
  let seenHeight = height;
  let seenViewHeight = viewHeight;
  let kept = atEnd;
  return {
    scrolled(now, end, viewNow = seenViewHeight) {
      if (now === seenHeight && viewNow === seenViewHeight) kept = end;
    },
    resized(now, viewNow = seenViewHeight) {
      // A fold already recorded these dimensions to preserve the reader's position. The observer can report them again.
      if (now === seenHeight && viewNow === seenViewHeight) return false;
      seenHeight = now;
      seenViewHeight = viewNow;
      return kept;
    },
    pulled: (now, end, viewNow = seenViewHeight) => kept && !end && now === seenHeight && viewNow === seenViewHeight,
  };
}
