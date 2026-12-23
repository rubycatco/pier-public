/**
 * Block-level three-way merge of a whole-Doc submission (docs/DESIGN.md §4.3).
 *
 * The submission ("yours") was written over a base version; the Doc may have
 * changed since ("theirs"). Blocks are matched by their text across the three,
 * and between blocks that all three share, each stretch is settled on its own:
 * changed on one side only, that side wins; changed alike on both, either;
 * text added at the same place on both, both, theirs first; changed otherwise
 * on both, a conflict. Text is never re-rendered: every block is copied as it
 * was written, with the whitespace that followed it where it came from.
 */

import { splitBlocks, type Block } from "./blocks.ts";

/** Above this many cells the matching gives up on a stretch and treats it as wholly changed. */
const MAX_MATCH_CELLS = 16_000_000;

interface Piece {
  readonly text: string;
  readonly kind: Block["kind"];
  /** Where the block is in theirs and in yours, when it is in them, with what followed it there. */
  readonly theirs?: { readonly index: number; readonly after: string };
  readonly yours?: { readonly index: number; readonly after: string };
  /** For a block neither side changed: what followed it in the base. */
  readonly baseAfter?: string;
}

export interface MergeConflict {
  readonly base: string;
  readonly theirs: string;
  readonly theirAuthorIds: readonly string[];
  readonly yours: string;
  /** The base block where the conflict starts: where it is, whatever else changes, since a retry keeps its base. */
  readonly baseBlock: number;
}

/** Text others wrote last that the submission would change or remove. */
export interface OthersText {
  readonly text: string;
  readonly authorIds: readonly string[];
  readonly yours: string;
}

export type MergeResult =
  | { readonly outcome: "merged"; readonly content: string; readonly kept: readonly OthersText[] }
  | { readonly outcome: "conflict"; readonly conflicts: readonly MergeConflict[] }
  | { readonly outcome: "overwrites"; readonly overwrites: readonly OthersText[] };

export interface MergeInput {
  readonly base: string;
  readonly theirs: string;
  readonly yours: string;
  /** Who last changed each block of `theirs`, in the order `splitBlocks` gives them. */
  readonly theirAuthorIds: readonly string[];
  /**
   * For an agent: changing or removing a block someone else wrote last is
   * refused, or with `keepOthers`, that stretch is left as it is.
   */
  readonly guard?: { readonly submitterId: string; readonly keepOthers: boolean } | undefined;
  /** Which side to take in conflicts, named by their text and the base block they start at, from an earlier refusal. */
  readonly resolutions?:
    | readonly { readonly theirs: string; readonly yours: string; readonly base_block: number; readonly take: "theirs" | "yours" }[]
    | undefined;
}

