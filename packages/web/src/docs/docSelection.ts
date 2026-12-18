import { checkQuote, type QuoteCheck } from "./docPage.ts";
import { nthIndexOf } from "./passageMarks.ts";
import type { DocReadingScope } from "./toc.ts";

/** A selection boundary may sit between elements or on a badge. Find the first and last selected prose characters. */
function boundary(range: Range, edge: "start" | "end", scope: DocReadingScope): number | undefined {
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      // A `pier-view` block's Tasks and notes are not its source (T-705): nothing in them is quoted.
      if (!range.intersectsNode(node) || node instanceof HTMLButtonElement || (node instanceof HTMLElement && node.hasAttribute("data-task-view"))) {
        return NodeFilter.FILTER_REJECT;
      }
      return node instanceof Text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const first = edge === "start";
  const next = () => first ? walker.nextNode() : walker.previousSibling();
  let node = root instanceof Text ? root : first ? walker.firstChild() : walker.lastChild();
  while (node instanceof Text) {
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    const text = node.data.slice(from, to);
    if (text.trim() && !node.parentElement?.closest("button")) {
      const host = node.parentElement?.closest<HTMLElement>("[data-doc-block]");
      const block = scope.blockById(host?.dataset.docBlock);
      if (!host || !block) return undefined;
      const prefix = document.createRange();
      prefix.selectNodeContents(host);
      prefix.setEnd(node, from + (first ? text.search(/\S/) + 1 : text.trimEnd().length));
      return scope.text.offset(block, prefix.toString(), edge);
    }
    node = next();
  }
  return undefined;
}

/** Quote the source between the selected characters, never a coincidental match of Selection.toString() elsewhere. */
export function selectedQuote(prose: HTMLElement, selection: Selection | null, scope: DocReadingScope, content: string): QuoteCheck | undefined {
  if (!selection || selection.isCollapsed || !selection.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  if (!prose.contains(range.commonAncestorContainer)) return undefined;
  const start = boundary(range, "start", scope);
  const end = boundary(range, "end", scope);
  if (start === undefined || end === undefined || end <= start) {
    if (!selection.toString().trim()) return undefined;
    return { ok: false, reason: "This selection could not be matched to the Doc. Try selecting the passage again." };
  }
  return checkQuote(content.slice(start, end), content, start);
}

/**
 * The `occurrence`-th place (from 0) `quote` is read in `block`, as a DOM range for the CSS Custom Highlight API, or
 * `undefined` when the rendered text does not hold it as written (a quote across Markdown syntax). Badges and
 * buttons are not text.
 */
export function passageRange(block: Element, quote: string, occurrence = 0): Range | undefined {
  if (quote.trim() === "") return undefined;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest("button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node as Text);
  const text = nodes.map((node) => node.data).join("");
  const at = nthIndexOf(text, quote, occurrence);
  if (at === -1) return undefined;
  const range = document.createRange();
  let offset = 0;
  let started = false;
  for (const node of nodes) {
    const end = offset + node.length;
    if (!started && at < end) {
      range.setStart(node, at - offset);
      started = true;
    }
    if (started && at + quote.length <= end) {
      range.setEnd(node, at + quote.length - offset);
      return range;
    }
    offset = end;
  }
  return undefined;
}
