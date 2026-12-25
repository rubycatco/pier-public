/**
 * What others saved, laid into a text someone is still writing (T-1726). It is only shown: the save sends the whole text
 * over the version it now lies on, and the server merges that under the Doc's lock, by the same rule (`docMerge.ts`).
 *
 * Nothing is laid in where that could move words under the writer's hands: when both changed one place, when the block
 * the cursor is in would not stay whole, when it reaches into what is selected, or when undo or redo would then put the
 * writer's words elsewhere. The text then stays on the version it lay on, all of it, until the cursor has moved on or the
 * writer saves and chooses.
 */

import type { ChangeSet, Text } from "@codemirror/state";

import { cutBlocks, matchTexts, mergeDocs, textStart, type CutBlock, type CutDoc } from "@pier/shared/protocol";

import type { Span } from "./docBlocks.ts";
import { parseDoc } from "./toc.ts";

export interface TextChange extends Span {
  readonly insert: string;
}

/** A change with the blocks it takes out and puts in, and the stretch from the block before it to the block after it. */
interface BlockChange extends TextChange {
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly around: Span;
}

export interface LaidIn {
  /** Apart from each other and in order, none of them reaching into the writer's own place. */
  readonly changes: readonly TextChange[];
  /** The text with them in it. */
  readonly text: string;
  /** How far the cursor moves with the words around it. */
  readonly shift: number;
}

/** The last few texts cut. Parsing is what takes the time here, and what is laid in now is what the next lies on. */
const lastCut = new Map<string, CutDoc>();

export function cutDoc(content: string): CutDoc {
  const cut = lastCut.get(content) ?? { content, blocks: cutBlocks(content, parseDoc(content)) };
  lastCut.delete(content);
  lastCut.set(content, cut);
  for (const oldest of lastCut.keys()) {
    if (lastCut.size <= 8) break;
    lastCut.delete(oldest);
  }
  return cut;
}

const ownSpan = (block: CutBlock): Span => ({ from: textStart(block), to: textStart(block) + block.text.length });
const sameBlocks = (one: CutDoc, other: CutDoc): boolean =>
  one.blocks.length === other.blocks.length && one.blocks.every((block, index) => block.text === other.blocks[index]?.text);

/**
 * What to change in `from` to make it `to`: a stretch for each run of blocks the two do not share, and what stands between.
 * New text goes in after the block above it, so a cursor at the start of the block below stays there.
 */
export function changesBetween(from: CutDoc, to: CutDoc): BlockChange[] {
  const changes: BlockChange[] = [];
  let [atFrom, atTo, blockFrom, blockTo] = [0, 0, 0, 0];
  const replace = (fromEnd: number, toEnd: number, blockFromEnd: number, blockToEnd: number): void => {
    const [old, next] = [from.content.slice(atFrom, fromEnd), to.content.slice(atTo, toEnd)];
    if (old === next) return;
    const most = Math.min(old.length, next.length);
    let tail = 0;
    while (tail < most && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
    let head = 0;
    while (head < most - tail && old[head] === next[head]) head += 1;
    changes.push({
      from: atFrom + head,
      to: fromEnd - tail,
      insert: next.slice(head, next.length - tail),
      removed: from.blocks.slice(blockFrom, blockFromEnd).map((block) => block.text),
      added: to.blocks.slice(blockTo, blockToEnd).map((block) => block.text),
      around: stretch(from, blockFrom - 1, blockFromEnd),
    });
  };
  matchTexts(from.blocks.map((block) => block.text), to.blocks.map((block) => block.text)).forEach((match, index) => {
    const [block, same] = [from.blocks[index], to.blocks[match]];
    if (block === undefined || same === undefined) return;
    const [here, there] = [ownSpan(block), ownSpan(same)];
    replace(here.from, there.from, index, match);
    [atFrom, atTo, blockFrom, blockTo] = [here.to, there.to, index + 1, match + 1];
  });
  replace(from.content.length, to.content.length, from.blocks.length, to.blocks.length);
  return changes;
}

/** From one block to another, or to the ends of the text. A table's rows are rows only with its head. */
function stretch({ content, blocks }: CutDoc, first: number, last: number): Span {
  let from = first;
  while (from > 0 && blocks[from]?.kind === "row" && !blocks[from]?.text.includes("\n")) from -= 1;
  const [above, below] = [blocks[from], blocks[last]];
  return { from: above === undefined ? 0 : ownSpan(above).from, to: below === undefined ? content.length : ownSpan(below).to };
}

export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let next = "";
  let at = 0;
  for (const change of changes) {
    next += text.slice(at, change.from) + change.insert;
    at = change.to;
  }
  return next + text.slice(at);
}

