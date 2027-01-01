import { useRef, useState } from "react";

import type { EditPoint, Span } from "@pier/editor/docBlocks";
import type { QuoteCheck } from "../docs/docPage.ts";
import type { Format } from "@pier/editor/liveWrite";

/** What stands beside and above a Doc's text, and depends on it. */
interface Around {
  /** The Doc's name, which can change under a writer without moving anything. */
  readonly name: string | undefined;
  readonly showToc: boolean;
  readonly showTitle: boolean;
  /** There are earlier versions, and a switch to compare with them. */
  readonly showViews: boolean;
  readonly otherHeading: string | undefined;
}

/** What a Doc's page keeps for its editor besides the text: the words selected in it, and what they are to become (T-2148). */
export function useDocWriting(editing: boolean, around: Around) {
  const format = useRef<((what: Format) => void) | undefined>(undefined);
  const [writing, onWriting] = useState<Span>();
  // A third heading brings the Contents rail, a first one takes the name away and the first save brings the switch, which
  // moves the text: not under a writer's hands.
  const held = useRef(around);
  if (!editing || held.current.name !== around.name) held.current = around;
  /** Changes the words selected in the editor, or opens it on those selected while reading. */
  const formatSelected = (what: Format, selection: QuoteCheck | undefined, edit: (point: EditPoint) => void): void => {
    if (writing !== undefined) format.current?.(what);
    else if (selection?.ok === true) {
      window.getSelection()?.removeAllRanges();
      edit({ pos: selection.start, format: { what, to: selection.start + selection.quote.length } });
    }
  };
  return { format, writing, onWriting, ...held.current, formatSelected };
}
