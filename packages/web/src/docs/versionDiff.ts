/**
 * What changed in a Doc between two of its versions, for the Changes view of its page (T-1270).
 *
 * Both versions come cut into the server's blocks (`DocBlockDto`: a list item, a table row or any other top-level
 * node each). Blocks are compared first, by their text; inside a region of changed blocks the removed and added
 * blocks that read alike are paired, and only a pair is compared word by word (`passageDiff`). Every step has a
 * budget, so a rewrite of a 100,000-character Doc stays a short task on the browser's main thread: past a budget,
 * blocks are shown whole as removed and added instead of compared more finely.
 */

import { diffArrays } from "diff";

import type { DocBlockDto } from "@pier/shared/protocol";

import { passageDiff, type PassagePart } from "./passageDiff.ts";

/**
 * A block of one version: its text without the blank lines before it and the whitespace after it, and where that
 * text is in the version. Indentation stays: four spaces make a paragraph a code block.
 */
export interface VersionBlock {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** It is one of the version's headings: it opens a section. */
  readonly heading?: boolean | undefined;
}

export type VersionDiffRow =
  | { readonly kind: "same"; readonly before: VersionBlock; readonly after: VersionBlock }
  | { readonly kind: "removed"; readonly before: VersionBlock }
  | { readonly kind: "added"; readonly after: VersionBlock }
  | {
      readonly kind: "changed";
      readonly before: VersionBlock;
      readonly after: VersionBlock;
      /** Both texts, word by word: what is not `added` is `before`, what is not `removed` is `after`. */
      readonly parts: readonly PassagePart[];
    };

export interface VersionDiffHunk {
  readonly kind: "hunk";
  /** The changed rows with up to `CONTEXT_BLOCKS` unchanged ones on each side. */
  readonly rows: readonly VersionDiffRow[];
  /**
   * The heading of the section the hunk's first change is in: in the newer version, or for a hunk that only removes,
   * in the earlier one, where the removed text was. None for the opening, before the first heading.
   */
  readonly section: { readonly in: "before" | "after"; readonly block: VersionBlock } | undefined;
  /**
   * The newer version's text to show the hunk at: what it changed or added. A hunk that only removes points at a
   * block still there from the same section, else at the one next to where the removed text was; none when the
   * newer version has no text left.
   */
  readonly target: { readonly start: number; readonly end: number } | undefined;
}

/** Unchanged blocks between hunks, folded until the reader opens them. */
export interface VersionDiffGap {
  readonly kind: "gap";
  readonly rows: readonly VersionDiffRow[];
}

export interface VersionDiff {
  readonly pieces: readonly (VersionDiffHunk | VersionDiffGap)[];
  /** Changed, removed and added rows: a pair compared word by word counts once. */
  readonly changes: number;
}

/** Unchanged blocks shown before and after each change. */
export const CONTEXT_BLOCKS = 1;

/** The most block edits compared in order; a larger rewrite is one region from its first to its last changed block. */
export const MAX_BLOCK_EDITS = 400;
/**
 * The most removed × added blocks in one region that are paired by likeness in any order; in a larger region a
 * removed block can pair only with the added block at the same place, and only the first `MAX_PAIRING_CELLS` such.
 */
export const MAX_PAIRING_CELLS = 2_500;
/** How alike (Dice coefficient of character pairs, 0 to 1) a removed and an added block must be to pair. */
export const MIN_PAIR_LIKENESS = 0.4;
/** Only this many characters from the start of a block are used to judge likeness. */
const LIKENESS_PREFIX = 500;
/** Milliseconds from the start of a diff after which pairs are no longer compared word by word, but shown whole. */
export const WORD_DIFF_MS = 40;

/**
 * The blocks of one version, as `GET /api/docs/:ref` gives them, with blank ones left out. `headings` are where the
 * version's headings start (`DocOutline.headings`' `startOffset`).
 */
export function versionBlocks(
  content: string,
  blocks: readonly Pick<DocBlockDto, "start" | "end">[],
  headings: readonly number[] = [],
): VersionBlock[] {
  const opening = headings.toSorted((left, right) => left - right);
  let next = 0;
  return blocks.flatMap(({ start, end }) => {
    while (next < opening.length && opening[next]! < start) next += 1;
    const heading = next < opening.length && opening[next]! < end;
    const share = content.slice(start, end);
    const lines = share.replace(/^(?:[ \t]*\n)+/, "");
    const text = lines.trimEnd();
    if (text === "") return [];
    const at = start + share.length - lines.length;
    return [{ text, start: at, end: at + text.length, ...(heading ? { heading } : {}) }];
  });
}

/** `now` is the clock for `WORD_DIFF_MS`, in milliseconds. */
export function diffVersions(
  before: readonly VersionBlock[],
  after: readonly VersionBlock[],
  now: () => number = () => performance.now(),
): VersionDiff {
  const rows = compareBlocks(before, after, { now, until: now() + WORD_DIFF_MS });
  const changes = rows.filter((row) => row.kind !== "same").length;
  return { pieces: foldUnchanged(rows), changes };
}

