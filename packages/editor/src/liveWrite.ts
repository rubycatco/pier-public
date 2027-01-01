/**
 * Writing in the block being edited as it is drawn (T-2148): Enter goes on with a list or leaves it, Backspace before the
 * first word takes the mark away, a mark typed there makes the block another kind, Tab goes through the cells of a table.
 */

import { startCompletion } from "@codemirror/autocomplete";
import { selectLineDown, selectLineUp } from "@codemirror/commands";
import { EditorSelection, Prec, type EditorState, type Line, type Text, type TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

import { blockAt, type Span } from "./docBlocks.ts";
import { formatted, MARKS, readsAlike } from "./docFormat.ts";
import { outlineEdit } from "./docOutlineEdit.ts";
import { blockOf, lineBreak, lineEnd, liveSpan, moveOut, toLineEnd, writtenBlocks } from "./liveDoc.ts";
import { liveHalves } from "./liveHalves.ts";
import { inCell, isTableRule, linePrefix, nextMark, rowCells, typedMark, type LinePrefix } from "./liveLine.ts";
import { allSelected, overMarks, seenSelection, shownEdges } from "./liveMarks.ts";

const blank = (doc: Text, number: number): boolean => number < 1 || number > doc.lines || doc.line(number).text.trim() === "";

/** Goes on in a new line that begins with `insert`. The spaces the cursor stood before would only hang at its beginning. */
function split(view: EditorView, insert: string, cursor = insert.length): boolean {
  const { from, to } = view.state.selection.main;
  const spaces = /^[ \t]*/.exec(view.state.sliceDoc(to, view.state.doc.lineAt(to).to))![0].length;
  view.dispatch({ changes: { from, to: to + spaces, insert }, selection: { anchor: from + cursor }, userEvent: "input.split", scrollIntoView: true });
  return true;
}

/** The item this one is inside of, or the one before it that it could go inside of. */
function itemAbove(state: EditorState, line: Line, { indent }: LinePrefix, beside = false): LinePrefix | undefined {
  for (let n = line.number - 1; n >= 1; n--) {
    const { text } = state.doc.line(n);
    const above = linePrefix(text);
    if (above === undefined ? /^\S/.test(text) : above.kind === "heading" || above.kind === "quote") return undefined;
    if (above === undefined || above.indent > indent) continue;
    if (above.indent < indent) return beside ? undefined : above;
    if (beside) return above;
  }
  return undefined;
}

/** The mark of an item with nothing in it, as it is at another depth. A number goes on from `before`. */
const markAt = (text: string, prefix: LinePrefix, indent: number, before?: LinePrefix): string =>
  prefix.kind === "number"
    ? nextMark({ ...prefix, indent, mark: before?.kind === "number" ? before.mark : "0." })
    : `${" ".repeat(indent)}${text.slice(prefix.indent, prefix.length)}`;

const remark = (state: EditorState, line: Line, prefix: LinePrefix, mark: string) => ({
  changes: { from: line.from, to: line.from + prefix.length, insert: mark },
  selection: { anchor: line.from + mark.length + Math.max(0, state.selection.main.head - line.from - prefix.length) },
  userEvent: "input.split",
  scrollIntoView: true,
});

function enter(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly || view.composing) return false;
  const { from, empty } = state.selection.main;
  const { kind, ...span } = state.field(liveSpan);
  const line = state.doc.lineAt(from);
  const end = lineBreak(state.doc, from);
  const last = from === lineEnd(line);
  if (kind === "tableRow") return nextRow(view);
  if (!empty) return false;
  const fence = /^(`{3,})[\w-]*$/.exec(line.text.trim());
  if (fence !== null && last && line.from <= span.from && !/\n\s*`{3,}\s*$/.test(state.sliceDoc(from, span.to))) return split(view, `${end}${end}${fence[1]}`, end.length);
  if (kind === "code") return false;
  const prefix = linePrefix(line.text);
  if (prefix === undefined) {
    if (kind !== undefined && kind !== "paragraph") return false;
    // An empty line under another is the paragraph asked for already: more of them are never seen.
    return line.text.trim() === "" && blank(state.doc, line.number - 1) ? true : split(view, end.repeat(2));
  }
  const words = line.from + prefix.length;
  if (prefix.kind === "heading") {
    if (from > words || last) return split(view, end.repeat(2));
    // Before its first word a heading moves down, with the cursor on the line that leaves above it.
    view.dispatch({ changes: { from: line.from, insert: end.repeat(2) }, selection: { anchor: line.from }, userEvent: "input.split", scrollIntoView: true });
    return true;
  }
  if (line.text.slice(prefix.length).trim() === "") {
    const outer = itemAbove(state, line, prefix);
    view.dispatch(outer === undefined ? blockOf(state, from, "") : remark(state, line, prefix, nextMark(outer)));
    return true;
  }
  // Two lines of a quote run together when they are read; a line between them keeps them apart.
  return split(view, `${end}${prefix.kind === "quote" ? `${prefix.mark}${end}` : ""}${nextMark(prefix)}`);
}

