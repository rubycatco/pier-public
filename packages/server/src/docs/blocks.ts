/**
 * A Doc's blocks, and who last changed each (docs/DESIGN.md §4.3).
 *
 * Blocks are cut from the Markdown syntax tree at the offsets of its nodes,
 * never at blank lines, so a fenced code block or a nested list stays whole and
 * the text is kept exactly as written. Lists and tables are cut one level
 * further, an item or a row each: people change one item of a list, and
 * whoever wrote the others should keep them.
 */

import { createHash } from "node:crypto";

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { BlockBlame } from "../db/schema.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

/** A list item, a table row, or anything else: items and rows may follow their kind after a single line break. */
export type BlockKind = "item" | "row" | "block";

export interface Block {
  /**
   * Where the block's share of the content begins and ends, in UTF-16 code
   * units. Blocks cover the content without gaps: a block runs to where the
   * next begins, the first from 0 and the last to the end.
   */
  readonly start: number;
  readonly end: number;
  /** The block's own text: its share without the text before the first block and without the whitespace after it. */
  readonly text: string;
  /** The whitespace between the block's own text and the next block, or the end. */
  readonly after: string;
  /** SHA-1 of `text`. */
  readonly sha1: string;
  readonly kind: BlockKind;
}

export function splitBlocks(content: string): Block[] {
  const tree = parser.parse(content);
  const nodes = tree.children.flatMap((node) => (node.type === "list" || node.type === "table" ? node.children : [node]));
  const spans = nodes.flatMap((node) => {
    const start = node.position?.start.offset;
    const kind: BlockKind = node.type === "listItem" ? "item" : node.type === "tableRow" ? "row" : "block";
    return start === undefined ? [] : [{ start, kind }];
  });
  return spans.map((span, index) => {
    const end = spans[index + 1]?.start ?? content.length;
    // A table's header row runs to the next row, so its delimiter line is part of it.
    const text = content.slice(span.start, end).trimEnd();
    return {
      start: index === 0 ? 0 : span.start,
      end,
      text,
      after: content.slice(span.start + text.length, end),
      sha1: createHash("sha1").update(text).digest("hex"),
      kind: span.kind,
    };
  });
}

/**
 * Who last changed each of the blocks: a block whose text a block of the
 * previous version had keeps that block's author and version; any other was
 * changed now, by `author` in `version`. Identical blocks are paired in order.
 */
export function blameBlocks(
  blocks: readonly Block[],
  previous: readonly BlockBlame[],
  change: { readonly authorId: string; readonly version: number },
): BlockBlame[] {
  // Linear even for a Doc of thousands of identical blocks: each queue grows in place and is read by a cursor.
  const unclaimed = new Map<string, { readonly entries: BlockBlame[]; next: number }>();
  for (const entry of previous) {
    const queue = unclaimed.get(entry.sha1);
    if (queue === undefined) unclaimed.set(entry.sha1, { entries: [entry], next: 0 });
    else queue.entries.push(entry);
  }
  return blocks.map((block) => {
    const queue = unclaimed.get(block.sha1);
    const kept = queue?.entries[queue.next];
    if (queue !== undefined && kept !== undefined) queue.next += 1;
    return kept ?? { sha1: block.sha1, author_id: change.authorId, ver: change.version };
  });
}
