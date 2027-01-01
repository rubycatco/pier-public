import { EditorSelection, Facet, StateEffect, StateField, Transaction, type EditorState, type SelectionRange, type Line, type Text } from "@codemirror/state";
import { Decoration, EditorView, keymap } from "@codemirror/view";

import { blockAt, docBlocks, type DocBlock, type Span } from "./docBlocks.ts";
import { lineShape, rowCells } from "./liveLine.ts";

export interface LiveSpan extends Span {
  /** What the block is, when it is one: `paragraph`, `listItem`, `tableRow`, `code`… */
  readonly kind: string | undefined;
  /** The rendered Markdown only changes when the cursor leaves this span. */
  readonly preview: Span & { readonly text: string };
}

/** The blocks of a Doc as they are written in: a table row is all of its line, since what is written before its first bar is a cell too. */
export function writtenBlocks(text: string): DocBlock[] {
  return docBlocks(text).map((block) => {
    if (block.type !== "tableRow") return block;
    const after = /^[ \t]*/.exec(text.slice(block.to))![0].length;
    return { ...block, from: text.lastIndexOf("\n", block.from) + 1, to: block.to + after };
  });
}

/** An input method is done: what it wrote is drawn now. */
export const redrawMarks = StateEffect.define<null>();
export const composing = (tr: Transaction): boolean => tr.isUserEvent("input.type.compose");
/**
 * Whether CodeMirror itself puts the letters of an input method into the page, as in Chrome on Android. The browser then
 * writes nothing there that drawing could break, and does not tell the page when a word is done.
 */
export const putsInLetters = Facet.define<boolean, boolean>({ combine: (values) => values.includes(true) });
/**
 * The letters an input method writes, from the first one until `redrawMarks`, or until the cursor leaves them. After each
 * Safari says that all of them are selected, and then where the cursor is. That is no move of the writer's, and nothing is
 * drawn anew for it: CodeMirror would lose the bar after them, and read the next cell of a table as a part of them (T-2215).
 */
export const beingComposed = StateField.define<Span | undefined>({
  create: () => undefined,
  update(before, tr) {
    if (tr.startState.facet(putsInLetters)) return undefined;
    const was = before && { from: tr.changes.mapPos(before.from, -1), to: tr.changes.mapPos(before.to, 1) };
    let { from, to } = tr.newSelection.main;
    if (!composing(tr)) return was && !tr.docChanged && from >= was.from && to <= was.to && !tr.effects.some((effect) => effect.is(redrawMarks)) ? was : undefined;
    tr.changes.iterChangedRanges((_from, _to, start, end) => { [from, to] = [Math.min(from, start), Math.max(to, end)]; });
    return was && was.from <= to && was.to >= from ? { from: Math.min(from, was.from), to: Math.max(to, was.to) } : { from, to };
  },
});

function reveal(text: string, selection: SelectionRange): LiveSpan {
  const blocks = writtenBlocks(text);
  const start = blockAt(blocks, selection.from);
  const end = blockAt(blocks, selection.to);
  const from = start?.from ?? (selection.from === 0 ? 0 : text.lastIndexOf("\n", selection.from - 1) + 1);
  const next = text.indexOf("\n", selection.to);
  // The editor keeps CRLF verbatim. Neither half of the break belongs to an empty line.
  const lineEnd = next < 0 ? text.length : next > selection.to && text[next - 1] === "\r" ? next - 1 : next;
  const to = end?.to ?? lineEnd;
  return { from, to, kind: start === end ? start?.type : undefined, preview: { from, to, text } };
}

/** The line at `pos` now begins as another kind of block, or a line came or went: the page draws the blocks anew. */
function reshaped(tr: Transaction, kind: string | undefined): boolean {
  if (!tr.docChanged || kind === "code" || composing(tr)) return false;
  const [before, after] = [tr.startState.doc, tr.newDoc];
  if (before.lines !== after.lines) return true;
  return lineShape(before.lineAt(tr.startState.selection.main.head).text) !== lineShape(after.lineAt(tr.newSelection.main.head).text);
}

