/** Where a comment on a selected passage is written: what the button beside the selection offers, and where the popup goes. */

import { hasDocCommentText, type DocCommentDraft } from "./docCommentDrafts.ts";
import type { QuoteCheck } from "./docPage.ts";

/**
 * What the button beside a selection offers. `comment` writes on the selected
 * passage: a new comment, or the kept one when it already quotes this passage
 * or holds no text. `move` re-targets kept text that quotes something else (or
 * the whole Doc): only that click changes its target, never a bare selection.
 */
export type DocSelectionOffer =
  | { readonly kind: "comment"; readonly quote: string }
  | { readonly kind: "move"; readonly quote: string; readonly from: string | undefined }
  | { readonly kind: "invalid"; readonly reason: string };

export function docSelectionOffer(selection: QuoteCheck, kept: DocCommentDraft | undefined): DocSelectionOffer {
  if (!selection.ok) return { kind: "invalid", reason: selection.reason };
  if (hasDocCommentText(kept) && kept.quote !== selection.quote) {
    return { kind: "move", quote: selection.quote, from: kept.quote };
  }
  return { kind: "comment", quote: selection.quote };
}

export interface Box {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export interface PopoverPlacement {
  readonly top: number;
  readonly left: number;
  readonly side: "below" | "above" | "right";
}

/**
 * Places a `width` × `height` box beside `anchor` (viewport coordinates) inside
 * `bounds`: below the anchor when it fits, else above, else on whichever side has
 * more room, clamped to `bounds`. Never over the anchor unless `bounds` leaves no
 * room on either side. Horizontally it starts at the anchor's left edge.
 */
export function placeBesideAnchor(anchor: Box, bounds: Box, width: number, height: number, gap = 8): PopoverPlacement {
  const roomBelow = bounds.bottom - anchor.bottom - gap;
  const roomAbove = anchor.top - bounds.top - gap;
  const side = roomBelow >= height || roomBelow >= roomAbove ? "below" : "above";
  const wanted = side === "below" ? anchor.bottom + gap : anchor.top - gap - height;
  const top = clamp(wanted, bounds.top + gap, bounds.bottom - gap - height);
  const left = clamp(anchor.left, bounds.left + gap, bounds.right - gap - width);
  return { top: Math.round(top), left: Math.round(left), side };
}

/** For a whole block, leave the surrounding paragraphs visible when the reader has a wide margin. */
export function placeBlockComment(anchor: Box, bounds: Box, width: number, height: number, proseRight: number, readerRight: number): PopoverPlacement {
  const gap = 12;
  if (readerRight - proseRight < width + 2 * gap) return placeBesideAnchor(anchor, bounds, width, height);
  return {
    top: Math.round(clamp(anchor.top, bounds.top + gap, bounds.bottom - gap - height)),
    left: Math.round(proseRight + gap),
    side: "right",
  };
}

function clamp(value: number, min: number, max: number): number {
  return max < min ? min : Math.min(Math.max(value, min), max);
}
