import { describe, expect, it } from "vitest";

import { searchExcerpt, searchHighlights, searchWords } from "./search.ts";

describe("a search's words", () => {
  it("are split on any run of spaces", () => {
    expect(searchWords("  fly   部署\tnow ")).toEqual(["fly", "部署", "now"]);
    expect(searchWords("   ")).toEqual([]);
  });
});

describe("a found message's excerpt", () => {
  it("is the whole message on one line when it is short", () => {
    expect(searchExcerpt("Deploy to fly\n\nthen  tell me.", ["fly"])).toBe("Deploy to fly then tell me.");
  });

  it("starts a little before the first word it holds, at a word's beginning, and marks the cuts", () => {
    const content = `${"lorem ipsum ".repeat(30)}the fly deploy failed ${"dolor sit ".repeat(30)}`;
    const excerpt = searchExcerpt(content, ["DEPLOY", "fly"], 80);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).toContain("the fly deploy failed");
    expect(excerpt.slice(1, 7)).toMatch(/^(lorem|ipsum) /);
    expect(excerpt.length).toBeLessThanOrEqual(82);
  });

  it("starts at the beginning when no word is found as written, and never runs short at the end", () => {
    const content = "a".repeat(300);
    expect(searchExcerpt(content, ["zzz"], 50)).toBe(`${"a".repeat(50)}…`);
    const late = `${"b ".repeat(100)}end`;
    expect(searchExcerpt(late, ["end"], 50).endsWith("end")).toBe(true);
  });
});

describe("the words marked in a found line", () => {
  it("marks each word wherever it appears, in any case, the longer word first", () => {
    expect(searchHighlights("Fly deploys to fly.io", ["fly", "deploy"])).toEqual([
      { text: "Fly", hit: true },
      { text: " ", hit: false },
      { text: "deploy", hit: true },
      { text: "s to ", hit: false },
      { text: "fly", hit: true },
      { text: ".io", hit: false },
    ]);
    expect(searchHighlights("部署完成", ["部署", "部"])).toEqual([
      { text: "部署", hit: true },
      { text: "完成", hit: false },
    ]);
  });

  it("treats a word's punctuation as written", () => {
    expect(searchHighlights("costs $5 (or more)", ["(or", "$5"])).toEqual([
      { text: "costs ", hit: false },
      { text: "$5", hit: true },
      { text: " ", hit: false },
      { text: "(or", hit: true },
      { text: " more)", hit: false },
    ]);
    expect(searchHighlights("plain", [])).toEqual([{ text: "plain", hit: false }]);
  });
});