/** What undo and redo would each do from here, one step after another, with the text each step leaves. */
export interface UndoSteps {
  readonly undo: readonly UndoStep[];
  readonly redo: readonly UndoStep[];
}

export interface UndoStep {
  readonly changes: ChangeSet;
  readonly before: Text;
  readonly text: Text;
}

/** Where the writer is. `from` and `to` are in the text without the empty line they made, the rest in the text as it is. */
interface Place extends Span {
  /** The text without that line, which is what is merged. */
  readonly plain: CutDoc;
  /** How much longer that line makes the text. */
  readonly extra: number;
  /** What is above ends by here, and what is below starts from here. */
  readonly at: Span;
  /** Blocks that have to stay whole, since the cursor is on a line of theirs. */
  readonly whole: readonly CutBlock[];
  /** Between two blocks: whether something may come above the cursor there, and below it. */
  readonly between?: Span & { readonly above: boolean; readonly below: boolean };
}

function placeOf(base: CutDoc, yours: CutDoc, selection: Span): Place {
  const { content, blocks } = yours;
  const holding = (at: number) => blocks.find((block) => ownSpan(block).from <= at && at <= ownSpan(block).to);
  const [first, last] = [holding(selection.from), holding(selection.to)];
  if (selection.from < selection.to || first !== undefined) {
    const at = { from: first === undefined ? selection.from : ownSpan(first).from, to: last === undefined ? selection.to : ownSpan(last).to };
    return { ...at, plain: yours, extra: 0, at, whole: [first, last].filter((block) => block !== undefined) };
  }

  // Between two blocks, or before or after them all. An empty line the writer made there is kept out of the merge, which
  // has its own way with blank lines, and is put back where the cursor is.
  const at = selection.from;
  const next = blocks.findIndex((block) => ownSpan(block).from > at);
  const [above, below] = [blocks[(next === -1 ? blocks.length : next) - 1], next === -1 ? undefined : blocks[next]];
  const gap = { from: above === undefined ? 0 : ownSpan(above).to, to: below === undefined ? content.length : ownSpan(below).from };
  const [left, right] = [content.slice(gap.from, at), content.slice(at, gap.to)];
  const between = { above: above === undefined || left.includes("\n"), below: below === undefined || right.includes("\n") };
  const whole = [...(between.above || above === undefined ? [] : [above]), ...(between.below || below === undefined ? [] : [below])];
  const written = left + right;
  const kept = gapBefore(base, yours, next === -1 ? blocks.length : next);
  const plain = cutDoc(content.slice(0, gap.from) + kept + content.slice(gap.to));
  if (written.length > kept.length && (written.startsWith(kept) || written.endsWith(kept)) && sameBlocks(plain, yours)) {
    const span = { from: gap.from, to: gap.from + kept.length };
    return { ...span, plain, extra: written.length - kept.length, at: { from: at, to: at }, whole, between: { ...span, ...between } };
  }
  return { from: at, to: at, plain: yours, extra: 0, at: { from: at, to: at }, whole, between: { ...gap, ...between } };
}

/** What stood before the block `index` of `yours` before the writer made room there: as in the base, or a plain break. */
function gapBefore(base: CutDoc, yours: CutDoc, index: number): string {
  const [above, below] = [yours.blocks[index - 1], yours.blocks[index]];
  const inBase = matchTexts(yours.blocks.map((block) => block.text), base.blocks.map((block) => block.text));
  const from = above === undefined ? -1 : (inBase[index - 1] ?? -1);
  const to = below === undefined ? base.blocks.length : (inBase[index] ?? -1);
  const [baseAbove, baseBelow] = [base.blocks[from], base.blocks[to]];
  if ((above === undefined || from !== -1) && to === from + 1) {
    return base.content.slice(baseAbove === undefined ? 0 : ownSpan(baseAbove).to, baseBelow === undefined ? base.content.length : ownSpan(baseBelow).from);
  }
  if (above === undefined) return "";
  if (below === undefined) return base.blocks.at(-1)?.after ?? "";
  const lineBreak = yours.content.includes("\r\n") ? "\r\n" : "\n";
  return above.kind !== "block" && above.kind === below.kind ? lineBreak : lineBreak.repeat(2);
}

