/**
 * A Doc's blocks, and who last changed each (docs/DESIGN.md §4.3).
 *
 * Blocks are cut from the Markdown syntax tree (`unified` + `remark-parse`) at each top-level node's
 * `position.start.offset .. end.offset`, never at blank lines (`\n\n`), so a fenced code block or a nested list
 * stays whole and the text is kept exactly as written. Lists and tables are cut one level further, an item or a
 * row each: people change one item of a list, and whoever wrote the others should keep them.
 *
 * Who last changed each block is materialized in `doc_versions.block_blame` as `[{ sha1, author_id, ver }]`.
 * A block whose text is unchanged inherits its entry from the version before, matched by `sha1`, so deciding
 * who wrote what needs only the latest version's row, read under the Doc's lock. That is what the guard against
 * an agent's whole-Doc submit overwriting others' blocks reads (`merge.ts`, `changeDoc.ts`).
 */

import { createHash } from "node:crypto";

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { cutBlocks, type CutBlock } from "@pier/shared/protocol";

import type { BlockBlame } from "../db/schema.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

export interface Block extends CutBlock {
  /** SHA-1 of `text`. */
  readonly sha1: string;
}

export const splitBlocks = (content: string): Block[] =>
  cutBlocks(content, parser.parse(content)).map((block) => ({ ...block, sha1: createHash("sha1").update(block.text).digest("hex") }));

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
