import { EditorSelection, StateField, Transaction, type EditorState, type SelectionRange, type Text } from "@codemirror/state";
import { Decoration, EditorView, keymap } from "@codemirror/view";

import { blockAt, docBlocks, type Span } from "./docBlocks.ts";

export interface LiveSpan extends Span {
  /** The rendered Markdown only changes when the cursor leaves this span. */
  readonly preview: Span & { readonly text: string };
}

function reveal(text: string, selection: SelectionRange): LiveSpan {
  const blocks = docBlocks(text);
  const start = blockAt(blocks, selection.from);
  const end = blockAt(blocks, selection.to);
  const from = start?.from ?? (selection.from === 0 ? 0 : text.lastIndexOf("\n", selection.from - 1) + 1);
  const next = text.indexOf("\n", selection.to);
  // The editor keeps CRLF verbatim. Neither half of the break belongs to an empty line.
  const lineEnd = next < 0 ? text.length : next > selection.to && text[next - 1] === "\r" ? next - 1 : next;
  const to = end?.to ?? lineEnd;
  return { from, to, preview: { from, to, text } };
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
    const collapsed = selection.empty && !tr.startState.selection.main.empty && !tr.docChanged;
    const restructure = tr.isUserEvent("input.split") || tr.isUserEvent("move.outline") || tr.isUserEvent("undo") || tr.isUserEvent("redo");
    if (outside || collapsed || restructure || selection.from < from || selection.to > to) return reveal(tr.newDoc.toString(), selection);
    return tr.docChanged ? { from, to, preview: previous.preview } : previous;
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

function move(view: EditorView, forward: boolean, extend: boolean, vertical: boolean): boolean {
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
    const edge = view.coordsAtPos(forward ? to : from);
    if (here && edge && Math.abs(here.top - edge.top) > view.defaultLineHeight * 0.5) return false;
  } else if (head !== (forward ? to : from)) return false;
  if (forward ? to === doc.length : from === 0) return false;

  const blocks = docBlocks(doc.toString());
  const neighbour = forward ? blocks.find((b) => b.from > to) : blocks.findLast((b) => b.to < from);
  let target = forward ? neighbour?.from ?? doc.length : neighbour?.to ?? 0;
  if (vertical && neighbour) {
    const line = doc.lineAt(target);
    target = Math.min(neighbour.to, line.to, line.from + head - doc.lineAt(head).from);
    if (/[\uDC00-\uDFFF]/.test(line.text.charAt(target - line.from))) target--;
  }
  view.dispatch({ selection: EditorSelection.single(extend ? selection.anchor : target, target), userEvent: "select.keyboard" });
  return true;
}

/**
 * The ends of a line, and pressed again of the whole unwrapped line. The other blocks are hidden on the same line as the
 * ends of this one, so what CodeMirror takes for the end of the last line is the end of the Doc.
 */
function toLineEnd(view: EditorView, forward: boolean, extend: boolean): boolean {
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
    run: (view: EditorView) => move(view, index % 2 === 1, false, index < 2),
    shift: (view: EditorView) => move(view, index % 2 === 1, true, index < 2),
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