/**
 * One CodeMirror document and history. Only the source of the active passage occupies
 * space here. Its two neighbours are already laid out by the Doc's Markdown renderer.
 * Mapping the two boundaries keeps composition and ordinary typing off the parser path.
 */
export const liveSpan = StateField.define<LiveSpan>({
  create: (state) => reveal(state.doc.toString(), state.selection.main),
  update(previous, tr) {
    const selection = tr.newSelection.main;
    // Text others added right after this span is not part of it.
    if (tr.annotation(Transaction.remote) === true) return reveal(tr.newDoc.toString(), selection);
    let outside = false;
    tr.changes.iterChangedRanges((start, end) => {
      if (start < previous.from || end > previous.to) outside = true;
    });
    const from = tr.changes.mapPos(previous.from, -1);
    const to = tr.changes.mapPos(previous.to, 1);
    const collapsed = selection.empty && !tr.startState.selection.main.empty && !tr.docChanged && tr.state.field(beingComposed, false) === undefined;
    const restructure = tr.isUserEvent("input.split") || tr.isUserEvent("move.outline") || tr.isUserEvent("undo") || tr.isUserEvent("redo") || reshaped(tr, previous.kind);
    if (outside || collapsed || restructure || selection.from < from || selection.to > to) return reveal(tr.newDoc.toString(), selection);
    return tr.docChanged ? { from, to, kind: previous.kind, preview: previous.preview } : previous;
  },
  provide: (field) => EditorView.decorations.from(field, ({ from, to, preview }) => {
    const end = to + preview.text.length - preview.to;
    const mask = Decoration.replace({});
    return Decoration.set([...(from ? [mask.range(0, from)] : []), ...(to < end ? [mask.range(to, end)] : [])]);
  }),
});

export function currentOffset(state: EditorState, pos: number): number {
  const { preview, to } = state.field(liveSpan);
  return pos >= preview.to ? pos + to - preview.to : pos;
}

export function lineBreak(doc: Text, at: number): string {
  const line = doc.lineAt(at);
  return doc.line(line.to < doc.length || line.number === 1 ? line.number : line.number - 1).text.endsWith("\r") ? "\r\n" : "\n";
}

/** Where the words of a line end. The editor keeps the first half of a CRLF in it. */
export const lineEnd = (line: Line): number => line.to - Number(line.text.endsWith("\r"));

/** Puts `before` and `after` in place of a line, as a block apart from what stands right above and below it, with the cursor between the two. */
export function blockOf(state: EditorState, at: number, before: string, after = "") {
  const { doc } = state;
  const line = doc.lineAt(at);
  const end = lineBreak(doc, at);
  const apart = (number: number): string => (number < 1 || number > doc.lines || doc.line(number).text.trim() === "" ? "" : end);
  const above = `${apart(line.number - 1)}${before.replace(/\r?\n/g, end)}`;
  return {
    changes: { from: line.from, to: lineEnd(line), insert: `${above}${after.replace(/\r?\n/g, end)}${apart(line.number + 1)}` },
    selection: { anchor: line.from + above.length },
    // A step of its own to undo, and the block is drawn at once.
    userEvent: "input.split",
    scrollIntoView: true,
  };
}

/** Where up or down puts the cursor in the line it comes to: as far in as it was, and in a table in the same column. */
export function placeInLine(state: EditorState, neighbour: Span & { readonly type: string }, edge: number): number {
  const { doc, selection: { main: { head } } } = state;
  const { from, kind } = state.field(liveSpan);
  const line = doc.lineAt(neighbour.type === "tableRow" ? neighbour.from : edge);
  const here = doc.lineAt(kind === "tableRow" ? from : head);
  const cells = kind === "tableRow" && neighbour.type === "tableRow" ? rowCells(here.text, head - here.from) : [];
  const column = cells.findIndex((cell) => head <= here.from + cell.to);
  const cell = rowCells(line.text)[column];
  const target = cell === undefined
    ? Math.min(neighbour.to, line.to, line.from + head - here.from)
    : line.from + Math.min(cell.to, cell.from + head - here.from - cells[column]!.from);
  return /[\uDC00-\uDFFF]/.test(line.text.charAt(target - line.from)) ? target - 1 : target;
}