function unmark(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || state.readOnly || view.composing) return false;
  const { kind } = state.field(liveSpan);
  const line = state.doc.lineAt(head);
  if (kind === "tableRow" || kind === "code") return false;
  const prefix = linePrefix(line.text);
  if (prefix === undefined) {
    // The rest of an item stands under its first line by spaces that are not shown.
    const spaces = /^[ \t]*/.exec(line.text)![0].length;
    if (kind !== "listItem" || spaces === 0 || head !== line.from + spaces || line.number === 1) return false;
    view.dispatch({ changes: { from: lineEnd(state.doc.line(line.number - 1)), to: head }, userEvent: "input.join" });
    return true;
  }
  if (head !== line.from + prefix.length) return false;
  const words = line.text.slice(prefix.length).trimEnd();
  const outer = itemAbove(state, line, prefix);
  if (outer === undefined) view.dispatch({ ...blockOf(state, head, "", words), userEvent: "input.join" });
  // With words, what is inside the item goes along.
  else if (words !== "") view.dispatch({ ...outlineEdit(state, "outdent"), userEvent: "move.outline" });
  else view.dispatch(remark(state, line, prefix, markAt(line.text, prefix, outer.indent, outer)));
  return true;
}

/** Tab in an item with nothing in it yet. Markdown does not see one below words as an item, so the outline's own keys leave it. */
function shiftEmpty(view: EditorView, back: boolean): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const prefix = linePrefix(line.text);
  if (state.readOnly || prefix === undefined || prefix.kind === "heading" || prefix.kind === "quote" || line.text.slice(prefix.length).trim() !== "") return false;
  const above = itemAbove(state, line, prefix, !back);
  if (above === undefined) return false;
  view.dispatch(remark(state, line, prefix, back ? markAt(line.text, prefix, above.indent, above) : markAt(line.text, prefix, above.box ?? above.length)));
  return true;
}

/** Delete at the end of a line brings up the words of the next one of the block, without the mark that is not shown. */
function pull(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  const { kind, to } = state.field(liveSpan);
  const line = state.doc.lineAt(head);
  if (!empty || state.readOnly || view.composing || kind === "tableRow" || kind === "code" || head !== lineEnd(line) || line.to >= to) return false;
  const next = state.doc.line(line.number + 1);
  const hidden = linePrefix(next.text)?.length ?? (kind === "listItem" ? /^[ \t]*/.exec(next.text)![0].length : 0);
  if (hidden === 0) return false;
  view.dispatch({ changes: { from: head, to: next.from + hidden }, userEvent: "input.join" });
  return true;
}

