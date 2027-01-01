/** Which blocks of a Doc others changed since a version, where they are in the text on screen, and who did (T-1726). */

import { matchTexts, type DocBlockDto } from "@pier/shared/protocol";

import type { DocBlock } from "@pier/editor/docBlocks";

interface Published {
  readonly content: string;
  readonly blocks: readonly DocBlockDto[];
}

/**
 * By the index of the block in `shown`, the blocks of `content`, which may hold words not saved yet. A block the reader
 * has changed since is theirs now and has no name.
 */
export function whoChanged(published: Published, since: number, me: string, content: string, shown: readonly DocBlock[]): ReadonlyMap<number, string> {
  const changed = published.blocks.flatMap(({ version, author }, index) => (version > since && author !== me ? [{ index, author }] : []));
  if (changed.length === 0) return new Map();
  const now = matchTexts(
    published.blocks.map(({ start, end }) => published.content.slice(start, end).trim()),
    shown.map(({ from, to }) => content.slice(from, to).trim()),
  );
  return new Map(changed.flatMap(({ index, author }): [number, string][] => {
    const at = now[index] ?? -1;
    return at === -1 ? [] : [[at, author]];
  }));
}
