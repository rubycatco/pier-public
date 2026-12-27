import { useRef, useState } from "react";

import type { EditPoint, Span } from "../docs/docBlocks.ts";
import type { QuoteCheck } from "../docs/docPage.ts";
import type { Format } from "../docs/liveWrite.ts";

/** What a Doc's page keeps for its editor besides the text: the words selected in it, and what they are to become (T-2148). */
export function useDocWriting(editing: boolean, showToc: boolean) {
  const format = useRef<((what: Format) => void) | undefined>(undefined);
  const [writing, onWriting] = useState<Span>();
  // A third heading brings the Contents rail, which moves the text: not under a writer's hands.
  const tocHeld = useRef(false);
  if (!editing) tocHeld.current = showToc;
  /** Changes the words selected in the editor, or opens it on those selected while reading. */
  const formatSelected = (what: Format, selection: QuoteCheck | undefined, edit: (point: EditPoint) => void): void => {
    if (writing !== undefined) format.current?.(what);
    else if (selection?.ok === true) {
      window.getSelection()?.removeAllRanges();
      edit({ pos: selection.start, format: { what, to: selection.start + selection.quote.length } });
    }
  };
  return { format, writing, onWriting, showToc: tocHeld.current, formatSelected };
}
