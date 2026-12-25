/** The merge of a whole-Doc submission as the server does it: the shared rule, over blocks cut by its own parser. */

import { matchTexts, mergeDocs, type DocMergeInput, type DocMergeResult } from "@pier/shared/protocol";

import { splitBlocks, type Block } from "./blocks.ts";

export type MergeInput = Omit<DocMergeInput, "base" | "theirs" | "yours"> & Readonly<Record<"base" | "theirs" | "yours", string>>;

const cut = (content: string) => ({ content, blocks: splitBlocks(content) });

export type { OthersText } from "@pier/shared/protocol";

export const mergeDoc = (input: MergeInput): DocMergeResult =>
  mergeDocs({ ...input, base: cut(input.base), theirs: cut(input.theirs), yours: cut(input.yours) });

/**
 * For each block of `from`, the index of the block of `to` it is paired with in
 * a longest common sequence of block texts, or -1.
 */
export const matchBlocks = (from: readonly Pick<Block, "sha1">[], to: readonly Pick<Block, "sha1">[]): number[] =>
  matchTexts(from.map((block) => block.sha1), to.map((block) => block.sha1));
