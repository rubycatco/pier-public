import { useEffect, type RefObject } from "react";

import { renderedBlock } from "@pier/editor/docBlocks";
import { passageRange } from "../docs/docSelection.ts";
import { quoteOccurrence } from "../docs/passageMarks.ts";
import type { DocReadingScope, OpenAnchoredComment } from "../docs/toc.ts";

// Highlight names belong to the whole document. Each visible Doc replaces only its own ranges.
const passages = new Map<HTMLElement, { quiet: Range[]; active: Range[] }>();

function repaint(): void {
  const visible = [...passages.values()];
  if (visible.length === 0) {
    CSS.highlights.delete("doc-comment-quote");
    CSS.highlights.delete("doc-comment-quote-active");
    return;
  }
  CSS.highlights.set("doc-comment-quote", new Highlight(...visible.flatMap(item => item.quiet)));
  CSS.highlights.set("doc-comment-quote-active", new Highlight(...visible.flatMap(item => item.active)));
}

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
    const paint = () => {
      const quiet: Range[] = [];
      const active: Range[] = [];
      for (const comment of comments) {
        const block = scope.blockById(scope.findBlockId(comment.start, comment.end));
        const leaf = block === undefined ? null : article.querySelector<HTMLElement>(`[data-doc-block="${CSS.escape(block.blockId)}"]`);
        const source = leaf?.closest("[data-doc-covered]") ? article.querySelector<HTMLElement>(".doc-editor") : null;
        const element = source?.querySelector(".cm-content") ?? leaf;
        // The same occurrence as in the source, so a comment on the second of two equal phrases marks the second.
        const occurrence = block === undefined ? 0 : quoteOccurrence(content, source ? Number(source.dataset.docStart) : block.start, comment.start, comment.end);
        let range = element === null ? undefined : passageRange(element, content.slice(comment.start, comment.end), occurrence);
        // Markdown delimiters in the quote (for example, a full table row)
        // need not exist in the DOM. Only widen an exact block match.
        if (!range && leaf && !source) {
          const hit = renderedBlock(leaf, scope);
          if (hit && hit.block.from === comment.start && hit.block.to === comment.end) {
            range = document.createRange();
            range.selectNodeContents(hit.element);
          }
        }
        if (range !== undefined) (comment.number === activeNumber ? active : quiet).push(range);
      }
      passages.set(article, { quiet, active });
      repaint();
    };
    paint();
    const observer = new MutationObserver(paint);
    if (comments.length) observer.observe(article, { subtree: true, attributeFilter: ["data-doc-covered"] });
    return () => {
      observer.disconnect();
      passages.delete(article);
      repaint();
    };
  }, [articleRef, comments, scope, content, activeNumber, reading]);
}
