/**
 * The text around a reference in a Doc, for a row of "Mentioned in" (T-1724): the paragraph, list item or heading it
 * is in, or its table row under the table's header, as Markdown. The places come from the parse that found the
 * reference, so nothing here guesses where a list or a table ends.
 */

import { MAX_REF_PASSAGE_LENGTH, type FoundMarkdownRef, type RefMdastNode } from "@pier/shared/protocol";

/** Where a passage is in its Markdown. Offsets only: what is kept with a parse never retains the text. */
export interface PassageRange {
  /** Where its paragraph, heading or table row starts. */
  readonly start: number;
  /** What is shown of it. Later than `start`, or with `more`, when it was too long. */
  readonly from: number;
  readonly to: number;
  readonly more: boolean;
  /** Where the table of a row starts, with its header. */
  readonly table?: number | undefined;
  /** The `[name]: https://…` its links use, which stand elsewhere in the text. */
  readonly definitions?: readonly TextSpan[] | undefined;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const spanOf = (node: RefMdastNode | undefined): TextSpan | undefined => {
  const start = node?.position?.start.offset;
  const end = node?.position?.end?.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
};

/** After a space or a mark that ends a clause. Not after a line break: the next line may start with a quote's mark. */
const BREAK = /[^\S\r\n]|[。，；、：！？]/g;

/**
 * Where a paragraph with `children` may be cut between two offsets: in its own words, never inside its links, code or
 * emphasis. Looks at nothing outside them, however long the paragraph is and however many references it has.
 */
function breaksBetween(content: string, children: readonly RefMdastNode[], earliest: number, latest: number): number[] {
  let first = 0;
  for (let end = children.length; first < end;) {
    const middle = (first + end) >> 1;
    if ((spanOf(children[middle])?.end ?? 0) <= earliest) first = middle + 1;
    else end = middle;
  }
  const breaks: number[] = [];
  for (let index = first; index < children.length; index += 1) {
    const span = spanOf(children[index]);
    if (span === undefined || span.start >= latest) break;
    if (children[index]?.type !== "text") continue;
    const from = Math.max(span.start, earliest);
    for (const match of content.slice(from, Math.min(span.end, latest)).matchAll(BREAK)) breaks.push(from + match.index + 1);
  }
  return breaks;
}

/** Where each `[name]: https://…` of a text is, by name. The first of a name counts. Few texts have any. */
export function linkDefinitions(content: string, tree: RefMdastNode): ReadonlyMap<string, TextSpan> {
  const found = new Map<string, TextSpan>();
  if (!content.includes("]:")) return found;
  const visit = (node: RefMdastNode): void => {
    const span = spanOf(node);
    // An address longer than a passage, such as a picture written out in it, stays where it is.
    if (node.type === "definition" && node.identifier !== undefined && span !== undefined && span.end - span.start <= MAX_REF_PASSAGE_LENGTH && !found.has(node.identifier)) {
      found.set(node.identifier, span);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
}

/** Where the passage around `found` is, or undefined when it is too long and may not be cut near the reference. */
export function passageRange(content: string, found: FoundMarkdownRef, definitions: ReadonlyMap<string, TextSpan>): PassageRange | undefined {
  const range = rangeAround(content, found);
  if (range === undefined || definitions.size === 0) return range;
  const used = new Set<TextSpan>();
  const visit = (node: RefMdastNode, from: number, to: number): void => {
    const span = spanOf(node);
    if (span === undefined || span.end <= from || span.start >= to) return;
    const definition = node.type === "linkReference" || node.type === "imageReference" ? definitions.get(node.identifier ?? "") : undefined;
    if (definition !== undefined) used.add(definition);
    for (const child of node.children ?? []) visit(child, from, to);
  };
  if (found.block !== undefined) visit(found.block, range.from, range.to);
  const header = found.table?.children?.[0];
  if (header !== undefined && range.table !== undefined) visit(header, 0, content.length);
  return used.size === 0 ? range : { ...range, definitions: [...used] };
}

function rangeAround(content: string, found: FoundMarkdownRef): PassageRange | undefined {
  const block = spanOf(found.block);
  if (found.block === undefined || block === undefined) return undefined;
  const { start, end } = block;
  if (found.block.type === "tableRow") {
    const head = spanOf(found.table)?.start;
    if (head === undefined || end - start > MAX_REF_PASSAGE_LENGTH) return undefined;
    return { start, from: start, to: end, more: false, table: head };
  }
  if (end - start <= MAX_REF_PASSAGE_LENGTH) return { start, from: start, to: end, more: false };

  const at = found.offset;
  if (at === undefined) return undefined;
  const earliest = at - Math.floor(MAX_REF_PASSAGE_LENGTH / 3);
  const breaks = breaksBetween(content, found.block.children ?? [], earliest, at + MAX_REF_PASSAGE_LENGTH);
  const from = earliest <= start ? start : breaks.find((each) => each <= at);
  if (from === undefined) return undefined;
  const latest = from + MAX_REF_PASSAGE_LENGTH;
  if (end <= latest) return { start, from, to: end, more: false };
  const to = breaks.findLast((each) => each <= latest && each >= at + found.text.length);
  return to === undefined ? undefined : { start, from, to, more: true };
}

const lineStart = (content: string, at: number): number => content.lastIndexOf("\n", at - 1) + 1;

/** The passage as Markdown that reads the same on its own: with its list or quote marks, and not indented. */
export function passageText(content: string, range: PassageRange): string {
  const definitions = (range.definitions ?? []).map(({ start, end }) => content.slice(start, end));
  const text = shownText(content, range);
  return definitions.length === 0 ? text : `${text}\n\n${definitions.join("\n")}`;
}

function shownText(content: string, { start, from, to, more, table }: PassageRange): string {
  // What stands before it on its line. A footnote's name goes: alone, a footnote that nothing cites is not shown.
  const before = content.slice(lineStart(content, start), start).replace(/\[\^[^\]]*\]:[ \t]*/, "");
  const shown = `${before}${from > start ? "…" : ""}${content.slice(from, to)}${more ? "…" : ""}`;
  let text = shown;
  if (table !== undefined) {
    // The header's line and the line under it, which makes the two a table.
    const top = lineStart(content, table);
    const under = content.indexOf("\n", content.indexOf("\n", table) + 1);
    const header = content.slice(top, under === -1 ? content.length : under);
    text = table === start ? header : `${header}\n${shown}`;
  }
  const indent = /^[ \t]*/.exec(text)?.[0].length ?? 0;
  if (indent === 0) return text;
  return text.split("\n").map((line) => line.slice(Math.min(indent, /^[ \t]*/.exec(line)?.[0].length ?? 0))).join("\n");
}
