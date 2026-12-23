import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { currentOffset, liveSpan } from "./liveDoc.ts";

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