export function mergeDoc({ base, theirs, yours, theirAuthorIds, guard, resolutions = [] }: MergeInput): MergeResult {
  const [b, t, y] = [splitBlocks(base), splitBlocks(theirs), splitBlocks(yours)];
  const toTheirs = matchBlocks(b, t);
  const toYours = matchBlocks(b, y);

  const pieces: Piece[] = [];
  const conflicts: MergeConflict[] = [];
  const othersText: OthersText[] = [];
  const ofTheirs = (from: number, to: number): Piece[] =>
    t.slice(from, to).map((block, k) => ({ text: block.text, kind: block.kind, theirs: { index: from + k, after: block.after } }));
  const ofYours = (from: number, to: number): Piece[] =>
    y.slice(from, to).map((block, k) => ({ text: block.text, kind: block.kind, yours: { index: from + k, after: block.after } }));
  const authorsOf = (from: number, to: number) => [...new Set(theirAuthorIds.slice(from, to))];

  let atBase = 0;
  /** Base blocks no side changed, from where the merge is up to `to`. */
  const keepUnchanged = (to: number): void => {
    for (; atBase < to; atBase += 1) {
      const [inTheirs, inYours] = [toTheirs[atBase] ?? -1, toYours[atBase] ?? -1];
      const [theirBlock, yourBlock, baseBlock] = [t[inTheirs], y[inYours], b[atBase]];
      if (theirBlock === undefined || yourBlock === undefined || baseBlock === undefined) throw new Error("An unchanged block is missing");
      pieces.push({
        text: yourBlock.text,
        kind: yourBlock.kind,
        theirs: { index: inTheirs, after: theirBlock.after },
        yours: { index: inYours, after: yourBlock.after },
        baseAfter: baseBlock.after,
      });
    }
  };
  for (const group of groupHunks(hunksOf(toTheirs, t.length), hunksOf(toYours, y.length))) {
    keepUnchanged(group.baseFrom);
    atBase = group.baseTo;

    const theirRange = sideRange(group, group.theirs, toTheirs);
    const yourRange = sideRange(group, group.yours, toYours);
    const theirPieces = ofTheirs(...theirRange);
    const yourPieces = ofYours(...yourRange);
    const baseBlocks = b.slice(group.baseFrom, group.baseTo);
    /**
     * A changed block with where the base block it replaced is on the other side, which changed only what may
     * follow it, so `join` can take that from whichever side changed it. Only when the stretch has as many
     * blocks on every side, so each is paired with one.
     */
    const pairedWith = (piece: Piece, k: number, other: Piece[], side: "theirs" | "yours"): Piece => {
      const [otherPiece, baseBlock] = [other[k], baseBlocks[k]];
      if (other.length !== baseBlocks.length || otherPiece?.[side] === undefined || baseBlock === undefined) return piece;
      return { ...piece, [side]: otherPiece[side], baseAfter: baseBlock.after };
    };
    if (group.yours.length === 0) {
      pieces.push(...(theirPieces.length === baseBlocks.length ? theirPieces.map((piece, k) => pairedWith(piece, k, yourPieces, "yours")) : theirPieces));
    } else if (group.theirs.length === 0) {
      // Only the submission changed these blocks. Its blocks stand in for theirs one for one, in order; what
      // is left over on its side was added, on theirs removed. Each pair, addition and removal is judged on its own.
      const paired = Math.min(theirPieces.length, yourPieces.length);
      const parts = [
        ...Array.from({ length: paired }, (_, k) => [k, k + 1, k, k + 1] as const),
        [paired, theirPieces.length, paired, yourPieces.length] as const,
      ];
      for (const [from, to, yoursFrom, yoursTo] of parts) {
        const [mine, as] = [yourPieces.slice(yoursFrom, yoursTo), theirPieces.slice(from, to)];
        if (mine.length === 0 && as.length === 0) continue;
        const authorIds = authorsOf(theirRange[0] + from, theirRange[0] + to).filter((id) => id !== guard?.submitterId);
        const [yourPiece] = mine;
        const yoursPaired = to - from === 1 && mine.length === 1 && yourPiece !== undefined ? [pairedWith(yourPiece, from, theirPieces, "theirs")] : mine;
        if (guard !== undefined && authorIds.length > 0) {
          othersText.push({ text: join(as), authorIds, yours: join(mine) });
          pieces.push(...(guard.keepOthers ? as : yoursPaired));
        } else {
          pieces.push(...yoursPaired);
        }
      }
    } else if (shas(t, ...theirRange) === shas(y, ...yourRange)) {
      // Changed alike on both, block for block. What follows each block comes from the side that changed it
      // from the base, when the base had as many blocks there to say; otherwise from theirs.
      theirPieces.forEach((piece, k) => {
        const yourPiece = yourPieces[k];
        if (yourPiece?.yours === undefined) throw new Error("A block changed alike is missing");
        const baseAfter = baseBlocks.length === theirPieces.length ? baseBlocks[k]?.after : yourPiece.yours.after;
        pieces.push({ ...piece, yours: yourPiece.yours, ...(baseAfter === undefined ? {} : { baseAfter }) });
      });
    } else if (group.baseFrom === group.baseTo) {
      // Both added text at the same place: neither changed a block, so both stay.
      pieces.push(...theirPieces, ...yourPieces);
    } else {
      const theirText = join(theirPieces);
      const yourText = join(yourPieces);
      const conflict: MergeConflict = {
        base: join(b.slice(group.baseFrom, group.baseTo).map((block) => ({ text: block.text, kind: block.kind }))),
        theirs: theirText,
        theirAuthorIds: authorsOf(...theirRange),
        yours: yourText,
        baseBlock: group.baseFrom,
      };
      const take = resolutions.find(
        (resolution) => resolution.theirs === conflict.theirs && resolution.yours === conflict.yours && resolution.base_block === conflict.baseBlock,
      )?.take;
      const others = conflict.theirAuthorIds.filter((id) => id !== guard?.submitterId);
      if (take === "theirs") {
        pieces.push(...theirPieces);
      } else if (take === "yours" && guard !== undefined && others.length > 0) {
        // Taking its own side over what others wrote is, for an agent, overwriting them.
        othersText.push({ text: conflict.theirs, authorIds: others, yours: conflict.yours });
        pieces.push(...(guard.keepOthers ? theirPieces : yourPieces));
      } else if (take === "yours") {
        pieces.push(...yourPieces);
      } else {
        conflicts.push(conflict);
      }
    }
  }
  keepUnchanged(b.length);

  if (conflicts.length > 0) return { outcome: "conflict", conflicts };
  if (guard !== undefined && !guard.keepOthers && othersText.length > 0) return { outcome: "overwrites", overwrites: othersText };
  // What comes before the first block and after the last is taken from the side that changed it.
  const [yourLead, yourTrail] = [leadOf(yours, y), y.at(-1)?.after ?? ""];
  const lead = yourLead === leadOf(base, b) ? leadOf(theirs, t) : yourLead;
  const trail = pieces.length === 0 || yourTrail === (b.at(-1)?.after ?? "") ? (t.at(-1)?.after ?? "") : yourTrail;
  return { outcome: "merged", content: lead + join(pieces) + (pieces.length === 0 ? "" : trail), kept: othersText };
}

