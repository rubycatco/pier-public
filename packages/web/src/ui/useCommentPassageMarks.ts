import { useEffect, type RefObject } from "react";

import { passageRange } from "../docs/docSelection.ts";
import { quoteOccurrence } from "../docs/passageMarks.ts";
import type { DocReadingScope, OpenAnchoredComment } from "../docs/toc.ts";

/**
 * Marks the passages open comments quote in the Doc's text with the CSS Custom Highlight API (styled in index.css),
 * so a reader sees where the discussion is without opening the pane; the comment being read is marked more strongly.
 */
export function useCommentPassageMarks(
  articleRef: RefObject<HTMLElement | null>,
  comments: readonly OpenAnchoredComment[],
  scope: DocReadingScope,
  content: string,
  activeNumber: number | undefined,
  reading: boolean,
): void {
  useEffect(() => {
    const article = articleRef.current;
    if (article === null || !reading || typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") return;
    const quiet: Range[] = [];
    const active: Range[] = [];
    for (const comment of comments) {
      const block = scope.blockById(scope.findBlockId(comment.start, comment.end));
      const element = block === undefined ? null : article.querySelector(`[data-doc-block="${CSS.escape(block.blockId)}"]`);
      // The same occurrence as in the source, so a comment on the second of two equal phrases marks the second.
      const occurrence = block === undefined ? 0 : quoteOccurrence(content, block.start, comment.start, comment.end);
      const range = element === null ? undefined : passageRange(element, content.slice(comment.start, comment.end), occurrence);
      if (range !== undefined) (comment.number === activeNumber ? active : quiet).push(range);
    }
    CSS.highlights.set("doc-comment-quote", new Highlight(...quiet));
    CSS.highlights.set("doc-comment-quote-active", new Highlight(...active));
    return () => {
      CSS.highlights.delete("doc-comment-quote");
      CSS.highlights.delete("doc-comment-quote-active");
    };
  }, [articleRef, comments, scope, content, activeNumber, reading]);
}