/** `## `, `- `, `[] ` before the first word, also where another mark stands: that one gives way. */
const markTyped = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  if (view.composing || state.readOnly || from !== to) return false;
  const { kind } = state.field(liveSpan);
  const line = state.doc.lineAt(from);
  if (text !== " " || kind === "code" || kind === "tableRow" || kind === "html") return false;
  const prefix = linePrefix(line.text);
  const words = line.from + (prefix?.length ?? 0);
  const mark = typedMark(state.sliceDoc(words, from));
  if (mark === undefined) return false;
  const alone = `${line.text.slice(0, prefix?.indent ?? 0)}${mark}`;
  view.dispatch({ changes: { from: line.from, to: from, insert: alone }, selection: { anchor: line.from + alone.length }, userEvent: "input.type" });
  return true;
});

/**
 * What is typed over a selection that goes into another line is put in here, not by the browser. The browser joins the
 * lines itself, as plain text: the marks hidden in them would be gone from what is read back, and so would the rest of
 * the Doc, which is folded into the last one. An input method needs no such thing: CodeMirror deletes the selection first.
 */
const typedOverLines = EditorView.domEventHandlers({
  beforeinput(event, view) {
    const { state } = view;
    const { data: text, inputType, isComposing } = event;
    const { from, to } = state.selection.main;
    if (inputType !== "insertText" || text === null || isComposing || view.composing || state.readOnly || to <= state.doc.lineAt(from).to) return false;
    const insert = () => state.update({ ...state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true });
    if (!state.facet(EditorView.inputHandler).some((handle) => handle(view, from, to, text, insert))) view.dispatch(insert());
    return true;
  },
});

// --- Tables

function rowLine(doc: Text, number: number): number | undefined {
  if (number < 1 || number > doc.lines) return undefined;
  const { text } = doc.line(number);
  return text.includes("|") && text.trim() !== "" ? number : undefined;
}

function emptyRow(columns: number): string {
  return `|${"  |".repeat(columns)}`;
}

function nextRow(view: EditorView): boolean {
  const { state } = view;
  const { doc } = state;
  const line = doc.lineAt(state.selection.main.head);
  const cells = rowCells(line.text);
  if (cells.length === 0) return false;
  const under = doc.lines > line.number && isTableRule(doc.line(line.number + 1).text) ? line.number + 1 : line.number;
  const next = rowLine(doc, under + 1);
  // An empty last row left with Enter was one too many: the text goes on under the table.
  if (next === undefined && state.readOnly) return true;
  if (next === undefined && under === line.number && cells.every((cell) => line.text.slice(cell.from, cell.to).trim() === "")) {
    view.dispatch(blockOf(state, line.from, ""));
    return true;
  }
  if (next !== undefined) return toCell(view, doc.line(next).from + (rowCells(doc.line(next).text)[0]?.from ?? 0));
  const end = lineBreak(doc, line.from);
  const at = lineEnd(doc.line(under));
  view.dispatch({ changes: { from: at, insert: `${end}${emptyRow(cells.length)}` }, selection: { anchor: at + end.length + 2 }, userEvent: "input.split", scrollIntoView: true });
  return true;
}

function toCell(view: EditorView, anchor: number, head = anchor): boolean {
  // All of the cell, with its padding: a wide table scrolls to it.
  const effects = EditorView.scrollIntoView(EditorSelection.range(anchor, head), { xMargin: 12 });
  view.dispatch({ selection: EditorSelection.single(anchor, head), userEvent: "select.keyboard", effects });
  return true;
}

function tab(view: EditorView, back: boolean): boolean {
  const { state } = view;
  const { kind } = state.field(liveSpan);
  if (view.composing || kind === "code") return false;
  if (kind !== "tableRow") return shiftEmpty(view, back);
  const { doc } = state;
  const line = doc.lineAt(state.selection.main.head);
  const { head } = state.selection.main;
  const cells = rowCells(line.text, head - line.from);
  const here = cells.findIndex((cell) => head <= line.from + cell.to);
  const enterCell = (number: number, index: number): boolean => {
    const target = doc.line(number);
    const cell = rowCells(target.text).at(index);
    if (cell === undefined) return true;
    const words = target.text.slice(cell.from, cell.to).trim() !== "";
    return toCell(view, target.from + cell.from, target.from + (words ? cell.to : cell.from));
  };
  const next = here + (back ? -1 : 1);
  if (next >= 0 && next < cells.length) return enterCell(line.number, next);
  if (!back) return nextRow(view);
  let above = line.number - 1;
  if (above >= 1 && isTableRule(doc.line(above).text)) above -= 1;
  return rowLine(doc, above) === undefined ? true : enterCell(above, -1);
}

