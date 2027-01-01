/**
 * Bold, italic and code put on the words selected in a Doc, or taken off them (T-2148). It goes by what the page's parser
 * finds, not by counting marks, and makes no change after which a reader would read other words than before.
 */

import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";

import type { Span } from "./docBlocks.ts";
import { parseDoc, type MdastNode } from "./passages.ts";

export const MARKS = { bold: "**", italic: "*", code: "`" } as const;
const TYPES = { bold: "strong", italic: "emphasis", code: "inlineCode" } as const;
export type Mark = keyof typeof MARKS;

interface Inline extends Span {
  readonly type: string;
  /** What stands between its marks. */
  readonly within: Span;
  /** It is one thing, which no mark can stand in: a picture, code, an address that is its own words. */
  readonly whole: boolean;
  /** The kinds of what it is in, and its own. */
  readonly kinds: readonly string[];
}

/** What a line of code has no use for, and loses. */
const LOST_IN_CODE = new Set(["strong", "emphasis", "delete"]);
/** What is written, as opposed to what a mark, a quote or a table is made of. */
const LETTER = /[^\s\p{P}\p{Sm}\p{Sc}\p{Sk}]/u;
const spanOf = ({ position }: MdastNode): Span => ({ from: position!.start!.offset!, to: position!.end!.offset! });

