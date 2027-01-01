/**
 * Writing over a selection that takes in half of a link or of bold words and goes on beside them (T-2202). One of their
 * two marks is in it, unseen, and would go with it: what was not selected would lose its address, or show a stray `**`.
 * So that mark stays. What is copied, cut or dragged of them gets the mark it lacks, and where a text with marks of its own
 * is put among such words, theirs end before it: Markdown has no link in a link.
 */

import { ChangeSet, EditorState, StateField, Text, Transaction, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import type { Span } from "./docBlocks.ts";
import { addressLast, lettersRead } from "./docFormat.ts";
import { liveSpan } from "./liveDoc.ts";
import { linePrefix } from "./liveLine.ts";
import { fillsCell, inBareCell, marksOf, pastMarks, seenSelection, touchesMarks, unseen, wrapsIn, type Wrap } from "./liveMarks.ts";

/** Words of which only a part is taken, with their marks as they are written. */
interface Half {
  /** Where the words begin and end. */
  readonly words: Span;
  readonly open: string;
  readonly close: string;
}

const halfOf = ({ from, open, close, to }: Wrap, text: (from: number, to: number) => string): Half => ({ words: { from: open, to: close }, open: text(from, open), close: text(close, to) });
const alike = (one: Half | undefined, other: Half | undefined): boolean => one !== undefined && one.open === other?.open && one.close === other.close;
/** Of two marks of one kind, none can be within the other. */
const kindOf = ({ open }: Half): string => (/^[[`]/.test(open) ? open.charAt(0) : open.replaceAll("_", "*"));

/** Words that end in `taken` though they begin before it, the innermost first, and words that begin in it and go on after it, the outermost first. */
function halvesOf(state: EditorState, taken: Span): { readonly ending: Half[]; readonly beginning: Half[] } {
  const [ending, beginning]: [Half[], Half[]] = [[], []];
  for (const wrap of unseen(state, state.selection.main)) {
    const [opens, closes] = marksOf(wrap).map(({ from, to }) => from >= taken.from && to <= taken.to);
    if (opens === closes) continue;
    const half = halfOf(wrap, (a, b) => state.sliceDoc(a, b));
    if (closes) ending.unshift(half);
    else beginning.push(half);
  }
  return { ending, beginning };
}

/** Marks that Markdown sees only right beside a word: a space between the two goes on their other side. */
const tight = (mark: string): boolean => /^[*_~]+$/.test(mark);

/** Marks put after `text`. The last `gap` letters of it are in `inner`, which then ends in them. */
function putAfter(text: string, marks: readonly string[]): { readonly gap: number; readonly inner: string; readonly outer: string } {
  const loose = marks.findIndex((mark) => !tight(mark));
  const count = loose < 0 ? marks.length : loose;
  const gap = count === 0 ? "" : /[ \t]*(?:\r?\n[ \t>]*)?$/.exec(text)![0];
  return { gap: gap.length, inner: marks.slice(0, count).join("") + gap, outer: marks.slice(count).join("") };
}

/** Marks put before `text`, and the first `gap` letters of it. */
function putBefore(text: string, marks: readonly string[]): { readonly gap: number; readonly insert: string } {
  const count = marks.findLastIndex((mark) => !tight(mark)) + 1;
  const gap = count === marks.length ? "" : /^[ \t]*(?:\r?\n[ \t>]*)?/.exec(text)![0];
  return { gap: gap.length, insert: marks.slice(0, count).join("") + gap + marks.slice(count).join("") };
}

/** What `clearFirst` does. A name and no annotation: the filters of a table row keep only the name. */
const ROOM = "input.room";

/** Whether someone writes over what is selected or deletes it. A mark put on or taken off is not that. */
function writesOver(tr: Transaction): boolean {
  const by = (event: string): boolean => tr.isUserEvent(event);
  return tr.docChanged && !tr.startState.selection.main.empty && ["input", "delete"].some(by) && !["input.format", "input.toggle", "input.copyline"].some(by);
}

/** One place of what was selected: `from` to `to` in the text before, `start` to `end` in the text after. */
interface Piece extends Span {
  readonly start: number;
  readonly end: number;
  /** Words are written here, or about to be. They go on with those before them, and within their marks. */
  readonly writing: boolean;
  /** A new line or paragraph begins here. */
  readonly apart: boolean;
  /** What is put here, and the marks in it, when it may have some. */
  readonly words: string;
  readonly brought: readonly Wrap[];
  /** No mark goes on through what is put here: a paragraph ends in it, or another block begins. */
  readonly ends: boolean;
}

/** What is taken out of the text before, from `from` to `to`, and what is around the words put there, but for the first `head` and all after the first `tail` letters of them. */
interface Place extends Span {
  /** Words that end before those, and after them, the innermost first. */
  readonly before: readonly Half[];
  readonly after: readonly Half[];
  /** Words that go on after them, the outermost first. */
  readonly opened: readonly Half[];
  readonly head: number;
  readonly tail: number;
  /** Those that this place is within. */
  readonly around: readonly Half[];
  /** Where it begins by what is seen. */
  readonly seen: number;
}

/** What goes in a place, and the marks that stay there, but for those of `without`, given by where their words begin. */
function marksThatStay(state: EditorState, piece: Piece, without: ReadonlySet<number>): Place {
  const { from, to, writing, apart, words, brought, ends } = piece;
  const { main } = state.selection;
  const seen = seenSelection(state);
  const wraps = unseen(state, main);
  const marks = wraps.flatMap(marksOf);
  const text = (a: number, b: number): string => state.sliceDoc(a, b);
  const stay = (half: Half): boolean => !without.has(half.words.from);
  const halves = (a: number, b: number) => ({ from: a, to: b, ...halvesOf(state, { from: a, to: b }) });
  // By what is seen of it: a mark beside it stays, and both go with all of their words.
  const [a, b] = from === to ? [from, to] : [from <= main.from ? Math.min(seen.from, to) : from, to >= main.to ? Math.max(seen.to, from) : to];
  // With no words between them, all the marks on both sides come to stand there.
  const wide = (between = marks) => halves(pastMarks(between, a, false), pastMarks(between, b, true));

  const within = (span: Span): Half[] => wraps.filter((wrap) => wrap.open <= span.from && wrap.close >= span.to).map((wrap) => halfOf(wrap, text));
  const inside = within({ from: a, to: b });
  const around = inside.filter(stay);

  if (brought.length > 0 || ends) {
    const theirs = brought.map((wrap) => halfOf(wrap, (c, d) => words.slice(c, d)));
    const kinds = new Set(theirs.map(kindOf));
    const clash = (half: Half): boolean => ends || kinds.has(kindOf(half));
    // Those it is within go on through it, down to the first that cannot.
    const first = inside.findIndex(clash);
    const through = new Set((first < 0 ? inside : inside.slice(0, first)).map((half) => half.words.from));
    const { ending, beginning, ...taken } = wide(wraps.filter((wrap) => !through.has(wrap.open)).flatMap(marksOf));
    if ([...ending, ...beginning, ...inside].some(clash)) {
      const chain = [...ending, ...within(taken).toReversed()];
      // Those that ended before this place, and all within the last one that cannot go on through it.
      const count = Math.max(chain.findLastIndex(clash) + 1, ending.filter((half) => !writing || half.words.to < a).length);
      const [before, after] = [chain.slice(0, count).filter(stay), chain.slice(count, ending.length).filter(stay)];
      const opened = [...chain.slice(ending.length, count).toReversed(), ...beginning].filter(stay);
      // Where two that are alike come together they are one, as they were before one of them was copied.
      let [head, tail] = [0, words.length];
      const next = (at: "from" | "to", edge: number) => brought.findIndex((wrap) => wrap[at] === edge);
      for (let at = next("from", head); at >= 0 && alike(before.at(-1), theirs[at]); at = next("from", head)) {
        before.pop();
        head = brought[at]!.open;
      }
      while (alike(after.at(-1), opened[0])) {
        after.pop();
        opened.shift();
      }
      for (let at = next("to", tail); at >= 0 && after.length === 0 && alike(opened[0], theirs[at]); at = next("to", tail)) {
        opened.shift();
        tail = brought[at]!.close;
      }
      return { ...taken, before, after, opened, head, tail, around, seen: a };
    }
  }

  const place = ({ ending, beginning, ...taken }: ReturnType<typeof halves>): Place =>
    ({ ...taken, before: writing ? [] : ending, after: writing ? ending : [], opened: beginning, head: 0, tail: words.length, around, seen: a });
  const those = ({ ending, beginning, ...taken }: ReturnType<typeof halves>) => ({ ...taken, ending: ending.filter(stay), beginning: beginning.filter(stay) });
  // A space put right within a mark goes to the other side of it.
  const [opens, closes] = [0, 1].map((side) => wraps.filter((wrap) => from === to && wrap.open <= from && wrap.close >= from).map((wrap) => marksOf(wrap)[side]!));
  const own = those(writing ? halves(/^\s/.test(words) ? pastMarks(opens!, a, false) : a, /\s$/.test(words) ? pastMarks(closes!, b, true) : b) : wide());
  if (apart) return place(own);
  const { ending, beginning, ...taken } = writing && own.ending.length > 0 && own.beginning.length === 0 ? those(halves(a, pastMarks(marks, b, true))) : own;
  // Two halves with the same marks come together as one: `**a****b**` would not be read as bold.
  let same = 0;
  while (alike(ending.at(-1 - same), beginning[same])) same += 1;
  return place(same === 0 ? own : { ...taken, ending: ending.slice(0, ending.length - same), beginning: beginning.slice(same) });
}

/** An address without marks is read on to the next space, over any mark on its way. */
const ADDRESS = /(?:https?:\/\/|www\.)\S*$/i;
/** Such an address with its end written, so that what is after it is not read as more of it. Not one with a sign that would end it early. */
function withEnd(address: string): string | undefined {
  if (/[<>`]|\\(?!\|)/.test(address)) return undefined;
  if (!/^www/i.test(address)) return `<${address}>`;
  const written = address.replace(/\[[^[\]]*\]|\([^()]*\)|[[\]()]/g, (each) => (each.length > 1 ? each : `\\${each}`)).replace(/[*~]|(?<![a-z\d])_|_(?![a-z\d])/gi, "\\$&");
  return `[${written}](http://${written})`;
}

/** What is still to be changed after `tr` for the marks it took or brought, and where the cursor stands then. */
interface Mend {
  readonly changes: ChangeSet;
  readonly cursor: number;
}

function mendOf(tr: Transaction): Mend | undefined {
  const put = tr.isUserEvent("input.drop") || tr.isUserEvent("input.paste");
  if (!tr.docChanged || !(put || writesOver(tr))) return undefined;
  const { startState: state } = tr;
  const { main } = state.selection;
  // CodeMirror, with an `input` of nothing, and `clearFirst` make room for what an input method is about to write.
  const room = tr.annotation(Transaction.userEvent) === "input" || tr.isUserEvent(ROOM);
  const pieces: Piece[] = [];
  // In a table each cell has its own, since the bars between them stay.
  tr.changes.iterChanges((from, to, start, end, inserted) => {
    const words = inserted.toString();
    const brought = put ? wrapsIn(words) : [];
    const ends = put && (/\n[ \t\r>]*\n/.test(words) || words.split("\n").slice(1).some((line) => linePrefix(line) !== undefined));
    // From the very end of a cell on, no words of it go for those that are written there.
    const over = from < main.to && (to > main.from || (from === to && to === main.from));
    if (!over && brought.length === 0 && !ends && !(put && (ADDRESS.test(words) || /^\s|\s$/.test(words)))) return;
    const apart = inserted.lines > 1;
    // Spaces alone go beside the marks: `**a **` would not be read as bold.
    pieces.push({ from, to, start, end, apart, words, brought, ends, writing: !apart && (/\S/.test(words) || (room && from === main.from)) });
  }, true);

  /** With the marks of `without` taken off their words. */
  const mended = (without: ReadonlySet<number> = new Set()) => {
    const [fixes, tightOnes]: [{ from: number; to: number; insert: string }[], number[]] = [[], []];
    let cursor: number | undefined;
    /** Where a mark may come to stand right after an address. */
    const edges: number[] = [];
    /** The marks between two places with no words between them. */
    const beside = (a: number, b: number): string => unseen(state, main).filter((wrap) => !without.has(wrap.open)).flatMap(marksOf)
      .filter(({ from, to }) => from >= a && to <= b).toSorted((one, other) => one.from - other.from).map(({ from, to }) => state.sliceDoc(from, to)).join("");
    for (const piece of pieces) {
      const { from, to, start, end, words, writing } = piece;
      const { before, after, opened, head, tail, around, seen, ...taken } = marksThatStay(state, piece, without);
      const left = putAfter(state.sliceDoc(before[0]?.words.from ?? taken.from, taken.from), before.map((half) => half.close));
      const written = putAfter(words.slice(head, tail), after.map((half) => half.close));
      const right = putBefore(state.sliceDoc(taken.to, opened.at(-1)?.words.to ?? taken.to), opened.map((half) => half.open));
      const first = start - Math.max(0, from - taken.from) - left.gap;
      const last = end + Math.max(0, taken.to - to) + right.gap;
      const lead = beside(from, taken.from) + left.inner + left.outer;
      const rest = written.inner + written.outer + right.insert + beside(taken.to, to);
      edges.push(first);
      if (start < end) {
        edges.push(start + tail - written.gap);
        fixes.push({ from: first, to: start + head, insert: lead }, { from: start + tail - written.gap, to: last, insert: rest });
        const at = Math.min(tail, Math.max(head, tr.newSelection.main.head - start)) - head;
        cursor ??= first + lead.length + at + (written.gap > 0 ? written.inner.length - written.gap : 0);
      } else {
        fixes.push({ from: first, to: last, insert: lead + rest });
        // Within the marks it was in by what is seen, unless a space there had to go behind them.
        const [was, now] = [state.sliceDoc(taken.from, seen), lead + rest];
        let kept = 0;
        while (kept < was.length && was[kept] === now[kept]) kept += 1;
        // Where the selection began at the very end of a cell, only the next one has a place here.
        cursor ??= from > main.from ? main.from : first + (writing ? lead.length : left.gap > 0 ? left.inner.length : kept);
      }
      // Where one writes they stay as they are: the next letter may put it right.
      if (!writing || put) tightOnes.push(...[...before, ...after, ...opened, ...(put ? around : [])].filter(({ open }) => tight(open)).map((half) => half.words.from));
    }
    // The other mark of each that is taken off, away from what was selected.
    for (const mark of unseen(state, main).filter((wrap) => without.has(wrap.open)).flatMap(marksOf)) {
      const [from, to] = [tr.changes.mapPos(mark.from, 1), tr.changes.mapPos(mark.to, -1)];
      if (from >= to || fixes.some((fix) => from < fix.to && to > fix.from)) continue;
      fixes.push({ from, to, insert: "" });
      if (cursor !== undefined && mark.to <= main.from) cursor -= to - from;
    }
    const changes = ChangeSet.of(fixes.filter(({ from, to, insert }) => tr.newDoc.sliceString(from, to) !== insert), tr.newDoc.length);
    return { changes, cursor: cursor ?? main.from, tightOnes, edges: edges.map((at) => changes.mapPos(at, -1)) };
  };
  /** With an end to the addresses at the edges: to all of them, and to each alone. Of two edges in one address the first is where it ended. */
  const ended = ({ changes, cursor, edges, ...rest }: ReturnType<typeof mended>) => {
    const text = changes.apply(tr.newDoc);
    const all = [...new Set(edges)].toSorted((one, other) => one - other);
    return [all, ...(all.length > 1 ? all.map((at) => [at]) : [])].flatMap((some) => {
      let ends = ChangeSet.empty(text.length);
      for (const edge of some) {
        const [now, at] = [ends.apply(text), ends.mapPos(edge, 1)];
        const line = now.lineAt(at);
        const [before, after] = [line.text.slice(0, at - line.from), line.text.slice(at - line.from)];
        const address = ADDRESS.test(before) && !/^[*_~]*(?:[\s<]|$)/.test(after) ? addressLast(before) : undefined;
        if (address === undefined) continue;
        const [from, to] = [line.from + address.from, line.from + address.to];
        const insert = withEnd(now.sliceString(from, to));
        if (insert !== undefined) ends = ends.compose(ChangeSet.of({ from, to, insert }, now.length));
      }
      return ends.empty ? [] : [{ ...rest, edges, changes: changes.compose(ends), cursor: ends.mapPos(cursor, 1) }];
    });
  };

  if (pieces.length === 0) return undefined;
  const mend = mended();
  // An input method stops when what is before its letters changes.
  const ways = [mend, ...(tr.isUserEvent("input.type.compose") ? [] : ended(mend))];
  // Markdown sees no such mark between a letter and a sign, as in `a**[b](c)**`. As few as can be are taken off their words
  // then, so that the least of them is read as text.
  if (mend.tightOnes.length > 0) {
    for (const without of [...mend.tightOnes.map((at) => [at]), mend.tightOnes]) {
      const less = mended(new Set(without));
      ways.push(less, ...ended(less));
    }
  }
  if (ways.length === 1) return mend.changes.empty ? undefined : mend;
  const { from, to } = state.field(liveSpan);
  const counts = ways.map((each) => {
    const all = tr.changes.compose(each.changes);
    return lettersRead(all.apply(state.doc).sliceString(all.mapPos(from, -1), all.mapPos(to, 1)));
  });
  const best = ways[counts.indexOf(Math.min(...counts))]!;
  return best.changes.empty ? undefined : best;
}

/**
 * Words dragged elsewhere are taken out first, and then put into what is left: the marks beside the one place may be those
 * beside the other. Where only marks are between the two, nothing moves.
 */
function dragged(tr: Transaction): Transaction | TransactionSpec | readonly TransactionSpec[] {
  const { startState: state } = tr;
  const { main } = state.selection;
  let at: number | undefined;
  let words = Text.empty;
  // In a table they are taken out of each cell, since the bars between them stay.
  const out: Span[] = [];
  tr.changes.iterChanges((from, to, _start, _end, inserted) => {
    if (inserted.length > 0) [at, words] = [from, inserted];
    if (from < to) out.push({ from, to });
  }, true);
  if (at === undefined || out.length === 0 || out.some(({ from, to }) => from < main.from || to > main.to)) return tr;
  const seen = seenSelection(state);
  const marks = unseen(state, main).flatMap(marksOf);
  if (at >= pastMarks(marks, Math.min(seen.from, main.from), false) && at <= pastMarks(marks, Math.max(seen.to, main.to), true)) return [];

  const taken = state.update({ changes: out, userEvent: "delete", filter: false });
  const closed = mendOf(taken);
  const without = closed === undefined ? taken.changes : taken.changes.compose(closed.changes);
  const place = without.mapPos(at, at < main.from ? -1 : 1);
  const rest = state.update({ changes: without, selection: { anchor: place }, userEvent: "delete", filter: false }).state;
  const added = rest.update({ changes: { from: place, insert: words }, selection: { anchor: place, head: place + words.length }, userEvent: "input.drop", filter: false });
  const joined = mendOf(added);
  if (closed === undefined && joined === undefined) return tr;
  const within = joined === undefined ? added.changes : added.changes.compose(joined.changes);
  return { changes: without.compose(within), selection: joined === undefined ? added.newSelection : added.newSelection.map(joined.changes), userEvent: "move.drop" };
}

const keepHalves = EditorState.transactionFilter.of((tr) => {
  if (tr.isUserEvent("move.drop")) return dragged(tr);
  const mend = mendOf(tr);
  if (mend === undefined) return tr;
  return [tr, { changes: mend.changes, ...(tr.isUserEvent("input.drop") ? {} : { selection: { anchor: mend.cursor } }), sequential: true }];
});

/**
 * An input method writes into the page by itself, and stops when the marks around its letters change, or the cell they are
 * in. What it is to write over goes before its first letter, as CodeMirror does with a selection of several lines. A cell
 * with nothing at all in it gets a space, or there would be none to write in. Safari takes the letters out before it puts
 * the chosen word in, and a cell with nothing else goes with them: one that is selected whole is emptied first there too.
 */
function clearFirst(_event: Event, view: EditorView): void {
  const { state } = view;
  const { main: { from, to, empty } } = state.selection;
  const emptied = () => navigator.vendor.startsWith("Apple") && fillsCell(state, { from, to });
  if (view.compositionStarted || state.readOnly || !(empty ? inBareCell(state) : touchesMarks(state, { from, to }) || emptied())) return;
  const room = (insert: string) => state.update({ changes: { from, to, insert }, selection: { anchor: from }, userEvent: ROOM });
  const cleared = room("");
  if (!inBareCell(cleared.state)) return view.dispatch(cleared);
  view.dispatch(room(" "));
  // CodeMirror leaves the page's cursor before the new cell, which is the same place to it, but not to Safari.
  const { node, offset } = view.domAtPos(view.state.selection.main.head);
  view.contentDOM.ownerDocument.getSelection()?.collapse(node, offset);
}

/** Whether the last change was `clearFirst`. A key such as Ctrl-O sends a plain `input` as well, and is a step of its own to undo. */
const roomMade = StateField.define<boolean>({
  create: () => false,
  update: (made, tr) => (tr.docChanged ? tr.isUserEvent(ROOM) : made),
});
/** One undo takes back what an input method wrote and the room made for it, also where that was in the next cell alone. */
export const joinsRoom = (tr: Transaction, adjacent: boolean): boolean =>
  adjacent || (tr.isUserEvent("input.type.compose") && tr.startState.field(roomMade));

/** What is seen of the selected words, each with both of its marks. Where all that a pair is around is moved away, the pair goes with it; a copy of just those words is plain. */
export function wordsTaken(state: EditorState, moved: boolean): string {
  const { main } = state.selection;
  const seen = seenSelection(state);
  if (seen.empty) return state.sliceDoc(main.from, main.to);
  const { from, to } = moved ? withAllOf(state, seen) : seen;
  const { ending, beginning } = halvesOf(state, { from, to });
  const words = state.sliceDoc(from, to);
  const opened = putBefore(words, ending.map((half) => half.open).toReversed());
  const closed = putAfter(words, beginning.map((half) => half.close).toReversed());
  return opened.insert + words.slice(opened.gap, words.length - closed.gap) + closed.inner + closed.outer;
}

/** With the marks of each pair that has no other words than these. */
function withAllOf(state: EditorState, { from, to }: Span): Span {
  const all = unseen(state, state.selection.main).filter((wrap) => wrap.open === from && wrap.close === to).at(-1);
  return all === undefined ? { from, to } : withAllOf(state, all);
}

/** Set before CodeMirror asks for what goes to the clipboard, which it does within the same event. */
let moved = false;
const movedBy = (moves: boolean) => (): void => {
  moved = moves;
};
const copyWhole = EditorView.clipboardOutputFilter.of((text, state) => {
  const { main } = state.selection;
  return main.empty || text !== state.sliceDoc(main.from, main.to) ? text : wordsTaken(state, moved);
});

export const liveHalves = [
  keepHalves,
  roomMade,
  copyWhole,
  EditorView.domEventObservers({
    compositionstart: clearFirst,
    compositionupdate: clearFirst,
    copy: movedBy(false),
    cut: movedBy(true),
    dragstart: movedBy(true),
  }),
];