/** Home and End stay in the cell. */
function cellEnd(view: EditorView, forward: boolean, extend: boolean): boolean {
  const { state } = view;
  const { anchor, head } = state.selection.main;
  if (state.field(liveSpan).kind !== "tableRow") return false;
  const line = state.doc.lineAt(head);
  const cell = rowCells(line.text, head - line.from).find((each) => head <= line.from + each.to);
  if (cell === undefined) return false;
  const at = line.from + (forward ? cell.to : cell.from);
  view.dispatch({ selection: { anchor: extend ? anchor : at, head: at }, userEvent: "select", scrollIntoView: true });
  return true;
}

// --- Words

export type Format = "bold" | "italic" | "code" | "link" | "heading" | "bullet" | "todo";

/** Two marks around the cursor, for the words to come, or taken away when nothing stands between them. */
function pairAtCursor(state: EditorState, mark: string): TransactionSpec {
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const [before, after] = [line.text.slice(0, head - line.from), line.text.slice(head - line.from)];
  const sign = mark.charAt(0);
  // `***` is bold and italic at once.
  const both = Math.min(before.length - before.replace(new RegExp(`[${sign}]+$`), "").length, after.length - after.replace(new RegExp(`^[${sign}]+`), "").length);
  const off = mark.length === 2 ? both >= 2 : both % 2 === 1;
  const size = mark.length;
  return off
    ? { changes: { from: head - size, to: head + size }, selection: { anchor: head - size }, userEvent: "input.format" }
    : { changes: { from: head, insert: mark + mark }, selection: { anchor: head + size }, userEvent: "input.format" };
}

/** Whether the Doc says what it did with `insert` in place of these words. */
const saysTheSame = (state: EditorState, { from, to }: Span, insert: string): boolean => {
  const text = state.doc.toString();
  return readsAlike(text, `${text.slice(0, from)}${insert}${text.slice(to)}`);
};

function reline(state: EditorState, mark: string) {
  const line = state.doc.lineAt(state.selection.main.head);
  const old = line.text.slice(0, linePrefix(line.text)?.length ?? 0);
  if (old === mark) {
    const at = Math.max(line.from + old.length, state.selection.main.head);
    return { ...blockOf(state, line.from, state.sliceDoc(line.from + old.length, at), state.sliceDoc(at, line.to).trimEnd()), userEvent: "input.format" };
  }
  const moved = (at: number) => line.from + mark.length + Math.max(0, at - line.from - old.length);
  const { anchor, head } = state.selection.main;
  return { changes: { from: line.from, to: line.from + old.length, insert: mark }, selection: { anchor: moved(anchor), head: moved(head) }, userEvent: "input.format" };
}