interface Spot extends TextChange {
  readonly above: boolean;
  /** The same change once everything is undone. */
  readonly undone: TextChange;
}

/**
 * Lays `theirs`, written since `base`, into `yours`; undefined when it has to wait. `base` is the published text that
 * `yours` lies on, and `selection` what is selected in `yours`, or the cursor.
 */
export function layIn(base: string, theirs: string, yours: string, selection: Span, steps?: UndoSteps): LaidIn | undefined {
  const [b, t, y] = [cutDoc(base), cutDoc(theirs), cutDoc(yours)];
  const place = placeOf(b, y, selection);
  const merged = mergeDocs({ base: b, theirs: t, yours: place.plain, theirAuthorIds: [] });
  if (merged.outcome !== "merged") return undefined;
  const next = cutDoc(merged.content);
  const changes = changesBetween(place.plain, next);

  const staysWhole = (block: CutBlock): boolean => {
    // Its own text starts as far into the plain text as into the other: only what is around the cursor is longer.
    const { from } = ownSpan(block);
    const start = from > place.from ? from - place.extra : from;
    const moved = start + changes.reduce((sum, change) => (change.to <= start ? sum + change.insert.length - (change.to - change.from) : sum), 0);
    return next.blocks.some((each) => ownSpan(each).from === moved && each.text === block.text && each.kind === block.kind);
  };
  if (!place.whole.every(staysWhole)) return undefined;

  const spots = changes.map((change) => spotsFor(change, place, yours, steps));
  if (spots.some((each) => each.length === 0)) return undefined;
  const firsts = spots.flatMap((each) => each.slice(0, 1));
  // Where one of them may go in at more than one spot, the text is the same, but not what undo makes of it.
  const tries = [firsts, spots.flatMap((each) => each.slice(-1)), ...spots.flatMap((each, index) => each.slice(1).map((spot) => firsts.with(index, spot)))];
  const start = steps?.undo.at(-1)?.text.toString();
  const picked = start === undefined ? firsts : tries.find((each) => comesBack(each, b, t, start));
  if (picked === undefined) return undefined;
  return {
    changes: picked.map(({ from, to, insert }) => ({ from, to, insert })),
    text: applyChanges(yours, picked),
    shift: picked.reduce((sum, spot) => (spot.above ? sum + spot.insert.length - (spot.to - spot.from) : sum), 0),
  };
}

/** Where in `yours` a change to the plain text may go in: clear of the writer's place, and of all undo and redo would do. */
function spotsFor(change: BlockChange, place: Place, yours: string, steps: UndoSteps | undefined): Spot[] {
  const same = slides(change, place.plain.content);
  const [first, last] = [same[0] ?? change, same.at(-1) ?? change];
  const { between, extra, at } = place;
  const here = between !== undefined && first.from >= between.from && last.to <= between.to;
  const above = first.to <= place.from && (!here || between.above) ? slides(first, yours).filter((spot) => spot.to <= at.from) : [];
  const below =
    last.from >= place.to && (!here || between.below)
      ? slides({ ...last, from: last.from + extra, to: last.to + extra }, yours).filter((spot) => spot.from >= at.to).toReversed()
      : [];
  const around = {
    from: change.around.from > place.from ? change.around.from + extra : change.around.from,
    to: change.around.to >= place.from ? change.around.to + extra : change.around.to,
  };
  return [...above.map((spot) => ({ ...spot, above: true })), ...below.map((spot) => ({ ...spot, above: false }))].flatMap((spot) => {
    const undone = follow({ ...change, ...spot, around }, steps?.undo ?? []);
    return undone === undefined || follow({ ...change, ...spot, around }, steps?.redo ?? []) === undefined ? [] : [{ ...spot, undone }];
  });
}