/** `edges` is where the cursor may stand first and last in the block, when that is not all of it. */
export function moveOut(view: EditorView, forward: boolean, extend: boolean, vertical: boolean, edges: Span = view.state.field(liveSpan)): boolean {
  const { state } = view;
  const { doc } = state;
  const selection = state.selection.main;
  if (!extend && !selection.empty) return false;
  const { from, to } = state.field(liveSpan);
  const { head } = selection;
  if (vertical) {
    const next = view.moveVertically(selection, forward);
    if (next.head !== head && next.head >= from && next.head <= to) return false;
    const here = view.coordsAtPos(head);
    const edge = view.coordsAtPos(forward ? edges.to : edges.from);
    if (here && edge && Math.abs(here.top - edge.top) > view.defaultLineHeight * 0.5) return false;
  } else if (head !== (forward ? edges.to : edges.from)) return false;
  if (forward ? to === doc.length : from === 0) return false;

  const blocks = docBlocks(doc.toString());
  const neighbour = forward ? blocks.find((b) => b.from > to) : blocks.findLast((b) => b.to < from);
  let target = forward ? neighbour?.from ?? doc.length : neighbour?.to ?? 0;
  if (vertical && neighbour) target = placeInLine(state, neighbour, target);
  view.dispatch({ selection: EditorSelection.single(extend ? selection.anchor : target, target), userEvent: "select.keyboard" });
  return true;
}

/**
 * The ends of a line, and pressed again of the whole unwrapped line. The other blocks are hidden on the same line as the
 * ends of this one, so what CodeMirror takes for the end of the last line is the end of the Doc.
 */
export function toLineEnd(view: EditorView, forward: boolean, extend: boolean): boolean {
  const { state } = view;
  const { from, to } = state.field(liveSpan);
  const selection = state.selection.main;
  const line = state.doc.lineAt(selection.head);
  const edge = view.moveToLineBoundary(selection, forward);
  const whole = forward ? Math.min(to, line.to) : Math.max(from, line.from);
  const inside = edge.head !== selection.head && (forward ? edge.head < whole : edge.head > whole);
  const cursor = inside ? edge : EditorSelection.cursor(whole);
  view.dispatch({ selection: extend ? EditorSelection.range(selection.anchor, cursor.head) : cursor, scrollIntoView: true, userEvent: "select" });
  return true;
}

function join(view: EditorView, back: boolean): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || state.readOnly) return false;
  const line = state.doc.lineAt(head);
  if (head !== (back ? line.from : line.to)) return false;
  const separator = lineBreak(state.doc, head);
  const length = separator.length;
  const from = back ? head - length * 2 : head;
  const to = from + length * 2;
  if (from < 0 || to > state.doc.length || state.sliceDoc(from, to) !== separator.repeat(2)) return false;
  // Structural edits need their own undo steps even when Enter and Backspace are consecutive.
  view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "input.join" });
  return true;
}

export const liveKeys = keymap.of([
  ...["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].map((key, index) => ({
    key,
    run: (view: EditorView) => moveOut(view, index % 2 === 1, false, index < 2),
    shift: (view: EditorView) => moveOut(view, index % 2 === 1, true, index < 2),
  })),
  ...[{ key: "Home" }, { key: "End" }, { mac: "Cmd-ArrowLeft" }, { mac: "Cmd-ArrowRight" }].map((key, index) => ({
    ...key,
    run: (view: EditorView) => toLineEnd(view, index % 2 === 1, false),
    shift: (view: EditorView) => toLineEnd(view, index % 2 === 1, true),
    preventDefault: true,
  })),
  { key: "Backspace", run: (view) => join(view, true) },
  { key: "Delete", run: (view) => join(view, false) },
  { key: "Enter", run(view) {
    const { state } = view;
    if (state.readOnly) return false;
    const { head } = state.selection.main;
    const { preview } = state.field(liveSpan);
    const block = blockAt(docBlocks(preview.text), preview.from);
    if (block?.type !== "paragraph") return false;
    view.dispatch(state.replaceSelection(lineBreak(state.doc, head).repeat(2)), { userEvent: "input.split", scrollIntoView: true });
    return true;
  } },
]);