export function formatWords(view: EditorView, what: Format): boolean {
  const { state } = view;
  const { kind } = state.field(liveSpan);
  if (state.readOnly || view.composing || kind === "code") return false;
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  if (what === "bold" || what === "italic" || what === "code") {
    const done = from === to ? undefined : formatted(state.doc.toString(), { from, to }, what);
    if (from === to) view.dispatch(pairAtCursor(state, MARKS[what]));
    else if (done !== undefined) view.dispatch({ changes: done.changes, selection: { anchor: done.from, head: done.to }, userEvent: "input.format" });
  } else if (what === "link") {
    const taken = seenSelection(state);
    const words = state.sliceDoc(taken.from, taken.to);
    const url = /^(?:https?:\/\/|#\/)[^\s|]+$/.test(words);
    // A link does not reach across lines or cells, nor halfway into bold words.
    if (/\n/.test(words) || (!taken.empty && !url && !saysTheSame(state, taken, `[${words}]()`))) return false;
    view.dispatch({
      changes: { from: taken.from, to: taken.to, insert: url ? `[](${words})` : `[${words}]()` },
      selection: { anchor: url ? taken.from + 1 : taken.from + words.length + 3 },
      userEvent: "input.format",
    });
  } else if (kind === "tableRow") return false;
  else {
    const now = linePrefix(line.text)?.mark;
    view.dispatch(reline(state, what === "bullet" ? "- " : what === "todo" ? "- [ ] " : now === "##" || now === "###" ? "### " : "## "));
  }
  view.focus();
  return true;
}

/** Goes on writing under the last words, on an empty line of its own. */
export function writeUnder(view: EditorView): void {
  const { state } = view;
  const text = state.doc.toString();
  const end = text.trimEnd().length;
  const gap = lineBreak(state.doc, state.doc.length).repeat(2);
  if (end > 0) view.dispatch({ changes: { from: end, to: text.length, insert: gap }, selection: { anchor: end + gap.length }, userEvent: "input.split" });
  view.focus();
}

/** Opens the list of blocks, on an empty line: this one, or a new one under the block the cursor is in. */
export function offerBlocks(view: EditorView): void {
  const { state } = view;
  if (state.readOnly || view.composing) return;
  const line = state.doc.lineAt(state.selection.main.head);
  if (line.text.trim() !== "") {
    const end = lineBreak(state.doc, line.to);
    const { to } = state.field(liveSpan);
    // The next item of a list stands right below: it goes on after the new block.
    const next = to < state.doc.length && state.doc.lineAt(to).number < state.doc.lines ? state.doc.line(state.doc.lineAt(to).number + 1).text.trim() : "";
    view.dispatch({ changes: { from: to, insert: end.repeat(next === "" ? 2 : 3) }, selection: { anchor: to + end.length * 2 }, userEvent: "input.split" });
  }
  const { head } = view.state.selection.main;
  view.dispatch({ changes: { from: head, insert: "/" }, selection: { anchor: head + 1 }, userEvent: "input.type" });
  view.focus();
  startCompletion(view);
}

/** An address pasted over words makes them a link. In a cell, all that is pasted stays in the cell. */
export function pasteWords(view: EditorView, pasted: string): boolean {
  const { state } = view;
  const { from, to, empty } = seenSelection(state);
  const { kind } = state.field(liveSpan);
  if (state.readOnly || kind === "code" || pasted === "") return false;
  const words = state.sliceDoc(from, to);
  const link = `[${words}](${pasted.trim()})`;
  if (!empty && /^https?:\/\/\S+$/.test(pasted.trim()) && !words.includes("\n") && !/^https?:/.test(words) && saysTheSame(state, { from, to }, kind === "tableRow" ? inCell(link) : link)) {
    view.dispatch({ changes: { from, to, insert: link }, selection: { anchor: from + words.length + pasted.trim().length + 4 }, userEvent: "input.paste" });
    return true;
  }
  if (kind !== "tableRow" || allSelected(state)) return false;
  view.dispatch({ ...state.replaceSelection(inCell(pasted)), userEvent: "input.paste", scrollIntoView: true });
  return true;
}

/** Puts a file in the cell the cursor is in. What is selected stays, as it does when one is added elsewhere. */
export function putInCell(view: EditorView, text: string): boolean {
  const { state } = view;
  const { doc, selection: { main: { head } } } = state;
  const block = blockAt(writtenBlocks(doc.toString()), head);
  if (state.readOnly || block?.type !== "tableRow") return false;
  // With all of a table selected, the cursor may be before its first bar, or after the line under its head.
  const line = doc.lineAt(block.from);
  const cells = rowCells(line.text, head - line.from);
  const cell = cells.find((each) => head <= line.from + each.to) ?? cells.at(-1);
  if (cell === undefined) return false;
  const at = Math.min(line.from + cell.to, Math.max(line.from + cell.from, head));
  const insert = inCell(text);
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.paste", scrollIntoView: true });
  return true;
}

const across = (forward: boolean, extend: boolean, vertical: boolean) => (view: EditorView) => moveOut(view, forward, extend, vertical, shownEdges(view.state));

/** What this key selects, by the words seen in it: a mark beside them would go with what is written over them, and the other of the pair stay. */
const bySight = (run: (view: EditorView) => boolean) => (view: EditorView): boolean => {
  if (!run(view)) return false;
  const seen = seenSelection(view.state);
  if (!seen.eq(view.state.selection.main)) view.dispatch({ selection: seen, userEvent: "select" });
  return true;
};

/** Shift with an arrow takes in the next letter or word that is seen: a mark that is not shown is no step of its own. */
const select = (forward: boolean, word: boolean) => bySight((view) => {
  const { state } = view;
  const { anchor, head } = state.selection.main;
  const start = overMarks(state, forward);
  const edges = shownEdges(state);
  if (!word && moveOut(view, forward, true, false, start === (forward ? edges.to : edges.from) ? { from: head, to: head } : edges)) return true;
  const cursor = EditorSelection.cursor(start);
  const range = EditorSelection.range(anchor, (word ? view.moveByGroup(cursor, forward) : view.moveByChar(cursor, forward)).head);
  // Without a mark on the way it is as anywhere.
  if (start === head && seenSelection(state, range).eq(range)) return false;
  view.dispatch({ selection: seenSelection(state, range), userEvent: "select", scrollIntoView: true });
  return true;
});

/** Back over a mark that is not shown: to the end of the line above, still within the block. */
function leftOverMark(view: EditorView): boolean {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty) return false;
  const line = state.doc.lineAt(head);
  const prefix = linePrefix(line.text);
  if (prefix === undefined || head !== line.from + prefix.length || line.from <= state.field(liveSpan).from) return false;
  view.dispatch({ selection: { anchor: line.from - 1 }, userEvent: "select.keyboard" });
  return true;
}

