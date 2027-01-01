import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { referenceOptions } from "./docCompletion.ts";
import { outlineEdit } from "@pier/editor/docOutlineEdit";
import { docBlocks } from "@pier/editor/docBlocks";
import { quoteForMessage } from "./docPassage.ts";
import { quotedBlock } from "./passageLink.ts";

function change(text: string, marker: string, op: Parameters<typeof outlineEdit>[1]) {
  const anchor = text.indexOf(marker);
  const state = EditorState.create({ doc: text, selection: { anchor }, extensions: EditorState.lineSeparator.of("\n") });
  const edit = outlineEdit(state, op);
  if (!edit) return;
  const next = state.update(edit).state;
  expect(next.sliceDoc(next.selection.main.head, next.selection.main.head + marker.length)).toBe(marker);
  return next.sliceDoc();
}

describe("Doc outline editing", () => {
  it("indents the whole item, preserving its children and CRLF, and restores it in one operation", () => {
    const text = "1. One\r\n2. Two\r\n   - Child\r\n3. Three\r\n";
    const nested = change(text, "Two", "indent");
    expect(nested).toBe("1. One\r\n   1. Two\r\n      - Child\r\n3. Three\r\n");
    expect(change(nested!, "Two", "outdent")).toBe(text);
    expect(change(text, "One", "indent")).toBeUndefined();
  });

  it("moves sibling items and nested items at the cursor's depth", () => {
    const text = "- One\n  - Child\n  - Next\n- Two\n";
    expect(change(text, "Next", "up")).toBe("- One\n  - Next\n  - Child\n- Two\n");
    expect(change(text, "One", "down")).toBe("- Two\n- One\n  - Child\n  - Next\n");
  });

  it("leaves the written numbering in place when reordering siblings", () => {
    expect(change("1. One\n2. Two", "Two", "up")).toBe("1. Two\n2. One");
    expect(change("7) One\r\n8) Two\r\n9) Three", "One", "down")).toBe("7) Two\r\n8) One\r\n9) Three");
    expect(change("- Parent\n\n  4. One\n  5. Two", "Two", "up")).toBe("- Parent\n\n  4. Two\n  5. One");
    expect(change("1. One\n1. Two", "Two", "up")).toBe("1. Two\n1. One");
  });

  it("keeps child lists attached across the 9 to 10 boundary", () => {
    const text = "9. One\n   - Child\n10. Two\n    - Next\n";
    const moved = "9. Two\n   - Next\n10. One\n    - Child\n";
    expect(change(text, "One", "down")).toBe(moved);
    expect(change(moved, "One", "up")).toBe(text);
  });

  it("moves a backwards selection with its text and keeps each numbered slot's spacing", () => {
    const doc = "8. One\n\n9. Two\n10. Three\n11. Four";
    const state = EditorState.create({ doc, selection: { anchor: doc.indexOf("Three") + 5, head: doc.indexOf("Two") } });
    const next = state.update(outlineEdit(state, "up")!).state;
    const moved = "8. Two\n\n9. Three\n10. One\n11. Four";
    expect(next.sliceDoc()).toBe(moved);
    expect(next.selection.main.anchor).toBe(moved.indexOf("Three") + 5);
    expect(next.selection.main.head).toBe(moved.indexOf("Two"));
  });

  it("keeps the exact paragraph separator and does not move a row through a header", () => {
    expect(change("先\n\n\n最后", "最后", "up")).toBe("最后\n\n\n先");
    const base = "| Item |\n| --- |\n";
    const table = base + "| One |\n| Two |";
    expect(change(table, "One", "up")).toBeUndefined();
    expect(change(table, "Item", "down")).toBeUndefined();
    expect(change(table, "Two", "up")).toBe(base + "| Two |\n| One |");
    expect(change("paragraph", "para", "indent")).toBeUndefined();
  });

  it("offers plain references for a partial title or an exact number", () => {
    const items = [{ ref: "T-153", title: "校园" }, { ref: "T-15", title: "试用 Paper" }];
    expect(referenceOptions(items, "试用")).toEqual([{ label: "T-15", detail: "试用 Paper" }]);
    expect(referenceOptions(items, "pap")[0]?.label).toBe("T-15");
    expect(referenceOptions(items, "15")[0]?.label).toBe("T-15");
  });

  it("matches only a unique, unchanged passage within the resolved section", () => {
    const row = "| 甲 | 乙 |";
    const table = "| Item | Owner |\r\n| --- | --- |\r\n" + row;
    const text = `# Plan\r\n\r\n## One\r\n\r\n${table}\r\n\r\n## Two\r\n\r\n${table}`;
    const blocks = docBlocks(text);
    const source = quoteForMessage("D-1", text, blocks.at(-1)!);
    expect(quotedBlock(text, blocks, 2, source)).toEqual(blocks.at(-1));
    const repeated = text + "\r\n" + row;
    expect(quotedBlock(repeated, docBlocks(repeated), 2, source)).toBeUndefined();
    expect(quotedBlock(text, blocks, 2, source.replace("Item", "Title"))).toBeUndefined();
  });
});
