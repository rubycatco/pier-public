/**
 * Reads Markdown as the page draws it, and finds the paragraph, list item or row behind each element of the page.
 *
 * It parses with the same `remark-parse` and `remark-gfm` as the renderer, so what stands in a code block or a quote is
 * never taken for something else.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { DocBlock } from "./docBlocks.ts";
import type { DocText } from "./docText.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

export interface MdastNode {
  readonly type: string;
  readonly depth?: number;
  readonly value?: string;
  readonly alt?: string | null;
  readonly label?: string | null;
  readonly identifier?: string;
  readonly children?: readonly MdastNode[];
  readonly position?: {
    readonly start?: { readonly offset?: number };
    readonly end?: { readonly offset?: number };
  };
}

/** Minimal structural shape of a HAST node after `rehype-sanitize`. */
export interface DocHastNode {
  readonly type: string;
  properties?: Record<string, unknown> | undefined;
  readonly tagName?: string | undefined;
  readonly value?: string | undefined;
  readonly children?: readonly DocHastNode[] | undefined;
  readonly position?: {
    readonly start?: { readonly offset?: number | undefined } | undefined;
    readonly end?: { readonly offset?: number | undefined } | undefined;
  } | undefined;
}

export function parseDoc(content: string): MdastNode {
  return parser.parse(content) as unknown as MdastNode;
}

/** One element of the page that holds words, and where they are in the text. */
export interface PassageBlock {
  readonly blockId: string;
  readonly tagName: string;
  readonly start: number;
  readonly end: number;
  readonly depth: number;
}

const BLOCK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "td", "th", "pre", "blockquote"]);

/** The elements that hold words, in reading order, each with an id of its own. */
export function passageBlocks(root: DocHastNode): (PassageBlock & { readonly node: DocHastNode })[] {
  const blocks: (PassageBlock & { readonly node: DocHastNode })[] = [];
  const walk = (node: DocHastNode, depth: number): void => {
    if (node.type === "element") {
      const tagName = node.tagName ?? "";
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (BLOCK_TAGS.has(tagName) && typeof start === "number" && typeof end === "number" && end >= start) {
        blocks.push({ node, blockId: `doc-b-${blocks.length}`, tagName, start, end, depth });
      }
    }
    for (const child of node.children ?? []) walk(child, depth + 1);
  };
  walk(root, 0);
  return blocks;
}

export function pickBestBlock<T extends { readonly start: number; readonly end: number; readonly depth: number }>(
  candidates: readonly T[],
  start: number,
  end: number,
): T | undefined {
  const overlapping = candidates.filter((block) => block.start < end && start < block.end);
  if (overlapping.length === 0) return undefined;
  const containingStart = overlapping.filter((block) => block.start <= start && start < block.end);
  const pool = containingStart.length > 0 ? containingStart : overlapping;
  return pool.toSorted((left, right) => {
    const spanDiff = left.end - left.start - (right.end - right.start);
    if (spanDiff !== 0) return spanDiff;
    return right.depth - left.depth;
  })[0];
}

/** Picks the most specific rendered block ID overlapping `[start, end)`. */
export function findBestBlockIdForSpan(
  blocks: readonly PassageBlock[],
  start: number,
  end: number,
): string | undefined {
  return pickBestBlock(blocks, start, end)?.blockId;
}

/** What the editor has to know of the text as the page draws it. */
export interface PassageScope {
  readonly blocks: readonly DocBlock[];
  readonly text: DocText;
  blockById(id: string | undefined): PassageBlock | undefined;
}
