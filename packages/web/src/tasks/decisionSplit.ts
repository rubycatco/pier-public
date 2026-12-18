/**
 * The two columns of the Board's Decisions view on a wide desk (T-1181): the request on the left, the reply and the
 * other requests on the right. The reader may drag the line between them; the reply column's width is kept across
 * visits, as the side panel's is. The bounds are those of `.decision-layout` in `ui/boardViews.css`, which are in
 * `rem`: `rem` is the root font size in pixels, 16 unless the reader changed it.
 */

import { createWidthStore } from "../paneResize.ts";

/** What the split has to work with: the row's width and the root font size, both in CSS pixels. */
export interface DecisionRoom {
  readonly row: number;
  readonly rem: number;
}

/** The reply column is never narrower than it was before it could be resized (22rem). */
export const minDecisionSide = (rem: number): number => Math.round(22 * rem);
/** The request keeps 20rem, as the page beside a side panel does, and the gap between the columns is 1rem. */
const keptForRequest = (rem: number): number => 21 * rem;
/** The reply column's default share of the row (`minmax(22rem, 35.5%)`). */
const DEFAULT_RATIO = 0.355;
/** One arrow key moves the line as far as it moves the side panel's. */
export const DECISION_SPLIT_STEP = 32;

/** The widest the reply column can be. */
export function maxDecisionSide({ row, rem }: DecisionRoom): number {
  return Math.max(minDecisionSide(rem), Math.round(row - keptForRequest(rem)));
}

/** `width` kept within the room there is for the reply column. */
export function clampDecisionSide(width: number, room: DecisionRoom): number {
  return Math.min(maxDecisionSide(room), Math.max(minDecisionSide(room.rem), Math.round(width)));
}

/** The reply column's width as drawn: the reader's choice if any, else the default share. */
export function decisionSideWidth(room: DecisionRoom, chosen: number | undefined): number {
  return clampDecisionSide(chosen ?? room.row * DEFAULT_RATIO, room);
}

/** Kept in pixels; the room clamps it, so the store only refuses what no screen could show. */
export const decisionSideStore = createWidthStore({ key: "pier.decisionSideWidth", min: 160, max: 10_000 });
