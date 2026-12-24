/**
 * The first of what changed between two versions of a Doc, short enough to read under a message (T-1723). The Doc's own page
 * shows all of it. Unchanged blocks between changes are left out: each change names its section.
 */

import type { PassagePart } from "./passageDiff.ts";
import type { VersionDiff, VersionDiffHunk, VersionDiffRow } from "./versionDiff.ts";

export const FIRST_HUNKS = 3;
/** Once this many characters of changed blocks are shown, no other is begun, nor another change in the same block. */
export const FIRST_CHARACTERS = 1_600;
/** Of a passage added or removed whole. */
const WHOLE: Room = { characters: 700, lines: 12 };
/** Of the unchanged words before and after a change inside a block, such as one line of a long code block. */
const AROUND: Room = { characters: 160, lines: 2 };
/** A cut looks this far for a space, so that it does not fall inside a word. */
const WORD = 24;

interface Room {
  readonly characters: number;
  readonly lines: number;
}

export interface BriefDiff {
  readonly hunks: readonly VersionDiffHunk[];
  /** Changed blocks left out. */
  readonly more: number;
  /** Words of a changed block shown are left out. */
  readonly cut: boolean;
}

export const hunksOf = ({ pieces }: VersionDiff): VersionDiffHunk[] => pieces.filter((piece) => piece.kind === "hunk");

export function briefDiff(diff: VersionDiff): BriefDiff {
  const hunks: VersionDiffHunk[] = [];
  let [shown, characters, cut] = [0, 0, false];
  for (const hunk of hunksOf(diff).slice(0, FIRST_HUNKS)) {
    if (characters >= FIRST_CHARACTERS) break;
    const rows: VersionDiffRow[] = [];
    for (const row of hunk.rows) {
      if (row.kind === "same") {
        // The change is shown under its section's name already.
        if (row.after.heading !== true) rows.push(row);
        continue;
      }
      if (characters >= FIRST_CHARACTERS) break;
      const brief = briefRow(row, FIRST_CHARACTERS - characters);
      rows.push(brief);
      shown += 1;
      cut ||= brief !== row;
      characters += lengthOf(brief);
    }
    hunks.push({ ...hunk, rows });
  }
  return { hunks, more: diff.changes - shown, cut };
}

function lengthOf(row: VersionDiffRow): number {
  if (row.kind === "changed") return row.parts.reduce((sum, part) => sum + part.value.length, 0);
  return row.kind === "removed" ? row.before.text.length : row.after.text.length;
}

/** The row itself when all of it fits. */
function briefRow(row: Exclude<VersionDiffRow, { kind: "same" }>, room: number): VersionDiffRow {
  if (row.kind === "changed") {
    const parts = firstParts(row.parts.map((part, index) => briefPart(part, index === 0, index === row.parts.length - 1)), room);
    return parts.length === row.parts.length && parts.every((part, index) => part === row.parts[index]) ? row : { ...row, parts };
  }
  const block = row.kind === "removed" ? row.before : row.after;
  const text = upTo(block.text);
  if (text === block.text) return row;
  return row.kind === "removed" ? { ...row, before: { ...block, text } } : { ...row, after: { ...block, text } };
}

const isChange = (part: PassagePart): boolean => part.added === true || part.removed === true;

/** Many small changes in one block are each short, and long together: those that fit, the first one always. */
function firstParts(parts: readonly PassagePart[], room: number): readonly PassagePart[] {
  let characters = 0;
  for (const [index, part] of parts.entries()) {
    // What was taken out stays with what took its place: only unchanged words end it.
    const ends = !isChange(part) && characters >= room && parts.slice(0, index).some(isChange) && parts.slice(index).some(isChange);
    if (ends) return [...parts.slice(0, index), { value: " …" }];
    characters += part.value.length;
  }
  return parts;
}

function briefPart(part: PassagePart, first: boolean, last: boolean): PassagePart {
  const { value } = part;
  if (isChange(part)) {
    const text = upTo(value);
    return text === value ? part : { ...part, value: text };
  }
  const before = first ? "" : headOf(value, AROUND);
  const after = last ? "" : tailOf(value, AROUND);
  if (isNearlyAll(before.length + after.length, value)) return part;
  return { ...part, value: `${before}${before === "" ? "" : " "}…${after === "" ? "" : " "}${after}` };
}

/** A cut that saves a line or two is not worth a press to undo. */
const isNearlyAll = (kept: number, text: string): boolean => kept >= text.length * 0.8;

function upTo(text: string): string {
  const head = headOf(text, WHOLE);
  return isNearlyAll(head.length, text) ? text : `${head} …`;
}

function headOf(text: string, { characters, lines }: Room): string {
  let end = text.length;
  if (end > characters) {
    const space = text.slice(characters - WORD, characters).search(/\s\S*$/);
    end = space === -1 ? characters : characters - WORD + space;
    if (splitsPair(text, end)) end -= 1;
  }
  return text.slice(0, end).split("\n").slice(0, lines).join("\n");
}

function tailOf(text: string, { characters, lines }: Room): string {
  let start = Math.max(0, text.length - characters);
  if (start > 0) {
    const space = text.slice(start, start + WORD).search(/\s/);
    if (space !== -1) start += space + 1;
    else if (splitsPair(text, start)) start += 1;
  }
  return text.slice(start).split("\n").slice(-lines).join("\n");
}

/** Whether cutting at `at` would leave half of a character outside the basic plane, such as an emoji. */
const splitsPair = (text: string, at: number): boolean => /^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(at - 1, at + 1));
