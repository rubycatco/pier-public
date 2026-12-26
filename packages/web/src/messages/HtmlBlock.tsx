import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import { segmentClass, SEGMENT_GROUP } from "@pier/design/bits";

import { getScheme, subscribeAppearance } from "../appearance.ts";
import { htmlFrameDocument, inertHtml } from "./htmlBlock.ts";
import { frameTheme } from "./htmlBlockTheme.ts";

/**
 * An `html` block in a Doc or a question's detail, shown as the page it
 * describes in a frame that runs nothing and loads nothing (see `htmlBlock.ts`),
 * in the page's look in the reader's light or dark (`htmlBlockTheme.ts`), with
 * its source a click away. Nothing in the frame can say how tall it is, so the
 * frame has a height of its own that scrolls, and on a desk the reader can drag
 * it taller. HTML that does not settle when made inert is shown as the code it
 * is. `code` is the block as code, for Source.
 */
export function HtmlBlock({ source, code }: { readonly source: string; readonly code: ReactNode }) {
  // The page's tokens are read again when the reader's scheme changes: the frame is written anew in it.
  const dark = useSyncExternalStore(subscribeAppearance, getScheme) === "dark";
  const page = useMemo(() => {
    const inert = inertHtml(source, document);
    if (inert === undefined) return undefined;
    const root = getComputedStyle(document.documentElement);
    return htmlFrameDocument(inert, frameTheme((name) => root.getPropertyValue(name), dark));
  }, [source, dark]);
  const [showSource, setShowSource] = useState(false);
  if (page === undefined) return code;
  return (
    <figure className="html-block" data-html-block>
      <div className={`${SEGMENT_GROUP} mb-1.5`} role="group" aria-label="Show HTML block as">
        {/* Labels drawn from data-label (index.css): text here would be part of the block when a passage of its source is quoted. */}
        <button type="button" aria-label="Preview" data-label="Preview" aria-pressed={!showSource} className={`html-block-mode ${segmentClass(!showSource)}`} onClick={() => setShowSource(false)} />
        <button type="button" aria-label="Source" data-label="Source" aria-pressed={showSource} className={`html-block-mode ${segmentClass(showSource)}`} onClick={() => setShowSource(true)} />
      </div>
      {showSource ? (
        code
      ) : (
        <div className="html-block-frame">
          <iframe sandbox="" srcDoc={page} referrerPolicy="no-referrer" title="HTML block" />
        </div>
      )}
    </figure>
  );
}
