import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { docBlocks } from "./docBlocks.ts";
import { currentOffset, liveSpan, placeInLine } from "./liveDoc.ts";

describe("The editable Doc passage", () => {
  for (const separator of ["\n\n", "\r\n\r\n"]) {
    it(`renders the previous paragraph as soon as Enter splits it with ${JSON.stringify(separator)}`, () => {
      const doc = ["Before", "第一段。", "After"].join(separator);
      for (const remaining of ["一段。", ""]) {
        const anchor = doc.indexOf("。") + 1 - remaining.length;
        const initial = EditorState.create({
          doc: Text.of(doc.split("\n")),
          selection: { anchor },
          extensions: [EditorState.lineSeparator.of("\n"), liveSpan],
        });
        const split = initial.update(initial.replaceSelection(separator), { userEvent: "input.split" }).state;
        const { from, to, preview } = split.field(liveSpan);
        expect(split.sliceDoc(from, to)).toBe(remaining);
        expect(preview.text).toBe(split.sliceDoc());
        const typed = split.update(split.replaceSelection("字")).state;
        expect(typed.field(liveSpan).preview).toBe(preview);
        expect(currentOffset(typed, preview.text.indexOf("After"))).toBe(typed.sliceDoc().indexOf("After"));
        const joined = split.update({ changes: { from: anchor, to: from }, selection: { anchor }, userEvent: "input.join" }).state;
        expect(joined.sliceDoc()).toBe(doc);
        const active = joined.field(liveSpan);
        expect(joined.sliceDoc(active.from, active.to)).toBe("第一段。");
      }
    });
  }
});

const into = (text: string, at: number, block: number): string => {
  const state = EditorState.create({ doc: text, selection: { anchor: at }, extensions: liveSpan });
  const neighbour = docBlocks(text)[block]!;
  const target = placeInLine(state, neighbour, neighbour.from);
  return `${text.slice(0, target)}¦${text.slice(target)}`;
};

describe("Up and down out of a block", () => {
  it("stays in the column of a table, and never lands inside a letter", () => {
    const table = "| a | long |\n| --- | --- |\n| 🐦 | d |";
    expect(into(table, 3, 1)).toBe(table.replace("🐦", "¦🐦"));
    expect(into(table, table.indexOf("long") + 4, 1)).toBe(table.replace("d |", "d¦ |"));
  });
  it("keeps as far into the line elsewhere", () => {
    expect(into("abcd\n\nefgh", 2, 1)).toBe("abcd\n\nef¦gh");
    expect(into("abcd\n\n🐦h", 1, 1)).toBe("abcd\n\n¦🐦h");
  });
});