const shas = (blocks: readonly Block[], from: number, to: number): string =>
  blocks.slice(from, to).map((block) => block.sha1).join();

/** Base blocks `[baseFrom, baseTo)` that one side replaced with its blocks `[sideFrom, sideTo)`; either may be empty. */
interface Hunk {
  readonly baseFrom: number;
  readonly baseTo: number;
  readonly sideFrom: number;
  readonly sideTo: number;
}

interface Group {
  readonly baseFrom: number;
  readonly baseTo: number;
  readonly theirs: readonly Hunk[];
  readonly yours: readonly Hunk[];
}

/** The stretches where a side differs from the base, given which block of the side each base block is matched with. */
function hunksOf(match: readonly number[], sideLength: number): Hunk[] {
  const hunks: Hunk[] = [];
  let [atBase, atSide] = [0, 0];
  for (;;) {
    let next = atBase;
    while (next < match.length && match[next] === -1) next += 1;
    const sideTo = next < match.length ? (match[next] ?? -1) : sideLength;
    if (next > atBase || sideTo > atSide) hunks.push({ baseFrom: atBase, baseTo: next, sideFrom: atSide, sideTo });
    if (next >= match.length) return hunks;
    [atBase, atSide] = [next + 1, sideTo + 1];
  }
}

/**
 * Hunks of both sides put together where they touch the same base blocks, or
 * add text at the same place. Changes to neighbouring blocks stay apart: that
 * is what merging block by block is for.
 */
function groupHunks(theirs: readonly Hunk[], yours: readonly Hunk[]): Group[] {
  const all = [...theirs.map((hunk) => ({ hunk, side: "theirs" as const })), ...yours.map((hunk) => ({ hunk, side: "yours" as const }))]
    .toSorted((a, z) => a.hunk.baseFrom - z.hunk.baseFrom || a.hunk.baseTo - z.hunk.baseTo);
  const groups: { baseFrom: number; baseTo: number; theirs: Hunk[]; yours: Hunk[] }[] = [];
  for (const { hunk, side } of all) {
    const last = groups.at(-1);
    const touches =
      last !== undefined &&
      ((hunk.baseFrom < last.baseTo && last.baseFrom < hunk.baseTo) ||
        (hunk.baseFrom === hunk.baseTo && last.baseFrom === last.baseTo && hunk.baseFrom === last.baseFrom) ||
        (hunk.baseFrom === hunk.baseTo && last.baseFrom < hunk.baseFrom && hunk.baseFrom < last.baseTo) ||
        (last.baseFrom === last.baseTo && hunk.baseFrom < last.baseFrom && last.baseFrom < hunk.baseTo));
    if (last !== undefined && touches) {
      last.baseFrom = Math.min(last.baseFrom, hunk.baseFrom);
      last.baseTo = Math.max(last.baseTo, hunk.baseTo);
      last[side].push(hunk);
    } else {
      groups.push({ baseFrom: hunk.baseFrom, baseTo: hunk.baseTo, theirs: side === "theirs" ? [hunk] : [], yours: side === "yours" ? [hunk] : [] });
    }
  }
  return groups;
}

