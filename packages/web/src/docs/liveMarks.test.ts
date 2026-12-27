import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import { liveSpan } from "./liveDoc.ts";
import { liveMarks, outsideMarks, seenSelection } from "./liveMarks.ts";

function open(text: string, at: number, focused = true): EditorState {
  const state = EditorState.create({ doc: Text.of(text.split("\n")), selection: { anchor: at }, extensions: [EditorState.lineSeparator.of("\n"), liveSpan, liveMarks] });
  const effect = state.facet(EditorView.focusChangeEffect)[0]!(state, focused)!;
  return state.update({ effects: effect }).state;
}

/** What is seen of the block the cursor is in. */
function seen(state: EditorState): string {
  const { from, to } = state.field(liveSpan);
  let text = "";
  let at = from;
  for (const set of state.facet(EditorView.decorations) as DecorationSet[]) {
    for (const cursor = set.iter(from); cursor.value !== null && cursor.from < to; cursor.next()) {
      if (cursor.from < from || cursor.to === cursor.from || !cursor.value.point || cursor.value.spec.class !== undefined) continue;
      text += state.sliceDoc(at, Math.max(at, cursor.from));
      at = Math.max(at, cursor.to);
    }
  }
  return text + state.sliceDoc(at, to);
}

/** The columns of the row being written, as their widths are set. */
const cells = (text: string) => {
  const found: string[] = [];
  for (const set of open(text, text.indexOf("a")).facet(EditorView.decorations) as DecorationSet[]) {
    for (const cursor = set.iter(); cursor.value !== null; cursor.next()) {
      const { widget, class: name, attributes } = cursor.value.spec as { widget?: object; class?: string; attributes?: { style: string } };
      if (name === "live-cell") found.push(attributes!.style);
      else if (widget !== undefined && "column" in widget) found.push(`empty ${String(widget.column)}`);
    }
  }
  return found;
};

describe("The block being written", () => {
  it.each([
    ["## Name", 5, "Name"],
    ["- [ ] milk", 8, "milk"],
    ["> said\n> more", 4, "said\nmore"],
    ["A **bold** and *thin* word", 0, "A bold and thin word"],
    ["See [here](https://example.com) and `code`", 0, "See here and code"],
    ["```ts\nconst a = 1\n```", 8, "```ts\nconst a = 1\n```"],
    ["A [](https://example.com) with no words", 0, "A  with no words"],
  ])("hides the marks of %j", (text, at, shown) => {
    expect(seen(open(text, at))).toBe(shown);
  });

  it("shows the marks around the words the cursor touches, and hides them once the writer is elsewhere", () => {
    const text = "A **bold** and *thin* word";
    expect(seen(open(text, 5))).toBe("A **bold** and thin word");
    expect(seen(open(text, 5, false))).toBe("A bold and thin word");
  });

  it("keeps the cursor and what is selected out of the marks before a line", () => {
    const state = open("- [ ] milk", 8);
    expect(state.update({ selection: { anchor: 0 } }).state.selection.main.head).toBe(6);
    expect(state.update({ selection: EditorSelection.single(8, 2) }).state.selection.main.head).toBe(6);
  });

  it.each(["## Name", "- one", "## Name\n\n- one\n- two", "| a | b |\n| --- | --- |", "One\n\n| a | b |\n| --- | --- |\n| c | d |"])("selects all of %j, forward and back", (text) => {
    for (const [anchor, head] of [[0, text.length], [text.length, 0]] as const) {
      const { main } = open(text, 3).update({ selection: { anchor, head } }).state.selection;
      expect([main.anchor, main.head]).toEqual([anchor, head]);
    }
  });

  it("selects a line's mark with what is selected beyond the line, and not within it", () => {
    const text = "## Name here\n\nEnd";
    expect(open(text, 5).update({ selection: { anchor: text.length - 1, head: 0 } }).state.selection.main.head).toBe(0);
    expect(open(text, 5).update({ selection: { anchor: 7, head: 0 } }).state.selection.main.head).toBe(3);
  });

  it.each([
    ["Two ¦words **¦bold**", "Two ¦words ¦**bold**"],
    ["Two ¦words **bold¦** here", "Two ¦words **bold**¦ here"],
    ["Two **¦bold** here¦", "Two ¦**bold** here¦"],
    ["Two **¦bold¦** here", "Two **¦bold¦** here"],
    ["Two ¦**bold¦** here", "Two ¦**bold**¦ here"],
    ["Two ¦**bo¦ld** here", "Two **¦bo¦ld** here"],
    ["¦See [the chart¦](https://a.b/c) now", "¦See [the chart](https://a.b/c)¦ now"],
    ["Now ¦***both¦*** here", "Now ¦***both***¦ here"],
  ])("takes %j for the words seen in it, with no half of a pair of marks", (marked, taken) => {
    const [before = "", inside = "", after = ""] = marked.split("¦");
    const text = before + inside + after;
    for (const [anchor, head] of [[before.length, before.length + inside.length], [before.length + inside.length, before.length]] as const) {
      const range = seenSelection(open(text, 0).update({ selection: { anchor, head } }).state);
      expect(`${text.slice(0, range.from)}¦${text.slice(range.from, range.to)}¦${text.slice(range.to)}`).toBe(taken);
      expect(range.anchor < range.head).toBe(anchor < head);
    }
  });

  it("leaves what is selected from within an address as it is, with the address in sight", () => {
    const text = "See [here](https://a.b/c) and **bold**";
    const selected = (anchor: number, head: number) => open(text, 14).update({ selection: { anchor, head } }).state;
    for (const head of [16, 26, 4, 0]) {
      const state = selected(14, head);
      expect(seenSelection(state)).toEqual(state.selection.main);
      expect(seen(state)).toBe("See [here](https://a.b/c) and bold");
    }
    expect(seen(selected(4, 14))).toBe("See here and bold");
  });

  it("puts the cursor it begins with after a mark that is not shown", () => {
    expect(outsideMarks(EditorState.create({ doc: "## Name", extensions: [liveSpan, liveMarks] })).selection.main.head).toBe(3);
  });

  it("keeps a place as wide as its column for a cell with nothing in it", () => {
    expect(cells("||a|\n| --- | --- |")).toEqual(["empty 0", "width:var(--cell-1)"]);
    expect(cells("|a||\n| --- | --- |")).toEqual(["width:var(--cell-0)", "empty 1"]);
  });

  it("shows a line without bars right under a table, which is a row of one cell", () => {
    const text = "| a | b |\n| --- | --- |\nright under it";
    expect(seen(open(text, text.length))).toBe("right under it");
  });

  it("leaves what an input method is composing as it is", () => {
    const state = open("A word", 6);
    const composed = state.update({ changes: { from: 6, insert: " **b**" }, selection: { anchor: 12 }, userEvent: "input.type.compose" }).state;
    expect(seen(composed)).toBe("A word **b**");
  });

  it("draws only that block: the rest of a long Doc is the page's", () => {
    const text = `${"**far**\n\n".repeat(200)}near **by** here`;
    const state = open(text, text.length);
    const count = (state.facet(EditorView.decorations) as DecorationSet[]).reduce((sum, set) => sum + set.size, 0);
    expect(count).toBeLessThan(20);
  });
});
