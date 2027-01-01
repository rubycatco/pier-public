import { ChangeSet, type EditorState, type TransactionSpec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";

import { parseDoc, type MdastNode } from "./passages.ts";

type Operation = "indent" | "outdent" | "up" | "down";

const start = (node: MdastNode): number => node.position!.start!.offset!;
const end = (node: MdastNode): number => node.position!.end!.offset!;

interface Group {
  readonly siblings: readonly MdastNode[];
  readonly first: number;
  readonly last: number;
  readonly parent?: MdastNode;
}

/** A list item travels with its children. Inside a child list, operate on that level instead. */
function groupOf(container: MdastNode, from: number, to: number, parent?: MdastNode): Group | undefined {
  const siblings = container.children ?? [];
  const first = siblings.findIndex((item) => start(item) <= from && from <= end(item));
  const last = siblings.findLastIndex((item) => start(item) <= to && to <= end(item));
  if (first < 0 || last < first) return;
  const item = siblings[first]!;
  if (first === last) {
    if (item.type === "list" || item.type === "table") return groupOf(item, from, to);
    if (item.type === "listItem") {
      for (const child of item.children ?? []) {
        if (child.type === "list" && start(child) <= from && to <= end(child)) return groupOf(child, from, to, item);
      }
    }
  }
  if (container.type === "table" && first === 0) return;
  return { siblings, first, last, ...(parent ? { parent } : {}) };
}

function indent(state: EditorState, group: Group, out: boolean): TransactionSpec | undefined {
  const { parent, siblings, first, last } = group;
  const item = siblings[first]!;
  if (item.type !== "listItem") return;
  const previous = siblings[first - 1];
  const owner = out ? parent : previous;
  if (!owner) return;
  const line = state.doc.lineAt(start(item));
  const above = state.doc.lineAt(start(owner));
  const ownerColumn = start(owner) - above.from;
  const marker = /^(?:[-*+]|\d+[.)])[ \t]+/.exec(above.text.slice(ownerColumn));
  if (!marker) return;
  const width = out ? start(item) - line.from - ownerColumn : marker[0].length;
  if (width <= 0) return;
  const changes = [];
  const through = state.doc.lineAt(end(siblings[last]!)).number;
  for (let n = line.number; n <= through; n++) {
    const { from, text } = state.doc.line(n);
    if (!text.trim()) continue;
    if (out) {
      const remove = Math.min(width, /^[ \t]*/.exec(text)![0].length);
      if (remove) changes.push({ from, to: from + remove });
    } else {
      changes.push({ from, insert: " ".repeat(width) });
    }
  }
  // In CommonMark only "1." can interrupt the preceding paragraph to start
  // a nested ordered list. Restore the parent's numbering when lifting it.
  const ordinal = /^(\d+)[.)]/.exec(line.text.slice(start(item) - line.from));
  if (ordinal) {
    const ownerNumber = Number.parseInt(marker[0], 10);
    const insert = out && Number.isFinite(ownerNumber) ? String(ownerNumber + 1) : "1";
    if (insert !== ordinal[1]) changes.push({ from: start(item), to: start(item) + ordinal[1]!.length, insert });
  }
  const change = state.changes(changes);
  const { anchor, head } = state.selection.main;
  return { changes: change, selection: { anchor: change.mapPos(anchor, 1), head: change.mapPos(head, 1) } };
}

/** Markdown takes the list start from the first marker. Keep each slot's
 * original number (including repeated 1s) and the whitespace between slots. */
function swapNumbered(state: EditorState, items: readonly MdastNode[], down: boolean): TransactionSpec {
  const slots = items.map((item) => {
    const from = start(item);
    const line = state.doc.lineAt(from);
    const column = from - line.from;
    const digits = /^\d+/.exec(line.text.slice(column))![0];
    return { from, to: end(item), digits, indent: column + digits.length + 2 };
  });
  const from = slots[0]!.from;
  const selection = state.selection.main;
  let { anchor, head } = selection;
  let insert = "";
  for (const [index, slot] of slots.entries()) {
    const source = slots[(index + (down ? slots.length - 1 : 1)) % slots.length]!;
    if (index > 0) insert += state.sliceDoc(slots[index - 1]!.to, slot.from);
    const text = state.doc.slice(source.from, source.to);
    const edits = [{ from: 0, to: source.digits.length, insert: slot.digits }];
    // At 9 → 10, for example, a child needs one more space to stay nested.
    const shift = slot.indent - source.indent;
    if (shift !== 0) {
      const prefix = " ".repeat(source.indent);
      for (let n = 2; n <= text.lines; n++) {
        const line = text.line(n);
        if (!line.text.startsWith(prefix) || !line.text.trim()) continue;
        edits.push({ from: line.from, to: line.from + Math.max(0, -shift), insert: " ".repeat(Math.max(0, shift)) });
      }
    }
    const change = ChangeSet.of(edits, text.length);
    const map = (pos: number) => {
      const offset = pos - source.from;
      return from + insert.length + (offset < source.digits.length ? Math.min(offset, slot.digits.length) : change.mapPos(offset));
    };
    if (selection.anchor >= source.from && selection.anchor <= source.to) anchor = map(selection.anchor);
    if (selection.head >= source.from && selection.head <= source.to) head = map(selection.head);
    insert += change.apply(text).toString();
  }
  return { changes: { from, to: slots.at(-1)!.to, insert }, selection: { anchor, head } };
}

function swap(state: EditorState, group: Group, down: boolean): TransactionSpec | undefined {
  const { siblings, first, last } = group;
  const neighbour = siblings[down ? last + 1 : first - 1];
  // A table's header and delimiter stay above its data rows.
  if (!neighbour || (neighbour.type === "tableRow" && neighbour === siblings[0])) return;
  const a = siblings[first]!;
  const b = siblings[last]!;
  if (a.type === "listItem" && /^\d/.test(state.sliceDoc(start(a), start(a) + 1))) {
    return swapNumbered(state, siblings.slice(down ? first : first - 1, down ? last + 2 : last + 1), down);
  }
  const from = start(down ? a : neighbour);
  const to = end(down ? neighbour : b);
  const middle = end(down ? b : neighbour);
  const next = start(down ? neighbour : a);
  const insert = state.sliceDoc(next, to) + state.sliceDoc(middle, next) + state.sliceDoc(from, middle);
  const delta = down ? to - middle : from - next;
  const { anchor, head } = state.selection.main;
  return { changes: { from, to, insert }, selection: { anchor: anchor + delta, head: head + delta } };
}

export function outlineEdit(state: EditorState, operation: Operation): TransactionSpec | undefined {
  if (state.readOnly) return;
  const { from, to } = state.selection.main;
  const group = groupOf(parseDoc(state.doc.toString()), from, to);
  if (!group) return;
  return operation === "indent" || operation === "outdent"
    ? indent(state, group, operation === "outdent")
    : swap(state, group, operation === "down");
}

function command(operation: Operation) {
  return (view: EditorView): boolean => {
    if (view.composing) return false;
    const edit = outlineEdit(view.state, operation);
    if (!edit) return false;
    view.dispatch({ ...edit, userEvent: "move.outline" });
    return true;
  };
}

export const outlineKeys = keymap.of([
  { key: "Tab", run: command("indent"), shift: command("outdent") },
  { key: "Alt-ArrowUp", run: command("up") },
  { key: "Alt-ArrowDown", run: command("down") },
]);