interface WordBudget {
  now(): number;
  /** When word-by-word comparisons stop. */
  readonly until: number;
}

function compareBlocks(before: readonly VersionBlock[], after: readonly VersionBlock[], budget: WordBudget): VersionDiffRow[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head]!.text === after[head]!.text) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail]!.text === after[after.length - 1 - tail]!.text
  ) {
    tail += 1;
  }

  const rows: VersionDiffRow[] = [];
  const same = (from: number, to: number, offset: number) => {
    for (let index = from; index < to; index += 1) rows.push({ kind: "same", before: before[index]!, after: after[index + offset]! });
  };
  same(0, head, 0);

  const middleBefore = before.slice(head, before.length - tail);
  const middleAfter = after.slice(head, after.length - tail);
  const edits = diffArrays(
    middleBefore.map((block) => block.text),
    middleAfter.map((block) => block.text),
    { maxEditLength: MAX_BLOCK_EDITS },
  );
  if (edits === undefined) {
    rows.push(...region(middleBefore, middleAfter, budget));
  } else {
    let inBefore = 0;
    let inAfter = 0;
    let removed: VersionBlock[] = [];
    let added: VersionBlock[] = [];
    const flush = () => {
      rows.push(...region(removed, added, budget));
      removed = [];
      added = [];
    };
    for (const edit of edits) {
      if (edit.removed) {
        removed.push(...middleBefore.slice(inBefore, inBefore + edit.count));
        inBefore += edit.count;
      } else if (edit.added) {
        added.push(...middleAfter.slice(inAfter, inAfter + edit.count));
        inAfter += edit.count;
      } else {
        flush();
        for (let index = 0; index < edit.count; index += 1) {
          rows.push({ kind: "same", before: middleBefore[inBefore + index]!, after: middleAfter[inAfter + index]! });
        }
        inBefore += edit.count;
        inAfter += edit.count;
      }
    }
    flush();
  }

  same(before.length - tail, before.length, after.length - before.length);
  return rows;
}

/** One region of changed blocks: pairs of alike blocks compared word by word, the others removed or added whole. */
function region(removed: readonly VersionBlock[], added: readonly VersionBlock[], budget: WordBudget): VersionDiffRow[] {
  const rows: VersionDiffRow[] = [];
  let nextRemoved = 0;
  let nextAdded = 0;
  for (const [i, j] of pairAlike(removed, added)) {
    while (nextRemoved < i) rows.push({ kind: "removed", before: removed[nextRemoved++]! });
    while (nextAdded < j) rows.push({ kind: "added", after: added[nextAdded++]! });
    const before = removed[nextRemoved++]!;
    const after = added[nextAdded++]!;
    const left = budget.until - budget.now();
    if (left > 0) rows.push({ kind: "changed", before, after, parts: passageDiff(before.text, after.text, Math.ceil(left)) });
    else rows.push({ kind: "removed", before }, { kind: "added", after });
  }
  while (nextRemoved < removed.length) rows.push({ kind: "removed", before: removed[nextRemoved++]! });
  while (nextAdded < added.length) rows.push({ kind: "added", after: added[nextAdded++]! });
  return rows;
}

/**
 * Which removed block became which added one: pairs in order, chosen to be as alike as possible in total. A paragraph
 * inserted before an edited one then shows as added, not as a rewrite of the edited paragraph.
 */