export const liveWriting = [
  markTyped,
  typedOverLines,
  liveHalves,
  Prec.high(
    keymap.of([
      { key: "Enter", run: enter },
      { key: "Shift-Enter", run: (view) => {
        const { kind } = view.state.field(liveSpan);
        if (kind === "tableRow") return enter(view);
        if (kind !== "paragraph" || view.state.readOnly) return false;
        view.dispatch({ ...view.state.replaceSelection(`\\${lineBreak(view.state.doc, view.state.selection.main.head)}`), userEvent: "input", scrollIntoView: true });
        return true;
      } },
      { key: "Backspace", run: unmark },
      { key: "Delete", run: pull },
      { key: "Tab", run: (view) => tab(view, false), shift: (view) => tab(view, true) },
      ...[{ key: "Home" }, { key: "End" }, { mac: "Cmd-ArrowLeft" }, { mac: "Cmd-ArrowRight" }].map((key, index) => {
        const to = (extend: boolean) => (view: EditorView) => cellEnd(view, index % 2 === 1, extend);
        return { ...key, run: to(false), shift: bySight((view) => to(true)(view) || toLineEnd(view, index % 2 === 1, true)) };
      }),
      { key: "ArrowLeft", run: (view) => leftOverMark(view) || across(false, false, false)(view), shift: select(false, false) },
      { key: "ArrowRight", run: across(true, false, false), shift: select(true, false) },
      { key: "Mod-ArrowLeft", mac: "Alt-ArrowLeft", shift: select(false, true) },
      { key: "Mod-ArrowRight", mac: "Alt-ArrowRight", shift: select(true, true) },
      { key: "ArrowUp", run: across(false, false, true), shift: bySight((view) => across(false, true, true)(view) || selectLineUp(view)) },
      { key: "ArrowDown", run: across(true, false, true), shift: bySight((view) => across(true, true, true)(view) || selectLineDown(view)) },
      { key: "Mod-b", run: (view) => formatWords(view, "bold") },
      { key: "Mod-i", run: (view) => formatWords(view, "italic") },
      { key: "Mod-e", run: (view) => formatWords(view, "code") },
    ]),
  ),
];
