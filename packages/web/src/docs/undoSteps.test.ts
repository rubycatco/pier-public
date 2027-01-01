import { isolateHistory, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction, type StateCommand } from "@codemirror/state";
import { minimalSetup } from "codemirror";
import { expect, it } from "vitest";

import { cutDoc, layIn } from "./theirChanges.ts";
import { undoSteps } from "@pier/editor/undoSteps";

const open = (doc: string) => EditorState.create({ doc, extensions: [EditorState.lineSeparator.of("\n"), minimalSetup] });
const edit = (state: EditorState, from: number, to: number, insert: string, userEvent = "input.type") =>
  state.update({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent, annotations: isolateHistory.of("full") }).state;

/** Runs undo or redo once; undefined when there is nothing left. */
function run(command: StateCommand, state: EditorState): EditorState | undefined {
  let next: EditorState | undefined;
  command({ state, dispatch: (tr) => { next = tr.state; } });
  return next;
}
function all(command: StateCommand, from: EditorState): EditorState[] {
  const states: EditorState[] = [];
  for (let state = run(command, from); state !== undefined; state = run(command, state)) states.push(state);
  return states;
}

/** The editor once others' changes are in; undefined when they wait. */
function lay(state: EditorState, base: string, theirs: string): EditorState | undefined {
  const { from, to } = state.selection.main;
  const laid = layIn(base, theirs, state.doc.toString(), { from, to }, undoSteps(state));
  if (laid === undefined) return undefined;
  const next = state.update({
    changes: [...laid.changes],
    selection: { anchor: from + laid.shift, head: to + laid.shift },
    annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
  }).state;
  expect(next.doc.toString()).toBe(laid.text);
  return next;
}
const blocksOf = (text: string) => cutDoc(text).blocks.map((block) => block.text).toSorted();
const textOf = (state: EditorState | undefined) => state?.doc.toString();
const away = (state: EditorState) => state.update({ selection: { anchor: 1 } }).state;
const without = (one: string[], other: string[]) => other.reduce((left, text) => (left.includes(text) ? left.toSpliced(left.indexOf(text), 1) : left), one);

const BASE = "上\n\n问\n\n下";
const THEIRS = "上\n\n问\n\n> 答\n\n下";

it("puts a deleted question back above its answer, or lets the answer wait (T-1726:16)", () => {
  const word = lay(edit(open(BASE), 3, 4, "", "delete.selection"), BASE, THEIRS);
  expect(textOf(word)).toBe("上\n\n\n\n> 答\n\n下");
  expect(textOf(run(undo, word!))).toBe(THEIRS);
  expect(textOf(run(redo, run(undo, word!)!))).toBe(textOf(word));
  // With the line break above it gone too, the answer still has a place of its own. With the one below, it has not.
  expect(textOf(run(undo, lay(edit(open(BASE), 1, 4, "", "delete.selection"), BASE, THEIRS)!))).toBe(THEIRS);
  expect(lay(edit(open(BASE), 3, 6, "", "delete.selection"), BASE, THEIRS)).toBeUndefined();
});

it("takes an answer in under a paragraph whose end was corrected, and undo still finds the words", () => {
  let state = edit(open(BASE), 4, 4, "一下吗");
  state = edit(state, 5, 7, "", "delete.backward");
  state = edit(state, 5, 5, "个");
  const laid = lay(state, BASE, THEIRS)!;
  expect(textOf(laid)).toBe("上\n\n问一个\n\n> 答\n\n下");
  expect(all(undo, laid).map(textOf)).toEqual(["上\n\n问一\n\n> 答\n\n下", "上\n\n问一下吗\n\n> 答\n\n下", THEIRS]);
});

it("waits when undo or redo would write into a paragraph they changed or removed (T-1726:23)", () => {
  const base = "Up\n\nAsk\n\nDown";
  const typed = edit(open(base), 7, 7, "?");
  const undone = away(run(undo, typed)!);
  const erased = away(edit(typed, 7, 8, "", "delete.backward"));
  for (const state of [undone, erased]) {
    expect(textOf(state)).toBe(base);
    for (const theirs of ["Up\n\nDown", "Up\n\nAsk them\n\nDown", "Up\n\nTo ask\n\nDown", "Up\n\nWhy\n\nDown"]) expect(lay(state, base, theirs)).toBeUndefined();
    // What they do beside it comes in, and the words go back where they were.
    for (const theirs of ["Up\n\nAsk\n\nNew\n\nDown", "Up\n\nNew\n\nAsk\n\nDown", "Up\n\nAsk"]) {
      const laid = lay(state, base, theirs)!;
      expect(textOf(run(state === undone ? redo : undo, laid))).toBe(theirs.replace("Ask", "Ask?"));
    }
  }
});

