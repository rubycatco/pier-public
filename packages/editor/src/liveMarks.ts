/**
 * The block being written, drawn as the reader sees it (T-2148). The text stays Markdown to the letter: marks are only
 * hidden. Those within a line (`**`, `[](…)`) come back while the cursor touches them, those before a line are drawn as
 * the bullet, box or bar they stand for, and the bars of a table row as its cells.
 */

import { markdownLanguage } from "@codemirror/lang-markdown";
import { ChangeSet, EditorSelection, EditorState, Prec, StateEffect, StateField, Transaction, type ChangeDesc, type Range, type SelectionRange, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

import type { Span } from "./docBlocks.ts";
import { beingComposed, composing, lineEnd, liveSpan, redrawMarks } from "./liveDoc.ts";
import { inCell, linePrefix, rowCells, isTableRule } from "./liveLine.ts";

/** A stretch that is not shown. The cursor stands before or after it as `side` says, or on both sides of it. */
interface Hidden {
  readonly from: number;
  readonly to: number;
  readonly side: "after" | "before" | "both";
}

/** Words and the marks around them, such as `**` or `[` and `](…)`: from `from` to `open`, and from `close` to `to`. */
export interface Wrap {
  readonly from: number;
  readonly open: number;
  readonly close: number;
  readonly to: number;
}

interface LiveMarks {
  readonly focused: boolean;
  /** The text changed and the cursor did not go elsewhere since. */
  readonly typed: boolean;
  readonly drawn: DecorationSet;
  /** The cells of a table row. They go around all of `drawn`: a cell is one box, whatever is bold in it. */
  readonly cells: DecorationSet;
  readonly atomic: DecorationSet;
  readonly hidden: readonly Hidden[];
  /** In the order they begin. Theirs are not in `hidden`: they show while the cursor touches them, and can be deleted. */
  readonly wraps: readonly Wrap[];
}

const setFocused = StateEffect.define<boolean>();

const hide = Decoration.replace({});
const styled = (name: string) => Decoration.mark({ class: name, inclusive: true });
const INLINE: Readonly<Record<string, { readonly style: Decoration; readonly marks: string }>> = {
  StrongEmphasis: { style: styled("live-strong"), marks: "EmphasisMark" },
  Emphasis: { style: styled("live-em"), marks: "EmphasisMark" },
  Strikethrough: { style: styled("live-strike"), marks: "StrikethroughMark" },
  InlineCode: { style: styled("live-code"), marks: "CodeMark" },
};
const LINK_STYLE = styled("live-link");
const REF_STYLE = Decoration.mark({ class: "ref-stub live-ref" });
const FAINT = Decoration.mark({ class: "live-faint" });

type SyntaxNode = ReturnType<typeof markdownLanguage.parser.parse>["topNode"];

/** What stands around the words of a node, when it is one that has marks. */
function wrapOf(node: SyntaxNode): Wrap | undefined {
  const link = node.name === "Link";
  const marks = link ? node.getChildren("LinkMark") : node.getChildren(INLINE[node.name]?.marks ?? "");
  const [open, close] = [marks[0], link ? marks[1] : marks.at(-1)];
  if (open === undefined || close === undefined || open.from === close.from || (link && node.getChild("URL") === null)) return undefined;
  return { from: node.from, open: open.to, close: close.from, to: node.to };
}

/** The marks around words in a text that is not in the Doc yet. In the order they begin. */
export function wrapsIn(text: string): readonly Wrap[] {
  const wraps: Wrap[] = [];
  markdownLanguage.parser.parse(text).iterate({
    enter(node) {
      const wrap = wrapOf(node.node);
      if (wrap !== undefined) wraps.push(wrap);
      return node.name !== "FencedCode" && node.name !== "InlineCode";
    },
  });
  return wraps;
}

class Box extends WidgetType {
  readonly done: boolean;
  constructor(done: boolean) {
    super();
    this.done = done;
  }
  override eq(other: Box): boolean {
    return other.done === this.done;
  }
  toDOM(view: EditorView): HTMLElement {
    const whole = document.createElement("span");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.done;
    box.setAttribute("aria-label", this.done ? "Done" : "To do");
    box.addEventListener("mousedown", (event) => event.preventDefault());
    box.addEventListener("click", (event) => {
      event.preventDefault();
      if (view.state.readOnly) return;
      const line = view.state.doc.lineAt(view.posAtDOM(whole));
      const prefix = linePrefix(line.text);
      if (prefix?.box === undefined) return;
      const at = line.from + prefix.box + 1;
      view.dispatch({ changes: { from: at, to: at + 1, insert: prefix.done ? " " : "x" }, userEvent: "input.toggle" });
    });
    // The page has a space between the two as well.
    whole.append(box, " ");
    return whole;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** A cell with nothing between its bars: only a place as wide as its column, or the next cell would stand there. */
class EmptyCell extends WidgetType {
  readonly column: number;
  constructor(column: number) {
    super();
    this.column = column;
  }
  override eq(other: EmptyCell): boolean {
    return other.column === this.column;
  }
  toDOM(): HTMLElement {
    const cell = document.createElement("span");
    cell.className = "live-cell";
    cell.style.width = `var(--cell-${this.column})`;
    return cell;
  }
}

class Hint extends WidgetType {
  readonly text: string;
  constructor(text: string) {
    super();
    this.text = text;
  }
  override eq(other: Hint): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const hint = document.createElement("span");
    hint.className = "live-hint";
    hint.dataset.text = this.text;
    hint.setAttribute("aria-hidden", "true");
    return hint;
  }
}

function draw(state: EditorState, focused: boolean, typed: boolean): LiveMarks {
  const { from, to, kind } = state.field(liveSpan);
  const selection = state.selection.main;
  const drawn: Range<Decoration>[] = [];
  const boxes: Range<Decoration>[] = [];
  const hidden: Hidden[] = [];
  const wraps: Wrap[] = [];
  const conceal = (a: number, b: number, side: Hidden["side"], decoration = hide): void => {
    if (a >= b) return;
    drawn.push(decoration.range(a, b));
    hidden.push({ from: a, to: b, side });
  };
  /** The marks around words show while the cursor touches them, and while something is selected from within one: an address is changed letter by letter. */
  const shows = (wrap: Wrap): boolean => focused && (beginsIn(wrap, selection) || (selection.empty && selection.head >= wrap.from && selection.head <= wrap.to));
  const text = state.sliceDoc(from, to);
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to).number;
  const lineClass = (at: number, name: string, attributes?: Record<string, string>): void => {
    // The text above the block is folded into its first line, which therefore begins where the Doc does.
    drawn.push(Decoration.line({ class: name, ...(attributes ? { attributes } : {}) }).range(at === first.from ? 0 : at));
  };

  if (kind === "tableRow") {
    lineClass(first.from, "live-row");
    const cells = rowCells(first.text, typed ? selection.head - first.from : undefined);
    let at = first.from;
    cells.forEach((cell, index) => {
      const [start, end] = [first.from + cell.from, first.from + cell.to];
      conceal(at, start, index === 0 ? "after" : "both");
      if (start < end) boxes.push(Decoration.mark({ class: "live-cell", inclusive: true, attributes: { style: `width:var(--cell-${index})` } }).range(start, end));
      else drawn.push(Decoration.widget({ widget: new EmptyCell(index), side: 1 }).range(start));
      at = end;
    });
    // Under the head stands the line that makes it a table.
    conceal(at, last > first.number && isTableRule(state.doc.line(first.number + 1).text) ? to : first.to, "before");
    inline(first.from, first.text);
  } else if (kind === "code") {
    for (let n = first.number; n <= last; n++) {
      const line = state.doc.line(n);
      const fence = (n === first.number || n === last) && /^\s*(`{3,}|~{3,})/.test(line.text);
      lineClass(line.from, `live-pre${fence ? " live-fence" : ""}${n === first.number ? " live-pre-first" : ""}${n === last ? " live-pre-last" : ""}`);
    }
  } else if (kind !== "html" && kind !== "thematicBreak") {
    let fenced = false;
    let above = 0;
    for (let n = first.number; n <= last; n++) {
      const line = state.doc.line(n);
      if (/^\s*(`{3,}|~{3,})/.test(line.text)) fenced = !fenced;
      if (fenced) continue;
      const prefix = linePrefix(line.text);
      if (prefix === undefined) {
        // The rest of an item stands under its first line.
        const indent = /^[ \t]+/.exec(line.text)?.[0].length ?? 0;
        if (kind === "listItem" && indent > 0 && line.text.trim() !== "") {
          conceal(line.from, line.from + indent, "after");
          lineClass(line.from, "live-item", { style: `--level:${Math.max(0, Math.round(indent / 2) - 1)}` });
        }
        continue;
      }
      const words = line.from + prefix.length;
      const empty = words === line.to;
      if (prefix.kind === "heading") {
        lineClass(line.from, `live-h${prefix.mark.length}`, { "data-mark": prefix.mark });
        conceal(line.from, words, "after");
        if (empty) drawn.push(Decoration.widget({ widget: new Hint("Heading"), side: 1 }).range(words));
      } else if (prefix.kind === "quote") {
        lineClass(line.from, empty ? "live-quote live-gap" : "live-quote");
        conceal(line.from, words, "after");
      } else {
        const level = Math.floor(prefix.indent / 2);
        const style = `--level:${level}${prefix.kind === "number" ? `;list-style-type:"${prefix.mark} "` : ""}`;
        lineClass(line.from, `live-item live-${prefix.kind}${prefix.indent > above ? " live-deeper" : ""}`, { style });
        above = prefix.indent;
        conceal(line.from, words, "after", prefix.kind === "todo" ? Decoration.replace({ widget: new Box(prefix.done === true) }) : hide);
        if (empty && focused) drawn.push(Decoration.widget({ widget: new Hint(prefix.kind === "todo" ? "To do" : "List"), side: 1 }).range(words));
      }
    }
    if (text === "" && focused) drawn.push(Decoration.widget({ widget: new Hint("Write, or type / for headings, lists and tables"), side: 1 }).range(from));
    inline(from, text);
  }

  /** Marks within the words. The parser sees this block alone, so it costs the same in a long Doc. */
  function inline(start: number, source: string): void {
    const shown: { from: number; to: number }[] = [];
    markdownLanguage.parser.parse(source).iterate({
      enter(node) {
        const [a, b] = [start + node.from, start + node.to];
        if (node.name === "FencedCode") return false;
        const own = wrapOf(node.node);
        if (own !== undefined) {
          const wrap = { from: start + own.from, open: start + own.open, close: start + own.close, to: start + own.to };
          wraps.push(wrap);
          const style = INLINE[node.name]?.style;
          if (style !== undefined) drawn.push(style.range(a, b));
          else if (wrap.open < wrap.close) drawn.push(LINK_STYLE.range(wrap.open, wrap.close));
          if (shows(wrap)) shown.push({ from: a, to: b });
          for (const mark of marksOf(wrap)) drawn.push((shows(wrap) ? FAINT : hide).range(mark.from, mark.to));
          if (node.name === "InlineCode") return false;
        } else if (node.name === "URL" || node.name === "Autolink") {
          if (!shown.some((each) => each.from <= a && b <= each.to) && node.node.parent?.name !== "Link") drawn.push(LINK_STYLE.range(a, b));
          return false;
        }
        return undefined;
      },
    });
    // What the page draws as a stub keeps its width here, so that a line does not move when it is written in.
    for (const match of source.matchAll(/(?<![\w/`#[-])[TD]-\d+(?::\d+){0,2}(?![\w-])/g)) {
      const at = start + match.index;
      if (!hidden.some((each) => at >= each.from && at < each.to)) drawn.push(REF_STYLE.range(at, at + match[0].length));
    }
  }

  return {
    focused,
    typed,
    drawn: Decoration.set(drawn, true),
    cells: Decoration.set(boxes),
    // A key that goes on selecting stops in no mark that is not shown.
    atomic: Decoration.set([...hidden, ...(selection.empty ? [] : wraps.filter((wrap) => !beginsIn(wrap, selection)).flatMap(marksOf))].map((each) => hide.range(each.from, each.to)), true),
    hidden,
    wraps,
  };
}

const marksField = StateField.define<LiveMarks>({
  create: (state) => draw(state, false, false),
  update(previous, tr) {
    let { focused } = previous;
    for (const effect of tr.effects) if (effect.is(setFocused)) focused = effect.value;
    const held = tr.state.field(beingComposed) !== undefined;
    const typed = tr.docChanged || (previous.typed && (held || tr.selection === undefined));
    if (held) {
      return {
        focused,
        typed,
        drawn: previous.drawn.map(tr.changes),
        cells: previous.cells.map(tr.changes),
        atomic: previous.atomic.map(tr.changes),
        hidden: previous.hidden.map((each) => ({ ...each, from: tr.changes.mapPos(each.from, 1), to: tr.changes.mapPos(each.to, -1) })),
        wraps: previous.wraps.map(({ from, open, close, to }) => ({
          from: tr.changes.mapPos(from, 1), open: tr.changes.mapPos(open, -1), close: tr.changes.mapPos(close, 1), to: tr.changes.mapPos(to, -1),
        })),
      };
    }
    const same =
      !tr.docChanged && tr.selection === undefined && focused === previous.focused &&
      tr.startState.field(liveSpan) === tr.state.field(liveSpan) && !tr.effects.some((effect) => effect.is(redrawMarks));
    return same ? previous : draw(tr.state, focused, typed);
  },
  provide: (field) => [
    EditorView.decorations.from(field, (marks) => marks.drawn),
    EditorView.outerDecorations.from(field, (marks) => marks.cells),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
  ],
});

export const marksOf = ({ from, open, close, to }: Wrap): readonly Span[] => [{ from, to: open }, { from: close, to }];

export function pastMarks(marks: readonly Span[], at: number, forward: boolean): number {
  for (;;) {
    const mark = marks.find(({ from, to }) => (forward ? at >= from && at < to : at > from && at <= to));
    if (mark === undefined) return at;
    at = forward ? mark.to : mark.from;
  }
}

/** Something is selected, or the cursor stands, from within a mark: its letters are seen then. */
const beginsIn = (wrap: Wrap, { anchor }: SelectionRange): boolean => marksOf(wrap).some(({ from, to }) => anchor > from && anchor < to);

/** Whether a selection takes in any of a mark around words, shown or not, or of what is never shown, as the bar between two cells. */
export function touchesMarks(state: EditorState, { from: a, to: b }: Span): boolean {
  const { hidden, wraps } = state.field(marksField);
  return [...hidden, ...wraps.flatMap(marksOf)].some(({ from, to }) => from < b && to > a);
}

/** The marks a selection does not show. */
export const unseen = (state: EditorState, range: SelectionRange): readonly Wrap[] => state.field(marksField).wraps.filter((wrap) => !beginsIn(wrap, range));

/** The other side of the marks around words that the next letter to select stands behind. */
export function overMarks(state: EditorState, forward: boolean): number {
  const { main } = state.selection;
  return pastMarks(unseen(state, main).flatMap(marksOf), main.head, forward);
}

/**
 * What is selected, by the words seen in it: a mark beside them is no part of it, unless all of its words are and either
 * one of their marks or something beside them. Then both marks are, so that none is left alone when it is deleted.
 */
export function seenSelection(state: EditorState, range: SelectionRange = state.selection.main): SelectionRange {
  if (range.empty) return range;
  const wraps = unseen(state, range);
  const marks = wraps.flatMap(marksOf);
  let [from, to] = [pastMarks(marks, range.from, true), pastMarks(marks, range.to, false)];
  if (from >= to) return EditorSelection.cursor(range.anchor);
  for (const wrap of wraps) {
    const whole = wrap.open < wrap.close && pastMarks(marks, wrap.open, true) >= from && pastMarks(marks, wrap.close, false) <= to;
    if (whole && (Math.min(from, range.from) <= wrap.from || Math.max(to, range.to) >= wrap.to)) [from, to] = [Math.min(from, wrap.from), Math.max(to, wrap.to)];
  }
  return range.anchor <= range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
}

/** The nearest place where the cursor may stand. */
function placeOutside(hidden: readonly Hidden[], at: number): number {
  for (const { from, to, side } of hidden) {
    if (side === "after" && at >= from && at < to) return to;
    if (side === "before" && at > from && at <= to) return from;
    if (side === "both" && at > from && at < to) return to;
  }
  return at;
}

export function shownEdges(state: EditorState): { readonly from: number; readonly to: number } {
  const { from, to } = state.field(liveSpan);
  const hidden = state.field(marksField, false)?.hidden ?? [];
  return { from: placeOutside(hidden, from), to: placeOutside(hidden, to) };
}

/** Whether a place has nothing beside it but what is not shown: a cell without even a space between its bars. */
const bare = (hidden: readonly Hidden[], at: number): boolean => hidden.some(({ from }) => from === at) && hidden.some(({ to }) => to === at);
/** Whether the cursor stands in a cell without even a space. The page has none there that an input method could write in. */
export const inBareCell = (state: EditorState): boolean => state.selection.main.empty && bare(state.field(marksField).hidden, state.selection.main.head);

/** Whether a selection is all there is in a cell. */
export function fillsCell(state: EditorState, { from, to }: Span): boolean {
  let fills = false;
  state.field(marksField).cells.between(from, to, (start, end) => { fills ||= start === from && end === to; });
  return fills;
}

/**
 * At the end of a cell the cursor belongs to the words before it. CodeMirror would else put it behind the edge of the cell,
 * where an input method writes until its word is chosen, and pushes the next cells away (T-2215).
 */
const inItsCell = (hidden: readonly Hidden[], range: SelectionRange): SelectionRange =>
  range.empty && hidden.some(({ from, side }) => from === range.head && side !== "after") && !bare(hidden, range.head)
    ? EditorSelection.cursor(range.head, -1, range.bidiLevel ?? undefined, range.goalColumn)
    : range;

/** Keeps the cursor out of what is not shown, wherever a key, a click or an undo would put it. */
const stayOutside = EditorState.transactionFilter.of((tr) => {
  if (tr.selection === undefined && !tr.docChanged) return tr;
  const { hidden } = tr.state.field(marksField);
  // What is selected beyond a line takes in its marks, and so does all of the Doc: they are copied and replaced with the words.
  const place = (at: number, other: number) => {
    const line = tr.newDoc.lineAt(at);
    return (at === line.from && other > line.to) || (at === line.to && other < line.from) ? at : placeOutside(hidden, at);
  };
  const fix = (range: SelectionRange) => {
    if (range.from === 0 && range.to === tr.newDoc.length && !range.empty) return range;
    const [anchor, head] = [place(range.anchor, range.head), place(range.head, range.anchor)];
    return anchor === range.anchor && head === range.head ? range : EditorSelection.range(anchor, head);
  };
  const { main } = tr.state.selection;
  // What an input method is composing stays where it is, and so does the cursor when another one's words are laid in.
  const fixed = inItsCell(hidden, composing(tr) || tr.annotation(Transaction.remote) === true ? main : fix(main));
  return fixed.eq(main, true) ? tr : [tr, { selection: EditorSelection.create([fixed]), sequential: true }];
});

export function allSelected({ doc, selection: { main: { from, to, empty } } }: EditorState): boolean {
  return !empty && from === 0 && to === doc.length;
}

/** Whether someone changes what stands in the row being written, by anything but the table's own keys. With all of the Doc selected, the table goes too. */
function writesInRow(tr: Transaction): boolean {
  const by = (event: string): boolean => tr.isUserEvent(event);
  return tr.docChanged && tr.startState.field(liveSpan).kind === "tableRow" && !allSelected(tr.startState) &&
    ["input", "delete", "move"].some(by) && !["input.split", "move.outline"].some(by);
}

/**
 * The bars of a row, and the line under the head, are not seen: what is typed, pasted or deleted over them leaves them, or
 * the table would be text. What is written over words of several cells goes where those begin. It comes before the other
 * filters, but is no `changeFilter`: that drops the text of a change that begins right where what it keeps does (T-2213).
 */
const holdBars = Prec.lowest(EditorState.transactionFilter.of((tr) => {
  const { startState: state } = tr;
  // `endAtCell` has a word more precise for a key that deletes.
  if (!writesInRow(tr) || (state.selection.main.empty && tr.isUserEvent("delete"))) return tr;
  // CodeMirror's keys that put a line elsewhere, or a second one there, know nothing of a head and what stands under it.
  if (tr.isUserEvent("move.line") || tr.isUserEvent("input.copyline")) return [];
  const { hidden } = state.field(marksField);
  const edits: { from: number; to: number; insert?: Text }[] = [];
  const bars: Span[] = [];
  tr.changes.iterChanges((from, to, _start, _end, insert) => {
    const words: { from: number; to: number; insert?: Text }[] = [];
    let at = from;
    for (const bar of hidden) {
      if (bar.to <= at || bar.from >= to) continue;
      if (at < bar.from) words.push({ from: at, to: bar.from });
      at = Math.min(to, bar.to);
      bars.push({ from: Math.max(from, bar.from), to: at });
    }
    if (at < to) words.push({ from: at, to });
    if (insert.length > 0) {
      const place = from < to ? placeOutside(hidden, from) : from;
      if (words[0]?.from === place) words[0].insert = insert;
      else words.unshift({ from: place, to: place, insert });
    }
    edits.push(...words);
  }, true);
  if (bars.length === 0) return tr;
  const changes = state.changes(edits);
  // Where the cursor would be without the bars, and where that is with them.
  const back = state.changes(bars).map(changes).invertedDesc;
  return {
    changes,
    ...(tr.selection === undefined ? {} : { selection: tr.selection.map(back) }),
    effects: StateEffect.mapEffects(tr.effects, back),
    userEvent: tr.annotation(Transaction.userEvent)!,
    scrollIntoView: tr.scrollIntoView,
  };
}));

/** A key that deletes a word or a line ends where the cell does. */
const endAtCell = EditorState.transactionFilter.of((tr) => {
  const { doc, selection: { main: { head, empty } } } = tr.startState;
  if (!empty || !tr.isUserEvent("delete") || tr.startState.field(liveSpan).kind !== "tableRow") return tr;
  const line = doc.lineAt(head);
  const cell = rowCells(line.text, head - line.from).find((each) => head <= line.from + each.to);
  const [first, last] = [line.from + (cell?.from ?? 0), line.from + (cell?.to ?? 0)];
  let [from, to] = [doc.length, 0];
  tr.changes.iterChangedRanges((a, b) => { [from, to] = [Math.min(from, a), Math.max(to, b)]; });
  if (from >= first && to <= last) return tr;
  [from, to] = [Math.max(from, first), Math.min(to, last)];
  return from < to ? { changes: { from, to }, selection: { anchor: from }, userEvent: "delete" } : [];
});

/** How many cells a row has, and under the head the line as it stands. */
const cellsOf = (row: string): string => row.split("\n").map((line, index) => (index === 1 ? line : rowCells(line).length)).join("\n");

const BEGINS = /^\s*\|/;
/** A bar at the end that no backslash makes text. */
const ENDS = /(?:^|[^\\])(?:\\\\)*\|\s*$/;

/**
 * The last word on a row: whatever is written in it, and however, it has the cells it had, and the line under the head
 * stays. A bar put in becomes text, and a row without bars at its ends gets them: `-` in its first cell would else begin
 * a list. What would still take a cell away, or make one, is not done.
 */
const keepCells = EditorState.transactionFilter.of((tr) => {
  if (!writesInRow(tr)) return tr;
  const { startState: { doc }, startState } = tr;
  const { from, to } = startState.field(liveSpan);
  const line = doc.lineAt(from);
  // What an input method is composing stays where it is.
  const bars = (changes: ChangeDesc) => composing(tr) ? [] : [
    ...(BEGINS.test(line.text) ? [] : [{ from: changes.mapPos(line.from, -1), insert: "| " }]),
    ...(ENDS.test(line.text) ? [] : [{ from: changes.mapPos(lineEnd(line), 1), insert: " |" }]),
  ];
  const before = cellsOf(doc.sliceString(from, to));
  const kept = (changes: ChangeSet): boolean => {
    const all = changes.compose(ChangeSet.of(bars(changes), changes.newLength));
    const row = all.apply(doc).sliceString(all.mapPos(from, -1), all.mapPos(to, 1));
    const [first = ""] = row.split("\n");
    return cellsOf(row) === before && (composing(tr) || (BEGINS.test(first) && ENDS.test(first)));
  };
  const edits: { from: number; to: number; insert: string }[] = [];
  let plain = true;
  /** Where the cursor goes on: words may be taken out of a cell after it too. */
  let last: number | undefined;
  tr.changes.iterChanges((a, b, _from, end, inserted) => {
    const words = inserted.toString();
    if (end >= tr.newSelection.main.to) last ??= b;
    edits.push({ from: a, to: b, insert: inCell(words) });
    if (/[|\r\n]/.test(words)) plain = false;
  }, true);
  last ??= edits.at(-1)!.to;
  const asText = startState.changes(edits);
  if (!plain && kept(asText)) return [written(asText, asText.mapPos(last, 1)), { changes: bars(asText), sequential: true }];
  if (kept(tr.changes)) return bars(tr.changes).length === 0 ? tr : [tr, { changes: bars(tr.changes), sequential: true }];
  // A backslash right before a bar would make that one text.
  const apart = startState.changes([...edits, { from: last, insert: " " }]);
  return kept(apart) ? [written(apart, apart.mapPos(last, 1) - 1), { changes: bars(apart), sequential: true }] : [];

  function written(changes: ChangeSet, anchor: number) {
    return { changes, selection: { anchor }, userEvent: tr.annotation(Transaction.userEvent)!, scrollIntoView: true };
  }
});

/** A state to begin with: the cursor of a new one goes through no change that would keep it out of the marks. */
export const outsideMarks = (state: EditorState): EditorState => state.update({ selection: state.selection }).state;

export const liveMarks = [beingComposed, marksField, stayOutside, holdBars, keepCells, endAtCell, EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing))];