export function pairAlike(removed: readonly VersionBlock[], added: readonly VersionBlock[]): [number, number][] {
  const rowsCount = removed.length;
  const columns = added.length;
  if (rowsCount === 0 || columns === 0) return [];
  if (rowsCount * columns > MAX_PAIRING_CELLS) {
    const pairs: [number, number][] = [];
    for (let index = 0; index < Math.min(rowsCount, columns, MAX_PAIRING_CELLS); index += 1) {
      if (dice(characterPairs(removed[index]!.text), characterPairs(added[index]!.text)) >= MIN_PAIR_LIKENESS) pairs.push([index, index]);
    }
    return pairs;
  }
  const removedPairs = removed.map((block) => characterPairs(block.text));
  const addedPairs = added.map((block) => characterPairs(block.text));
  const likeness = removedPairs.map((one) => addedPairs.map((other) => dice(one, other)));

  // best[i][j]: the most total likeness pairing the first i removed with the first j added blocks.
  const best = Array.from({ length: rowsCount + 1 }, () => new Float64Array(columns + 1));
  for (let i = 1; i <= rowsCount; i += 1) {
    for (let j = 1; j <= columns; j += 1) {
      const alike = likeness[i - 1]![j - 1]!;
      const paired = alike >= MIN_PAIR_LIKENESS ? best[i - 1]![j - 1]! + alike : 0;
      best[i]![j] = Math.max(best[i - 1]![j]!, best[i]![j - 1]!, paired);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = rowsCount, j = columns; i > 0 && j > 0; ) {
    const alike = likeness[i - 1]![j - 1]!;
    if (alike >= MIN_PAIR_LIKENESS && best[i]![j] === best[i - 1]![j - 1]! + alike) {
      pairs.push([i - 1, j - 1]);
      i -= 1;
      j -= 1;
    } else if (best[i]![j] === best[i - 1]![j]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return pairs.toReversed();
}

function characterPairs(text: string): Map<string, number> {
  const pairs = new Map<string, number>();
  const characters = Array.from(text.slice(0, LIKENESS_PREFIX));
  for (let index = 1; index < characters.length; index += 1) {
    const pair = characters[index - 1]! + characters[index]!;
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return pairs;
}

function dice(one: ReadonlyMap<string, number>, other: ReadonlyMap<string, number>): number {
  let total = 0;
  let shared = 0;
  for (const count of one.values()) total += count;
  for (const count of other.values()) total += count;
  if (total === 0) return 0;
  const [small, large] = one.size <= other.size ? [one, other] : [other, one];
  for (const [pair, count] of small) shared += Math.min(count, large.get(pair) ?? 0);
  return (2 * shared) / total;
}

/** Cuts the rows into hunks around the changes and folded gaps of the unchanged blocks between them. */
function foldUnchanged(rows: readonly VersionDiffRow[]): (VersionDiffHunk | VersionDiffGap)[] {
  const sections = sectionsOf(rows);
  const pieces: (VersionDiffHunk | VersionDiffGap)[] = [];
  let index = 0;
  while (index < rows.length) {
    let firstChange = index;
    while (firstChange < rows.length && rows[firstChange]!.kind === "same") firstChange += 1;
    if (firstChange === rows.length) {
      if (index < rows.length) pieces.push({ kind: "gap", rows: rows.slice(index) });
      break;
    }
    const hunkStart = Math.max(index, firstChange - CONTEXT_BLOCKS);
    if (hunkStart > index) pieces.push({ kind: "gap", rows: rows.slice(index, hunkStart) });

    // A hunk runs on while the next change is close enough that the unchanged blocks between them would show anyway.
    let lastChange = firstChange;
    for (let next = firstChange + 1; next < rows.length; next += 1) {
      if (rows[next]!.kind !== "same") {
        if (next - lastChange - 1 > 2 * CONTEXT_BLOCKS) break;
        lastChange = next;
      }
    }
    const hunkEnd = Math.min(rows.length, lastChange + 1 + CONTEXT_BLOCKS);
    pieces.push({ kind: "hunk", rows: rows.slice(hunkStart, hunkEnd), ...placeOf(rows, sections, firstChange, lastChange) });
    index = hunkEnd;
  }
  return pieces;
}

/** For each row, the row holding the heading of its section in the earlier and in the newer version; -1 for the opening. */
function sectionsOf(rows: readonly VersionDiffRow[]): { readonly before: Int32Array; readonly after: Int32Array } {
  const before = new Int32Array(rows.length);
  const after = new Int32Array(rows.length);
  let inBefore = -1;
  let inAfter = -1;
  rows.forEach((row, index) => {
    if (row.kind !== "added" && row.before.heading === true) inBefore = index;
    if (row.kind !== "removed" && row.after.heading === true) inAfter = index;
    before[index] = inBefore;
    after[index] = inAfter;
  });
  return { before, after };
}

function placeOf(
  rows: readonly VersionDiffRow[],
  sections: ReturnType<typeof sectionsOf>,
  firstChange: number,
  lastChange: number,
): Pick<VersionDiffHunk, "section" | "target"> {
  const changed = rows
    .slice(firstChange, lastChange + 1)
    .flatMap((row, offset) => (row.kind === "changed" || row.kind === "added" ? [{ row, index: firstChange + offset }] : []));
  const first = changed[0];
  const last = changed.at(-1);
  if (first !== undefined && last !== undefined) {
    const heading = sections.after[first.index]!;
    const opener = heading === -1 ? undefined : rows[heading]!;
    return {
      section: opener === undefined || opener.kind === "removed" ? undefined : { in: "after", block: opener.after },
      target: { start: first.row.after.start, end: last.row.after.end },
    };
  }

  // Only removals: name the section they were in, and show them at a block of that section still there.
  const heading = sections.before[firstChange]!;
  const opener = heading === -1 ? undefined : rows[heading]!;
  const standing = (from: number, step: 1 | -1): number | undefined => {
    for (let index = from; index >= 0 && index < rows.length; index += step) if (rows[index]!.kind !== "removed") return index;
    return undefined;
  };
  const previous = standing(firstChange - 1, -1);
  const next = standing(firstChange + 1, 1);
  const kept = [next, previous].find((index) => index !== undefined && sections.before[index] === heading) ?? next ?? previous;
  const block = kept === undefined ? undefined : rows[kept]!;
  return {
    section: opener === undefined || opener.kind === "added" ? undefined : { in: "before", block: opener.before },
    target: block === undefined || block.kind === "removed" ? undefined : { start: block.after.start, end: block.after.end },
  };
}
