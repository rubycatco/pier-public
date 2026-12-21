import { describe, expect, it } from "vitest";

import { decisionExcerpts, matchesExcerpt, otherCitations } from "./decisionExcerpts.ts";
import { citedItems } from "./decisionContext.ts";

const extract = (note: string) => decisionExcerpts(note, "T-1", "ada");

describe("passages in a decision request", () => {
  it("keeps the question and all surrounding conditions, with two separate passages from one source", () => {
    const { excerpts, note } = extract([
      "Release?", "Only on Monday.", "> T-2:9\n> First line\n> and **second**.",
      "> T-2:9\n> Last line.", "Keep the backup.", "D-3 §4\n> The [plan](https://example.org) is ready.",
    ].join("\r\n\r\n"));
    expect(note.trim().split(/\s*\r\n\s*/)).toEqual(["Release?", "Only on Monday.", "Keep the backup."]);
    expect(excerpts.map(({ text, source }) => [source.label, text])).toEqual([
      ["T-2:9", "First line and second."], ["T-2:9", "Last line."], ["D-3 §4", "The plan is ready."],
    ]);
    expect(new Set(excerpts.map(({ key }) => key)).size).toBe(3);
  });

  it("accepts a named section or precise conversation address", () => {
    const quotes = extract("> D-4 §1「Options」\n> Text\n\n> #general:7:4\n> More\n\n> D-4:3\n> Last");
    expect(quotes.excerpts[0]?.source).toMatchObject({ kind: "doc", heading: "Options", section: "§1" });
    expect(quotes.excerpts.map(({ source }) => source.label)).toEqual(["D-4 §1", "#general:7:4", "D-4:3"]);
  });

  it("never swallows a condition, an ambiguous address, an ordinary quote or an example", () => {
    for (const note of [
      "> T-3\n> Whole Task", "> D-2\n> Whole Doc", "> D-2 §2.1\n> Bad section", "> T-1:2 see this\n> Words",
      "> T-1:2\n> Words\nOnly after CI.", "> T-1:2\n> ![check](https://example.org)", "> T-1:2\n> …",
      "~~~md\n> T-1:2\n> Text\n~~~", "    > T-1:2\n    > Text", "- > T-1:2\n  > Text", "> Ordinary\n> quote",
      "A question about T-1:2\n> quoted", "D-2 §3\n\n> Random passage", "> T-1:2\n> ~~No~~", "> T-1:2",
    ]) expect(extract(note), note).toEqual({ note, excerpts: [] });
  });

  it("budgets the excerpt and the remaining references together without discarding overflow text", () => {
    const quotes = Array.from({ length: 13 }, (_, i) => "> T-5:1\n> Passage " + i);
    const { excerpts, note } = extract(quotes.join("\n\n"));
    expect(excerpts).toHaveLength(12);
    expect(note).toBe(quotes[12]);
    const ordinary = citedItems("T-5:1 D-2 T-3", "T-1", "ada");
    expect(otherCitations(ordinary, excerpts)).toEqual([]);
    expect(otherCitations(ordinary, excerpts.slice(0, 11)).map((item) => item.key)).toEqual(["D-2"]);
  });

  it("checks both ends of every segment and keeps looking past partial words", () => {
    const source = "We **disallow** deployment. Wait 148 hours.";
    expect(matchesExcerpt("allow deployment.", source)).toBe(false);
    expect(matchesExcerpt("We disallow deploy", source)).toBe(false);
    expect(matchesExcerpt("We…allow deployment.", source)).toBe(false);
    expect(matchesExcerpt("disallow…48 hours", source)).toBe(false);
    expect(matchesExcerpt("We dis…deployment.", source)).toBe(false);
    expect(matchesExcerpt("allow deployment.…Wait", "We disallow deployment. Later allow deployment. Wait.")).toBe(true);
    expect(matchesExcerpt("开始前…小时", "休渔开始前48小时观察。")).toBe(true);
  });

  it("matches visible Markdown text with normalized whitespace and ordered non-overlapping omissions", () => {
    const source = "## 范围\n最晚须在休渔开始前　 **48 小时** 上线。\n\nRead [the plan](https://example.org) with `tools`.";
    expect(matchesExcerpt("最晚须在休渔开始前 48 小时", source)).toBe(true);
    expect(matchesExcerpt("48 小时…Read the plan with tools", source)).toBe(true);
    expect(matchesExcerpt("example.org", source)).toBe(false);
    expect(matchesExcerpt("Read…48 小时", source)).toBe(false);
    expect(matchesExcerpt("Read…Read", source)).toBe(false);
    expect(matchesExcerpt("read the plan", source)).toBe(false);
    expect(matchesExcerpt("48小时", source)).toBe(false);
    expect(matchesExcerpt("…", source)).toBe(false);
  });
});
