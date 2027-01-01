/**
 * What stands before the words of a line in Markdown: the marks of a heading, a quote, a list item or a to-do. The
 * editor draws them as the reader sees them, so commands work on them as a whole (T-2148).
 */

export interface LinePrefix {
  readonly kind: "heading" | "quote" | "bullet" | "number" | "todo";
  /** How far into the line the words begin. */
  readonly length: number;
  readonly indent: number;
  /** `##`, `-`, `3.`, or `>` as written. */
  readonly mark: string;
  /** For a to-do: where `[ ]` begins in the line, and whether it is ticked. */
  readonly box?: number;
  readonly done?: boolean;
}

const HEADING = /^( {0,3})(#{1,6})[ \t]+/;
const QUOTE = /^( {0,3})((?:>[ \t]?)+)/;
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(\[[ xX]\](?:[ \t]+|$))?/;

export function linePrefix(text: string): LinePrefix | undefined {
  const heading = HEADING.exec(text);
  if (heading) return { kind: "heading", length: heading[0].length, indent: heading[1]!.length, mark: heading[2]! };
  const quote = QUOTE.exec(text);
  if (quote) return { kind: "quote", length: quote[0].length, indent: quote[1]!.length, mark: quote[2]!.trim() };
  const item = ITEM.exec(text);
  if (!item) return undefined;
  const [all, indent = "", mark = "", box] = item;
  if (box !== undefined) return { kind: "todo", length: all.length, indent: indent.length, mark, box: all.length - box.length, done: /x/i.test(box) };
  return { kind: /^\d/.test(mark) ? "number" : "bullet", length: all.length, indent: indent.length, mark };
}

/** Where in `text` the letter in the box of the to-do that begins at `at` is; undefined when that is no to-do. */
export function boxAt(text: string, at: number): number | undefined {
  const mark = /^(?:[-*+]|\d{1,9}[.)])[ \t]+\[(?=[ xX]\])/.exec(text.slice(at, at + 40));
  return mark === null ? undefined : at + mark[0].length;
}

/** The text with that box ticked, or not any more. */
export const ticked = (text: string, box: number): string => `${text.slice(0, box)}${text[box] === " " ? "x" : " "}${text.slice(box + 1)}`;

/** Two lines with the same shape are laid out alike, whatever they say. */
export function lineShape(text: string): string {
  const prefix = linePrefix(text);
  return prefix === undefined ? "" : `${prefix.kind}:${prefix.indent}:${prefix.kind === "heading" ? prefix.mark : ""}`;
}

/** What a mark typed at the beginning of a line and a space make of it. A Chinese input method types some of these with the same keys. */
export function typedMark(typed: string): string | undefined {
  if (/^[#＃]{1,6}$/.test(typed)) return `${"#".repeat(typed.length)} `;
  if (/^[-*+]$/.test(typed)) return "- ";
  if (/^\d{1,9}[.)。]$/.test(typed)) return `${typed.slice(0, -1)}. `;
  if (/^[>》]$/.test(typed)) return "> ";
  if (/^(?:\[ ?\]|【 ?】)$/.test(typed)) return "- [ ] ";
  if (/^(?:\[[xX]\]|【[xX]】)$/.test(typed)) return "- [x] ";
  return undefined;
}

/** The mark the next line begins with after Enter in a line with this one. */
export function nextMark(prefix: LinePrefix): string {
  const indent = " ".repeat(prefix.indent);
  if (prefix.kind === "quote") return `${indent}${prefix.mark} `;
  const number = /^(\d+)([.)])/.exec(prefix.mark);
  const mark = number === null ? prefix.mark : `${Number(number[1]) + 1}${number[2]}`;
  return `${indent}${mark} ${prefix.kind === "todo" ? "[ ] " : ""}`;
}

export interface Cell {
  readonly from: number;
  readonly to: number;
}

/**
 * Where the words of each cell of a table row stand in its line. An empty cell is the space between its bars, and a line
 * without bars right under a table is a row of one. The cell that `cursor` is in goes as far as it: after a space, the
 * next word is still to be written.
 */
export function rowCells(text: string, cursor = -1): Cell[] {
  const bars: number[] = [];
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "\\") at++;
    else if (text[at] === "|") bars.push(at);
  }
  // Without bars both of these are the whole line.
  const edges = [...(text.slice(0, bars[0]).trim() === "" ? [] : [-1]), ...bars, ...(text.slice((bars.at(-1) ?? -1) + 1).trim() === "" ? [] : [text.length])];
  return edges.slice(1).map((end, index) => {
    const start = edges[index]! + 1;
    const inside = text.slice(start, end);
    const words = inside.trim();
    const from = start + (words === "" ? Number(inside.length > 1) : inside.indexOf(words));
    const to = words === "" ? Math.max(from, end - Number(inside.length > 2)) : from + words.length;
    return { from, to: cursor > to && cursor <= end ? cursor : to };
  });
}

/** The line under a table's head. */
export const isTableRule = (text: string): boolean => /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(text) && text.includes("-");

/** Text as it can stand in a cell: on one line, and with no bar that would end it. */
export const inCell = (text: string): string =>
  text
    .replace(/[\r\n]+$/, "")
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/(\\*)\|/g, (bar, slashes: string) => (slashes.length % 2 === 1 ? bar : `${slashes}\\|`));
