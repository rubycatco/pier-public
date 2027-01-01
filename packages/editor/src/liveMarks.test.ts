import { EditorSelection, EditorState, StateEffect, Text, Transaction } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import { beingComposed, liveSpan, putsInLetters, redrawMarks } from "./liveDoc.ts";
import { fillsCell, liveMarks, outsideMarks, seenSelection } from "./liveMarks.ts";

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
  const found: { at: number; what: string }[] = [];
  const state = open(text, text.indexOf("a"));
  for (const set of [...state.facet(EditorView.decorations), ...state.facet(EditorView.outerDecorations)] as DecorationSet[]) {
    for (const cursor = set.iter(); cursor.value !== null; cursor.next()) {
      const { widget, class: name, attributes } = cursor.value.spec as { widget?: object; class?: string; attributes?: { style: string } };
      if (name === "live-cell") found.push({ at: cursor.from, what: attributes!.style });
      else if (widget !== undefined && "column" in widget) found.push({ at: cursor.from, what: `empty ${String(widget.column)}` });
    }
  }
  return found.toSorted((a, b) => a.at - b.at).map(({ what }) => what);
};

/** What stands in each cell that is drawn. */
function boxes(state: EditorState): string[] {
  const found: string[] = [];
  for (const set of state.facet(EditorView.outerDecorations) as DecorationSet[]) {
    for (const cursor = set.iter(); cursor.value !== null; cursor.next()) found.push(state.sliceDoc(cursor.from, cursor.to));
  }
  return found;
}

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

  it.each([
    ["| ab¦ | cd |", -1], ["| a¦b | cd |", 0], ["| ¦ab | cd |", 0], ["| ab | cd¦ |", -1], ["| **ab**¦ | cd |", -1], ["ab | cd¦", -1], ["| ¦ | cd |", 0], ["|  ¦| cd |", -1], ["|¦| cd |", 0],
  ])("holds the cursor of %j to the words before it only at the end of a cell", (marked, side) => {
    const at = marked.indexOf("¦");
    const text = `${marked.replace("¦", "")}\n| --- | --- |`;
    const state = open(text, text.length - 1);
    const at0 = state.update({ selection: { anchor: at } }).state;
    expect([at0.selection.main.head, at0.selection.main.assoc]).toEqual([at, side]);
    // Also while an input method composes, and when another one's words are laid in.
    if (side === 0) return;
    const composed = at0.update({ changes: { from: at, insert: "h" }, selection: { anchor: at + 1 }, userEvent: "input.type.compose" }).state;
    expect([composed.selection.main.head, composed.selection.main.assoc]).toEqual([at + 1, -1]);
    const laid = at0.update({ changes: { from: 0, insert: "New\n\n" }, selection: { anchor: at + 5 }, annotations: Transaction.remote.of(true) }).state;
    expect([laid.selection.main.head, laid.selection.main.assoc]).toEqual([at + 5, -1]);
  });

  it.each([
    ["| ab | ¦cd¦ |", true], ["|¦ab¦| cd |", true], ["¦ab¦ | cd", true], ["| ab | ¦c¦d |", false], ["| a¦b | c¦d |", false], ["| ab |¦¦| cd |", false],
  ])("knows whether all of a cell is selected in %j", (marked, whole) => {
    const [from, to] = [marked.indexOf("¦"), marked.lastIndexOf("¦") - 1];
    const state = open(`${marked.replaceAll("¦", "")}\n| --- | --- |`, from).update({ selection: { anchor: from, head: to } }).state;
    expect(fillsCell(state, { from, to })).toBe(whole);
  });

  it("draws a cell as one box around what is bold in it, however far that goes", () => {
    expect(boxes(open("| **ab** | `cd` |\n| --- | --- |", 8))).toEqual(["**ab**", "`cd`"]);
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

  it("draws nothing anew until an input method is done, also when the browser says where the cursor is", () => {
    const at = 7;
    let state = open("| ab |  | cd |\n| --- | --- | --- |", at);
    for (const letter of ["h", "a"]) {
      const { head } = state.selection.main;
      state = state.update({ changes: { from: head, insert: letter }, selection: { anchor: head + 1 }, userEvent: "input.type.compose" }).state;
      const [before, { preview }] = [state.facet(EditorView.decorations), state.field(liveSpan)];
      // Safari has all of the letters selected for a moment.
      for (const anchor of [at, head + 1]) state = state.update({ selection: { anchor, head: head + 1 }, userEvent: "select" }).state;
      expect(state.facet(EditorView.decorations)).toEqual(before);
      expect(state.field(liveSpan).preview).toBe(preview);
    }
    // The space after the letters is a part of the cell as long as they are composed.
    expect(boxes(state)).toEqual(["ab", "ha ", "cd"]);
    expect(boxes(state.update({ effects: redrawMarks.of(null) }).state)).toEqual(["ab", "ha", "cd"]);
    expect(boxes(state.update({ changes: { from: at + 2, insert: "b" }, userEvent: "input.type" }).state)).toEqual(["ab", "hab", "cd"]);
  });

  it("draws each letter at once where the browser writes none of them itself", () => {
    const at = 6;
    let state = open("| ab || cd |\n| --- | --- | --- |", at);
    state = state.update({ effects: StateEffect.appendConfig.of(putsInLetters.of(true)) }).state;
    for (const letters of ["h", "ha"]) {
      state = state.update({ changes: { from: at, to: state.selection.main.head, insert: letters }, selection: { anchor: at + letters.length }, userEvent: "input.type.compose" }).state;
      expect(boxes(state)).toEqual(["ab", letters, "cd"]);
      expect([state.selection.main.assoc, state.field(beingComposed)]).toEqual([-1, undefined]);
    }
  });

  it("draws the block the cursor goes to before an input method is done", () => {
    const text = "One **two**\n\n- [ ] milk";
    const composed = open(text, 3).update({ changes: { from: 3, insert: "h" }, selection: { anchor: 4 }, userEvent: "input.type.compose" }).state;
    const state = composed.update({ selection: { anchor: text.length }, userEvent: "select" }).state;
    expect(seen(state)).toBe("milk");
    // A word composed there is all that is held.
    const next = state.update({ changes: { from: text.length + 1, insert: "y" }, selection: { anchor: text.length + 2 }, userEvent: "input.type.compose" }).state;
    expect(next.field(beingComposed)).toEqual({ from: text.length + 1, to: text.length + 2 });
  });

  it("draws only that block: the rest of a long Doc is the page's", () => {
    const text = `${"**far**\n\n".repeat(200)}near **by** here`;
    const state = open(text, text.length);
    const count = (state.facet(EditorView.decorations) as DecorationSet[]).reduce((sum, set) => sum + set.size, 0);
    expect(count).toBeLessThan(20);
  });
});
