import { docPassageSource } from "@pier/shared/protocol";

import type { Format } from "./liveWrite.ts";
import { parseDoc, type DocReadingScope, type IndexedDocBlock } from "./toc.ts";

export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface DocBlock extends Span {
  readonly type: string;
  readonly header?: Span | undefined;
}

export interface EditPoint {
  readonly pos: number;
  readonly top?: number | undefined;
  readonly extend?: boolean | undefined;
  /** What to make of the words from `pos` to `to`, which were selected while reading. */
  readonly format?: { readonly what: Format; readonly to: number } | undefined;
  /** Under the last words, on a line of its own. */
  readonly under?: boolean | undefined;
}

/** The same units as the server's splitBlocks, with separators outside the editable range. */
export function docBlocks(content: string, root = parseDoc(content)): DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const node of root.children ?? []) {
    const parts = node.type === "table" || node.type === "list" ? node.children ?? [] : [node];
    let header: Span | undefined;
    for (const [index, part] of parts.entries()) {
      const from = part.position?.start?.offset;
      const end = part.position?.end?.offset;
      if (from === undefined || end === undefined) continue;
      const delimiterEnd = node.type === "table" && index === 0 ? parts[1]?.position?.start?.offset ?? node.position?.end?.offset : undefined;
      const to = delimiterEnd === undefined ? end : from + content.slice(from, delimiterEnd).trimEnd().length;
      blocks.push({ from, to, type: part.type, header });
      if (delimiterEnd !== undefined) header = { from, to };
    }
  }
  return blocks;
}

export function blockAt(blocks: readonly DocBlock[], pos: number): DocBlock | undefined {
  return blocks.find((block) => block.from <= pos && block.to >= pos);
}

export function passageText(content: string, block: DocBlock): string {
  const header = block.header;
  const prefix = header ? content.slice(header.from, header.to) + "\n" : "";
  return prefix + content.slice(block.from, block.to);
}

export function quoteForMessage(ref: string, content: string, block: DocBlock): string {
  return docPassageSource(ref, content, passageText(content, block), block.from);
}

function blockElement(element: HTMLElement, block: DocBlock): HTMLElement {
  if (block.type === "tableRow") return element.closest("tr") ?? element;
  if (block.type === "listItem") {
    return element.closest<HTMLElement>(".markdown > :is(ol,ul) > li") ?? element;
  }
  if (block.type === "blockquote") return element.closest<HTMLElement>(".markdown > blockquote") ?? element;
  return element;
}

export function renderedBlock(host: HTMLElement, scope: DocReadingScope) {
  const leaf = scope.blockById(host.dataset.docBlock);
  if (!leaf) return undefined;
  const block = blockAt(scope.blocks, leaf.start);
  if (!block) return undefined;
  return { block, element: blockElement(host, block), leaf };
}

/** Use the same parser offsets as selection comments. A line's empty right margin is not a character. */
function caretOn(host: HTMLElement, scope: DocReadingScope, leaf: IndexedDocBlock, x: number, y: number): EditPoint | undefined {
  const legacy = document as Document & { caretRangeFromPoint?(x: number, y: number): Range | null };
  const point = document.caretPositionFromPoint?.(x, y);
  const fallback = !point ? legacy.caretRangeFromPoint?.(x, y) : null;
  const text = point?.offsetNode ?? fallback?.startContainer;
  const offset = point?.offset ?? fallback?.startOffset;
  if (!(text instanceof Text) || !host.contains(text) || offset === undefined || !text.length) return undefined;
  const range = document.createRange();
  range.setStart(text, Math.max(0, offset - 1));
  range.setEnd(text, Math.min(text.length, offset + 1));
  const box = [...range.getClientRects()].find((r) => r.left - 3 <= x && r.top - 4 <= y && y <= r.bottom + 4);
  if (!box) return undefined;
  range.selectNodeContents(host);
  const atEnd = offset === text.length || (offset > 0 && /\s/.test(text.data[offset]!));
  range.setEnd(text, atEnd ? offset : offset + 1);
  const pos = scope.text.offset(leaf, range.toString(), atEnd ? "end" : "start");
  return { pos: pos ?? (isCell(host) ? scope.text.cellEnd(leaf.start) : leaf.start), top: box.top };
}

const isCell = (host: HTMLElement): boolean => host.matches("td,th");
const outside = (at: number, from: number, to: number): number => Math.max(from - at, at - to, 0);
const within = (at: number, from: number, to: number): number => Math.max(from + 1, Math.min(to - 1, at));

/**
 * Where a press in a block puts the cursor; undefined beside its words. A cell is as wide as its column and as high as
 * its row, and all of it is a place to write in: beside its words a press goes to the nearest of them.
 */
export function caretAt(host: HTMLElement, scope: DocReadingScope, x: number, y: number): EditPoint | undefined {
  const leaf = scope.blockById(host.dataset.docBlock);
  if (!leaf) return undefined;
  const hit = caretOn(host, scope, leaf, x, y);
  if (hit || !isCell(host)) return hit;
  const words = document.createRange();
  words.selectNodeContents(host);
  const [near] = [...words.getClientRects()]
    .filter((box) => box.width > 0)
    .toSorted((a, b) => outside(y, a.top, a.bottom) - outside(y, b.top, b.bottom) || outside(x, a.left, a.right) - outside(x, b.left, b.right));
  return (near && caretOn(host, scope, leaf, within(x, near.left, near.right), (near.top + near.bottom) / 2)) ?? {
    pos: scope.text.cellEnd(leaf.start),
    top: host.getBoundingClientRect().top + parseFloat(getComputedStyle(host).paddingTop),
  };
}

export function firstVisibleBlock(prose: HTMLElement | null, scope: DocReadingScope): EditPoint {
  if (!prose) return { pos: 0 };
  const top = Math.max(prose.closest("article")?.getBoundingClientRect().top ?? 0, prose.closest(".doc-reader")?.getBoundingClientRect().top ?? 0);
  for (const host of prose.querySelectorAll<HTMLElement>("[data-doc-block]")) {
    const rect = host.getBoundingClientRect();
    const leaf = scope.blockById(host.dataset.docBlock);
    if (rect.height && rect.bottom > top && leaf) return { pos: leaf.start, top: Math.max(top, rect.top) };
  }
  return { pos: 0 };
}