function withinOf(node: MdastNode, text: string): Span {
  const { from, to } = spanOf(node);
  const { children = [] } = node;
  if (children.length > 0) return { from: spanOf(children[0]!).from, to: spanOf(children.at(-1)!).to };
  if (node.type !== "inlineCode") return { from, to };
  const ticks = /^`+/.exec(text.slice(from, to))![0].length;
  const padded = Number(/^ .*[^ ].* $/s.test(text.slice(from + ticks, to - ticks)));
  return { from: from + ticks + padded, to: to - ticks - padded };
}

/** The stretches of words a mark can stand in, everything inline in them, and what a reader sees of it all. */
function readInline(text: string) {
  const holders: Span[] = [];
  const inline: Inline[] = [];
  const [addresses, linked]: [string[], string[]] = [[], []];
  const seen: string[] = [];
  /** False when the parser does not say where all of it stands: it finds a few addresses only after the rest is read. */
  const read = (node: MdastNode & { readonly url?: string }, around: readonly string[], found: Inline[]): boolean => {
    const { type, children = [], value = "", url, position } = node;
    seen.push(value);
    const plain = type === "link" && position !== undefined && text.charAt(spanOf(node).from) !== "[";
    if (url !== undefined) (plain ? addresses : linked).push(url);
    const kinds = type === "text" ? around : [...around, type];
    const placed = children.map((child) => read(child, kinds, found)).every(Boolean) && position !== undefined;
    if (placed) found.push({ ...spanOf(node), type, within: withinOf(node, text), whole: plain || (children.length === 0 && type !== "text"), kinds });
    return placed;
  };
  const walk = (node: MdastNode): void => {
    const { type, children = [], value = "" } = node;
    seen.push(`\n${type} ${value}`);
    if (type !== "paragraph" && type !== "heading" && type !== "tableCell") return children.forEach(walk);
    const found: Inline[] = [];
    if (!children.map((child) => read(child, [], found)).every(Boolean) || children.length === 0) return;
    holders.push(withinOf(node, text));
    inline.push(...found);
  };
  walk(parseDoc(text));
  return { holders, inline, addresses: addresses.join(" "), linked: linked.join(" "), seen: seen.join("") };
}

/** Whether a reader reads the same words, laid out alike, whatever they are marked as. */
export function readsAlike(before: string, after: string): boolean {
  return readInline(before).seen === readInline(after).seen;
}

/** How many letters a reader reads. A mark that Markdown does not take for one is among them. */
export const lettersRead = (text: string): number => readInline(text).seen.length;

/** The address without marks that `text` ends in, but for signs that are no part of it, as in `See https://a.b/c).` */
export function addressLast(text: string): Span | undefined {
  const last = readInline(text).inline.findLast(({ type, whole }) => type === "link" && whole);
  return last === undefined || text.charAt(last.from) === "<" || /\s/.test(text.slice(last.to)) ? undefined : { from: last.from, to: last.to };
}

/** Every letter that is read, with whether it is of `type`, what else it is, and whether it is in one of `spans`. */
function lettersOf(text: string, inline: readonly Inline[], type: string, spans: readonly Span[]) {
  const letters: { on: boolean; as: string; chosen: boolean }[] = [];
  for (const { type: leaf, within, kinds } of inline) {
    if (leaf !== "text" && leaf !== "inlineCode") continue;
    const on = kinds.includes(type);
    const as = type === "inlineCode" ? "" : kinds.filter((kind) => kind !== type).join();
    for (let at = within.from; at < within.to; at++) {
      if (LETTER.test(text.charAt(at))) letters.push({ on, as, chosen: spans.some(({ from, to }) => from <= at && at < to) });
    }
  }
  return letters;
}

const strip = ({ from, to, within }: Inline): ChangeSpec[] => [{ from, to: within.from }, { from: within.to, to }];

/** `what` on the words between `from` and `to`, or off them when all have it already. */
export function formatted(text: string, { from, to }: Span, what: Mark): { changes: ChangeSet; from: number; to: number } | undefined {
  const [type, mark] = [TYPES[what], MARKS[what]];
  const before = readInline(text);
  const own = before.inline.filter((node) => node.type === type);
  const others = before.inline.filter((node) => node.type !== type && node.type !== "text");

  const marks = [...others, ...own];
  const wholeAt = (at: number): boolean => others.some((node) => node.whole && node.type !== "html" && node.from <= at && at < node.to);

  /** With the marks of what is selected to its last word. */
  const grown = ({ from: a, to: b }: Span): Span => {
    const node = others.find(({ from: start, to: end, within }) => (start < a && a <= within.from && end <= b) || (a <= start && within.to <= b && b < end));
    return node === undefined ? { from: a, to: b } : grown({ from: Math.min(a, node.from), to: Math.max(b, node.to) });
  };
  /** Without what a mark cannot stand beside. `close` goes past brackets too: after a letter, Markdown sees no mark before one. */
  const trimmed = ({ from: a, to: b }: Span, close: boolean): Span => {
    const loose = (at: number, kept: RegExp): boolean => {
      const sign = text.charAt(at);
      return !wholeAt(at) && (close ? /[\s\p{P}\p{S}]/u.test(sign) : /[\s\p{P}]/u.test(sign) && !kept.test(sign));
    };
    while (a < b && loose(a, /[*_~[(（“「《]/)) a += 1;
    while (b > a && loose(b - 1, /[*_~\])）”」》]/)) b -= 1;
    return { from: a, to: b };
  };
  /** Neither end in the middle of a mark, an address or what is one thing. */
  const fit = (span: Span, close: boolean, turns = 9): Span => {
    let { from: a, to: b } = trimmed(span, close);
    for (const { from: start, to: end, within, whole, type: kind } of marks) {
      if (b <= start || end <= a || (a <= start && end <= b)) continue;
      if (kind === "html") [a, b] = [a > start ? end : a, b < end ? start : b];
      else if (whole && kind !== type) [a, b] = [Math.min(a, start), Math.max(b, end)];
      else {
        if (start <= a && a < within.from) a = within.from;
        else if (within.to <= a) a = end;
        if (within.to < b && b <= end) b = within.to;
        else if (b <= within.from) b = start;
      }
    }
    if (a >= b || turns === 0) return { from: span.from, to: span.from };
    // Past the end of one it can be in another.
    return a === span.from && b === span.to ? span : fit({ from: a, to: b }, close, turns - 1);
  };
  /** In as many pieces as it takes to be in or around everything else, never across the end of it. */
  const pieces = (span: Span, close: boolean): Span[] => {
    const { from: a, to: b } = fit(span, close);
    if (!LETTER.test(text.slice(a, b))) return [];
    for (const { from: start, to: end, within, whole, type: kind } of others) {
      if (what === "code" && a <= start && end <= b && !LOST_IN_CODE.has(kind) && !(whole && kind === "link")) {
        return [...pieces({ from: a, to: start }, close), ...(whole ? [] : pieces(within, close)), ...pieces({ from: end, to: b }, close)];
      }
      if (whole) continue;
      if (start < a && a < end && end < b) return [...pieces({ from: a, to: within.to }, close), ...pieces({ from: end, to: b }, close)];
      if (a < start && start < b && b < end) return [...pieces({ from: a, to: start }, close), ...pieces({ from: within.from, to: b }, close)];
    }
    return [{ from: a, to: b }];
  };

  const put = (span: Span): ChangeSpec[] => [{ from: span.from, insert: mark }, { from: span.to, insert: mark }];

  /** The words selected in `holders`, line by line: a mark does not reach over the end of one. */
  const wordsIn = (holders: readonly Span[], close: boolean): Span[] => holders.flatMap((holder) => {
    const words: Span[] = [];
    for (let line = holder.from; line < holder.to; line = text.indexOf("\n", line) + 1 || holder.to) {
      const stop = text.indexOf("\n", line);
      const end = stop < 0 ? holder.to : Math.min(stop, holder.to);
      const quoted = line === holder.from ? 0 : /^[\s>]*/.exec(text.slice(line, end))![0].length;
      const span = { from: Math.max(from, line + quoted), to: Math.min(to, end) };
      if (span.from < span.to) words.push(...pieces(grown(span), close));
    }
    return words;
  });
  const takeOff = (words: readonly Span[], close: boolean): ChangeSpec[] => own.flatMap((node) => {
    const { within } = node;
    const inside = words.filter((span) => span.from < within.to && span.to > within.from);
    if (inside.length === 0) return [];
    // What was not selected keeps it.
    const rest = [{ from: within.from, to: Math.max(within.from, inside[0]!.from) }, { from: Math.min(within.to, inside.at(-1)!.to), to: within.to }];
    return [...strip(node), ...rest.flatMap((span) => pieces(span, close)).flatMap(put)];
  });
  const putOn = (words: readonly Span[]): ChangeSpec[] => {
    const edits: ChangeSpec[] = [];
    const gone = new Set<Inline>();
    let done = -1;
    for (const { from: first, to: last } of words) {
      if (last <= done || own.some((node) => node.from <= first && last <= node.to)) continue;
      let [a, b] = [first, last];
      // Two marks side by side would be text: what has it already and touches these words becomes one with them.
      for (let next: Inline | undefined; (next = own.find((node) => !gone.has(node) && node.to >= a && node.from <= b)) !== undefined;) {
        gone.add(next);
        [a, b] = [Math.min(a, next.from), Math.max(b, next.to)];
      }
      if (what === "code") for (const node of others) if ((LOST_IN_CODE.has(node.type) || node.type === "link") && node.from >= a && node.to <= b) gone.add(node);
      edits.push(...put({ from: a, to: b }));
      done = b;
    }
    return [...edits, ...[...gone].flatMap(strip)];
  };

  const held = before.holders.filter((holder) => holder.from < to && holder.to > from);
  const chosen = lettersOf(text, before.inline, type, wordsIn(held, false)).filter((letter) => letter.chosen);
  if (chosen.length === 0) return undefined;
  const doc = Text.of(text.split("\n"));

  /** Whether these words, and no others, are changed, and only in this. */
  const right = (edits: readonly ChangeSpec[], words: readonly Span[], off: boolean): boolean => {
    const after = ChangeSet.of(edits, text.length).apply(doc).toString();
    const now = readInline(after);
    if (now.seen !== before.seen || now.linked !== before.linked || (what !== "code" && now.addresses !== before.addresses)) return false;
    const [letters, then] = [lettersOf(text, before.inline, type, words), lettersOf(after, now.inline, type, [])];
    return then.length === letters.length && letters.every(({ on, as, chosen: its }, index) => then[index]!.as === as && then[index]!.on === (its ? !off : on));
  };
  /** Where the mark would not be seen, or make other words of these, the words stay as they are, and the rest gets it. */
  const edit = (holders: readonly Span[], off: boolean): { readonly edits: readonly ChangeSpec[]; readonly words: readonly Span[] } => {
    for (const close of [false, true]) {
      const words = wordsIn(holders, close);
      const edits = off ? takeOff(words, close) : putOn(words);
      if (words.length === 0 || right(edits, words, off)) return { edits, words };
    }
    if (holders.length === 1) return { edits: [], words: [] };
    const half = Math.ceil(holders.length / 2);
    const [one, two] = [edit(holders.slice(0, half), off), edit(holders.slice(half), off)];
    return { edits: [...one.edits, ...two.edits], words: [...one.words, ...two.words] };
  };

  let { edits, words } = edit(held, chosen.every(({ on }) => on));
  // All that can have it has it.
  if (edits.length === 0 && words.length > 0) ({ edits, words } = edit(held, true));
  const [first, last] = [words[0], words.at(-1)];
  if (first === undefined || last === undefined) return undefined;
  const changes = ChangeSet.of(edits, text.length);
  // The words stay selected, not the marks around them.
  const start = own.find((node) => node.from === first.from)?.within.from ?? first.from;
  const end = own.find((node) => node.to === last.to)?.within.to ?? last.to;
  return { changes, from: changes.mapPos(start, 1), to: changes.mapPos(end, -1) };
}
