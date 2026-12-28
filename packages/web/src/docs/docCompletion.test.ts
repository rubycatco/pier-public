import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { taskViewBlocks } from "@pier/shared/protocol";

import { blockChoices, insertTaskView, taskViewChoices } from "./docCompletion.ts";

const labels = (typed: string, home?: string) => taskViewChoices(typed, home).map(({ label }) => label);

/** What the Doc is after the second view is chosen for `/op` between the two texts, and where the caret is. */
function insert(before: string, after: string) {
  const state = EditorState.create({ doc: Text.of(`${before}/op${after}`.split("\n")), extensions: [EditorState.lineSeparator.of("\n")] });
  const next = state.update(insertTaskView(state, before.length + 3, "home=#dev")).state;
  const at = next.selection.main.head;
  return { text: next.sliceDoc(), rest: next.sliceDoc(at), line: next.doc.lineAt(at).text.trim() };
}

const offered = (typed: string, pick?: () => void) => blockChoices(EditorState.create({ doc: `/${typed}` }), typed.length + 1, undefined, pick)?.options.map(({ label }) => label) ?? [];

describe("the file `/` offers (T-2148)", () => {
  it("comes after the blocks and goes by its words, where there is a way to add one", () => {
    expect(offered("", () => undefined)).toContain("File or picture");
    expect(offered("up", () => undefined)).toEqual(["File or picture"]);
    expect(offered("image", () => undefined)).toEqual(["File or picture"]);
    expect(offered("up")).toEqual([]);
  });
});

describe("the Task views `/` offers (T-1725)", () => {
  it("are two, the second only in a Doc of a channel", () => {
    expect(labels("", "#dev")).toEqual(["Waiting on you", "Open in #dev"]);
    expect(labels("", "@ann")).toEqual(["Waiting on you"]);
    expect(labels("")).toEqual(["Waiting on you"]);
  });

  it("go by the beginning of a word, so a path closes the list", () => {
    expect(labels("op", "#dev")).toEqual(["Open in #dev"]);
    expect(labels("on y", "#dev")).toEqual(["Waiting on you"]);
    expect(labels("api", "#dev")).toEqual([]);
    expect(labels(" ", "#dev")).toEqual([]);
  });

  it.each(["\n", "\r\n"])("are written as a block with an empty line on both sides, the caret after it (%j)", (end) => {
    const block = ["```pier-view", "filter: home=#dev", "layout: list", "show: assignee", "```"].join(end);
    if (end === "\n") expect(insert("", "")).toEqual({ text: `${block}${end}${end}`, rest: "", line: "" });
    expect(insert(`A${end}${end}`, `${end}${end}B`)).toEqual({ text: `A${end}${end}${block}${end}${end}${end}${end}B`, rest: `${end}${end}B`, line: "" });
    expect(insert(`A${end}`, `${end}B`)).toEqual({ text: `A${end}${end}${block}${end}${end}${end}${end}B`, rest: `${end}${end}B`, line: "" });
    expect(taskViewBlocks(insert(`A${end}`, `${end}B`).text)).toHaveLength(1);
  });
});