it("waits when redo would run the writer's words and theirs together into one paragraph", () => {
  const cases: [base: string, theirs: string, from: number, to: number, insert: string][] = [
    // Without its dash, the line goes on from the quote above it.
    ["Up\n- Ask", "Up\n\n> New\n- Ask", 3, 5, ""],
    // With words before the hash it is no heading, and the line below goes on from it.
    ["Up\n\n# Ask", "Up\n\n# Ask\nNew", 4, 4, "So "],
    // The same once it is joined to the line above, and what they took out is then part of that paragraph.
    ["Up\n# Ask\nDown", "Up\n# Ask", 2, 3, ""],
  ];
  for (const [base, theirs, from, to, insert] of cases) {
    const undone = away(run(undo, edit(open(base), from, to, insert))!);
    expect(textOf(undone)).toBe(base);
    expect(lay(undone, base, theirs)).toBeUndefined();
    expect(textOf(lay(away(open(base)), base, theirs))).toBe(theirs);
  }
});

it("leaves nothing of the writer's and all of the others' after every undo, however the text was written", () => {
  const parts = ["a", "b", "a, b", "- c", "- d", "> e", "# f", "| x | y |\n|---|---|\n| 1 | 2 |", "1. i"];
  let seed = 11;
  const pick = (n: number): number => {
    seed = (seed * 48_271) % 2_147_483_647;
    return Math.floor((seed / 2_147_483_647) * n);
  };
  const part = () => parts[pick(parts.length)]!;
  let [laidIn, waited] = [0, 0];
  for (let round = 0; round < 250; round += 1) {
    const base = Array.from({ length: 2 + pick(5) }, part).join("\n\n") + (pick(2) ? "\n" : "");
    const blocks = base.split("\n\n");
    const at = pick(blocks.length + 1);
    const change = [["> new"], ["> new"], [], [`${blocks[at] ?? "x"} more`]][pick(4)]!;
    const theirs = [...blocks.slice(0, at), ...change, ...blocks.slice(at + (pick(3) ? 0 : 1))].join("\n\n");
    const [removed, added] = [without(blocksOf(base), blocksOf(theirs)), without(blocksOf(theirs), blocksOf(base))];
    let state = open(base);
    for (let step = 1 + pick(5); step > 0; step -= 1) {
      const { length } = state.doc;
      const from = pick(length + 1);
      const whole = cutDoc(state.doc.toString()).blocks[pick(4)];
      const kind = pick(6);
      if (kind === 0) state = edit(state, from, from, "\n\n", "input.split");
      else if (kind === 1) state = edit(state, from, Math.min(length, from + 1 + pick(3)), "", "delete.selection");
      else if (kind === 2 && whole !== undefined) state = edit(state, whole.end - whole.after.length - whole.text.length, pick(2) ? whole.end : whole.end - whole.after.length, "", "delete.selection");
      else if (kind === 3) state = run(undo, state) ?? state;
      else state = edit(state, from, from, pick(3) ? "w" : "w w ");
    }
    const laid = lay(state, base, theirs);
    if (laid === undefined) {
      waited += 1;
      continue;
    }
    laidIn += 1;
    const back = all(undo, laid);
    expect(back.at(-1)?.doc.toString() ?? theirs).toBe(back.length === 0 && textOf(state) !== base ? textOf(laid) : theirs);
    let again = back.at(-1) ?? laid;
    for (const _ of back) again = run(redo, again)!;
    expect(textOf(again)).toBe(textOf(laid));
    for (const command of [undo, redo]) {
      const [before, after] = [all(command, state), all(command, laid)];
      expect(after.length).toBe(before.length);
      before.forEach((each, index) => {
        // The writer's blocks at that step, with theirs put in and taken out whole.
        const expected = blocksOf(textOf(each)!);
        for (const text of removed) expect(expected.splice(expected.indexOf(text), expected.includes(text) ? 1 : 0)).toEqual([text]);
        expect(blocksOf(textOf(after[index])!), JSON.stringify([base, theirs, textOf(state), textOf(each)])).toEqual([...expected, ...added].toSorted());
      });
    }
  }
  expect(laidIn).toBeGreaterThan(waited);
}, 30_000);