/** An insertion at each spot, from the top, where it makes the same text: before or after the blank line it goes in at. */
function slides(change: TextChange, text: string): TextChange[] {
  if (change.from !== change.to) return [change];
  const all = [change];
  for (let { from: at, insert } = change; at > 0 && insert.at(-1) === text[at - 1] && /\s/.test(text[at - 1] ?? "");) {
    insert = insert.slice(-1) + insert.slice(0, -1);
    at -= 1;
    all.unshift({ from: at, to: at, insert });
  }
  for (let { from: at, insert } = change; insert !== "" && insert[0] === text[at] && /\s/.test(insert[0] ?? "");) {
    insert = insert.slice(1) + insert.slice(0, 1);
    at += 1;
    all.push({ from: at, to: at, insert });
  }
  return all;
}

/**
 * The change after each of the steps; undefined when one of them gets in its way:
 * - It brings text back at the same spot. The editor puts that after what came in, maybe in the middle of an answer.
 * - It leaves other blocks than the writer's own with theirs put in or taken out: it writes into a block they changed,
 *   where a save would have asked the writer to choose, or takes away the line breaks that keep two apart.
 */
function follow({ from, to, insert, removed, added, around }: BlockChange, steps: readonly UndoStep[]): TextChange | undefined {
  let { from: first, to: last } = around;
  for (const { changes, before, text } of steps) {
    let [apart, near] = [true, false];
    changes.iterChanges((start, end, now, _end, inserted) => {
      if ((start < to && from < end) || (insert !== "" && inserted.length > 0 && start <= to && from <= end)) apart = false;
      const wordsOnly = removed.length === 0 && inserted.lines === 1 && withinWords(before, start, end) && withinWords(text, now, now + inserted.length);
      if (start <= last && first <= end && !wordsOnly) near = true;
    });
    if (!apart) return undefined;
    from = changes.mapPos(from, 1);
    to = Math.max(from, changes.mapPos(to, -1));
    [first, last] = [changes.mapPos(first, -1), changes.mapPos(last, 1)];
    if (!near) continue;
    const [start, end] = outToBlankLines(text, first, last);
    const mine = blocksOf(text.sliceString(start, end));
    const both = blocksOf(text.sliceString(start, from) + insert + text.sliceString(to, end));
    if (!mine.concat("").some((_, at) => sameTexts([...mine.slice(0, at), ...added, ...mine.slice(at + removed.length)], both) && sameTexts(mine.slice(at, at + removed.length), removed))) return undefined;
  }
  return { from, to, insert };
}

/**
 * Whether a range lies in one line, after its first letter, where nothing begins or ends a block: neither side of a table
 * cell nor a tag. What is written there leaves every block where it was, so it needs no parsing: most of typing is that.
 */
function withinWords(text: Text, from: number, to: number): boolean {
  const line = text.lineAt(from);
  const lead = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\p{L}/u.exec(line.text);
  return lead !== null && to <= line.to && from >= line.from + lead[0].length && !/[|<>]/.test(line.text);
}

/** A stretch as far as the blank lines around it, since a line next to it may now be part of its first or last block. */
function outToBlankLines(text: Text, from: number, to: number): [number, number] {
  const above = text.sliceString(Math.max(0, from - 4_000), from);
  const below = text.sliceString(to, to + 4_000);
  const start = [...above.matchAll(/\n[ \t]*\r?\n/g)].at(-1);
  const end = /\n[ \t]*\r?\n/.exec(below);
  return [from - above.length + (start === undefined ? 0 : start.index + start[0].length), to + (end?.index ?? below.length)];
}

const blocksOf = (content: string): string[] => cutBlocks(content, parseDoc(content)).map((block) => block.text);
const sameTexts = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((text, index) => text === other[index]);

/** Whether undoing all of the writer's steps leaves what others saved, block for block, or to the letter if it began there. */
function comesBack(spots: readonly Spot[], base: CutDoc, theirs: CutDoc, start: string): boolean {
  const undone = applyChanges(start, spots.map((spot) => spot.undone));
  if (start === base.content) return undone === theirs.content;
  const merged = mergeDocs({ base, theirs, yours: cutDoc(start), theirAuthorIds: [] });
  return merged.outcome === "merged" && sameBlocks(cutDoc(undone), cutDoc(merged.content));
}
