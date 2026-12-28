import { describe, expect, it } from "vitest";

import { boxAt, isTableRule, linePrefix, lineShape, nextMark, rowCells, ticked, typedMark } from "./liveLine.ts";

describe("What stands before the words of a line", () => {
  it("knows headings, quotes, items and to-dos, and nothing that only looks like one", () => {
    expect(linePrefix("## Why")).toMatchObject({ kind: "heading", length: 3, mark: "##" });
    expect(linePrefix("> said")).toMatchObject({ kind: "quote", length: 2 });
    expect(linePrefix("  - child")).toMatchObject({ kind: "bullet", length: 4, indent: 2 });
    expect(linePrefix("12. twelfth")).toMatchObject({ kind: "number", length: 4, mark: "12." });
    expect(linePrefix("- [x] done")).toMatchObject({ kind: "todo", length: 6, box: 2, done: true });
    expect(linePrefix("- [ ] ")).toMatchObject({ kind: "todo", length: 6, box: 2, done: false });
    for (const text of ["##", "#tag", "-", "-5 degrees", "1.5 times", "[ ] alone", "plain", ""]) expect(linePrefix(text), text).toBeUndefined();
  });

  it("keeps the shape of a line while only its words change", () => {
    expect(lineShape("## a")).toBe(lineShape("## b"));
    expect(lineShape("## a")).not.toBe(lineShape("### a"));
    expect(lineShape("- [ ] a")).toBe(lineShape("- [x] a"));
    expect(lineShape("- a")).not.toBe(lineShape("a"));
  });

  it("reads the marks a Chinese input method types", () => {
    expect(["##", "＃", "-", "3.", "3。", ">", "》", "[]", "【】", "[x]"].map(typedMark)).toEqual(["## ", "# ", "- ", "3. ", "3. ", "> ", "> ", "- [ ] ", "- [ ] ", "- [x] "]);
    expect(["a", "#a", "[y]", ""].map(typedMark)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("goes on with the next number and an open box", () => {
    expect(["9. nine", "  - child", "- [x] done", "> said"].map((text) => nextMark(linePrefix(text)!))).toEqual(["10. ", "  - ", "- [ ] ", "> "]);
  });
});

const words = (text: string) => rowCells(text).map(({ from, to }) => text.slice(from, to));

describe("The cells of a row", () => {
  it("are its words, whether or not bars stand at its ends", () => {
    expect(words("| Docs | think |")).toEqual(["Docs", "think"]);
    expect(words("Docs | think")).toEqual(["Docs", "think"]);
    expect(words("| a \\| b | c |")).toEqual(["a \\| b", "c"]);
  });
  it("keep a place to write in when they are empty", () => {
    const cells = rowCells("|   |  | x |");
    expect(cells).toHaveLength(3);
    for (const cell of cells) expect(cell.to).toBeGreaterThan(cell.from);
  });
  it("are told from the line under the head", () => {
    expect(["|---|---|", "| :-- | --: |", "---|---"].map(isTableRule)).toEqual([true, true, true]);
    expect(["| a | b |", "|  |  |"].map(isTableRule)).toEqual([false, false]);
  });
});

describe("The box of a to-do", () => {
  it("is found from where its item begins, and ticked in the text", () => {
    const text = "Now:\n\n- [ ] Buy rope\n  1. [x] Two metres\n- Paint";
    const [first, second, third] = [text.indexOf("- ["), text.indexOf("1. ["), text.indexOf("- Paint")] as const;
    expect(ticked(text, boxAt(text, first)!)).toBe(text.replace("[ ]", "[x]"));
    expect(ticked(text, boxAt(text, second)!)).toBe(text.replace("[x]", "[ ]"));
    expect(boxAt(text, third)).toBeUndefined();
    // Words that look like one further on are not the item's.
    expect(boxAt("- See [ ] here", 0)).toBeUndefined();
  });
});