/**
 * The blocks of a side that stand for the group's base blocks: its hunks, and
 * the base blocks around them, which that side kept and so are matched in order.
 */
function sideRange(group: Group, hunks: readonly Hunk[], match: readonly number[]): [number, number] {
  const [first, last] = [hunks[0], hunks.at(-1)];
  if (first === undefined || last === undefined) {
    // The side changed nothing here: every base block of the group is matched.
    if (group.baseFrom === group.baseTo) return [0, 0];
    const from = match[group.baseFrom] ?? -1;
    return [from, from + group.baseTo - group.baseFrom];
  }
  return [first.sideFrom - (first.baseFrom - group.baseFrom), last.sideTo + (group.baseTo - last.baseTo)];
}


/** What comes before the first block: blank lines, or the whole text when it has no blocks. */
function leadOf(content: string, blocks: readonly Block[]): string {
  const first = blocks[0];
  return first === undefined ? content : content.slice(0, first.end - first.text.length - first.after.length);
}

/** A table's header row, which carries its delimiter line: a table starts there, after a blank line. */
const isTableHead = (piece: Piece): boolean => piece.kind === "row" && piece.text.includes("\n");

/**
 * The pieces as text. Between two pieces that followed each other in theirs or
 * in yours goes what was between them there; in both, yours unless only theirs
 * changed it since the base (a blank line that loosens a list, say). Between two that did not, a blank
 * line, unless both are items or rows, which a single line break keeps in one
 * list or table: a paragraph after a single line break would become part of the
 * list item before it.
 */
function join(pieces: readonly Piece[]): string {
  let text = "";
  pieces.forEach((piece, index) => {
    text += piece.text;
    const next = pieces[index + 1];
    const after = piece.yours?.after ?? piece.theirs?.after ?? "";
    if (next === undefined) {
      // The end of the text is the caller's to add.
    } else if (piece.yours !== undefined && next.yours?.index === piece.yours.index + 1) {
      const theirsOnly = piece.theirs !== undefined && next.theirs?.index === piece.theirs.index + 1 && piece.yours.after === piece.baseAfter;
      text += theirsOnly ? (piece.theirs?.after ?? "") : piece.yours.after;
    } else if (piece.theirs !== undefined && next.theirs?.index === piece.theirs.index + 1) {
      text += piece.theirs.after;
    } else if (piece.kind !== "block" && piece.kind === next.kind && !isTableHead(next)) {
      text += after === "" ? "\n" : after;
    } else {
      text += /\n[ \t]*\n/.test(after) ? after : "\n\n";
    }
  });
  return text;
}

/**
 * For each block of `from`, the index of the block of `to` it is paired with in
 * a longest common sequence of block texts, or -1.
 */
export function matchBlocks(from: readonly Pick<Block, "sha1">[], to: readonly Pick<Block, "sha1">[]): number[] {
  const matched = from.map(() => -1);
  let head = 0;
  while (head < from.length && head < to.length && from[head]?.sha1 === to[head]?.sha1) {
    matched[head] = head;
    head += 1;
  }
  let tail = 0;
  while (
    tail < from.length - head &&
    tail < to.length - head &&
    from[from.length - 1 - tail]?.sha1 === to[to.length - 1 - tail]?.sha1
  ) {
    matched[from.length - 1 - tail] = to.length - 1 - tail;
    tail += 1;
  }

  const [rows, columns] = [from.length - head - tail, to.length - head - tail];
  if (rows === 0 || columns === 0 || (rows + 1) * (columns + 1) > MAX_MATCH_CELLS) return matched;
  // lengths[i][j]: the longest common sequence of the middles of `from` from i and `to` from j.
  const width = columns + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        from[head + i]?.sha1 === to[head + j]?.sha1
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0);
    }
  }
  let [i, j] = [0, 0];
  while (i < rows && j < columns) {
    if (from[head + i]?.sha1 === to[head + j]?.sha1) {
      matched[head + i] = head + j;
      [i, j] = [i + 1, j + 1];
    } else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matched;
}
