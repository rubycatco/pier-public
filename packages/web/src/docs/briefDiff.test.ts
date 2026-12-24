import { describe, expect, it } from "vitest";

import { briefDiff, FIRST_CHARACTERS, FIRST_HUNKS, hunksOf } from "./briefDiff.ts";
import { diffVersions, type VersionBlock, type VersionDiffRow } from "./versionDiff.ts";

const blocks = (texts: readonly string[]): VersionBlock[] => {
  let start = 0;
  return texts.map((text) => {
    const block = { text, start, end: start + text.length, ...(text.startsWith("## ") ? { heading: true } : {}) };
    start = block.end + 2;
    return block;
  });
};
const diff = (before: readonly string[], after: readonly string[]) => diffVersions(blocks(before), blocks(after), () => 0);
const changed = (rows: readonly VersionDiffRow[]) => rows.filter((row) => row.kind !== "same");
const said = (row: VersionDiffRow | undefined): string =>
  row === undefined ? "" : row.kind === "changed" ? row.parts.map((part) => (part.added ? `[+${part.value}]` : part.removed ? `[-${part.value}]` : part.value)).join("") : row.kind === "removed" ? row.before.text : row.after.text;

/** 200 lines with the mark on one of them. */
const codeWith = (mark: string) => Array.from({ length: 200 }, (_, index) => (index === 120 ? `line ${index} ${mark}` : `line ${index}`)).join("\n");
const apart = (from: string, to: string) => `${from} ${"same ".repeat(300)}${to}`;

const manySteps = (day: string) => Array.from({ length: 80 }, (_, index) => `Step ${index} is on ${day}. ${"Nothing else of it changes. ".repeat(9)}`).join("");

const quiet = Array.from({ length: 4 }, (_, index) => `Nothing changed in paragraph ${index}.`);
const spread = (changes: number, text: (index: number) => string) => Array.from({ length: changes }, (_, index) => [text(index), ...quiet]).flat();

describe("briefDiff", () => {
  it("gives a small change as it is, without the unchanged blocks between changes", () => {
    const whole = diff(spread(2, (index) => `Step ${index} is on Monday.`), spread(2, (index) => `Step ${index} is on Friday.`));
    const brief = briefDiff(whole);
    expect(brief).toEqual({ hunks: hunksOf(whole), more: 0, cut: false });
    expect(brief.hunks).toHaveLength(2);
  });

  it("leaves out an unchanged heading, which names the change already, and keeps one that changed", () => {
    const brief = briefDiff(diff(["## Timing", "Monday.", ...quiet, "## Who", "Ada."], ["## Timing", "Friday.", ...quiet, "## People", "Ada."]));
    expect(brief.hunks.map(({ rows }) => said(rows[0]))).toEqual(["[-Monday][+Friday].", quiet.at(-1)]);
    expect(brief.hunks[1]!.rows.map(said)).toEqual(expect.arrayContaining(["## Who", "## People"]));
  });

  it("stops after the first places, and counts the changed blocks left out", () => {
    const whole = diff(spread(7, (index) => `Step ${index} is on Monday.`), spread(7, (index) => `Step ${index} is on Friday.`));
    const brief = briefDiff(whole);
    expect(brief.hunks).toHaveLength(FIRST_HUNKS);
    expect(brief.more).toBe(whole.changes - FIRST_HUNKS);
  });

  it("stops inside one long place: a rewrite from top to bottom is not shown whole", () => {
    const whole = diff(["Old."], Array.from({ length: 60 }, (_, index) => `${index} ${"word ".repeat(30)}`));
    const brief = briefDiff(whole);
    expect(brief.hunks).toHaveLength(1);
    const rows = changed(brief.hunks[0]!.rows);
    expect(rows.reduce((sum, row) => sum + said(row).length, 0)).toBeLessThan(FIRST_CHARACTERS + 200);
    expect(brief.more).toBe(whole.changes - rows.length);
    expect(brief.more).toBeGreaterThan(40);
  });

  it("always shows the first change, cut at a word when it is long", () => {
    const brief = briefDiff(diff(["Before."], ["Before.", "word ".repeat(1_000).trim()]));
    const text = said(changed(brief.hunks[0]!.rows)[0]);
    expect(text).toMatch(/^(word )+word …$/);
    expect(text.length).toBeLessThan(710);
    expect(brief).toMatchObject({ more: 0, cut: true });
  });

  it("keeps only the lines around a change in a long block", () => {
    const brief = briefDiff(diff([codeWith("old")], [codeWith("new")]));
    expect(said(brief.hunks[0]!.rows[0])).toBe("… line 119\nline 120 [-old][+new]\nline 121 …");
    expect(brief.cut).toBe(true);
  });

  it("leaves out the middle between two changes far apart in one block", () => {
    const text = said(briefDiff(diff([apart("one", "two")], [apart("1", "2")])).hunks[0]!.rows[0]);
    expect(text).toMatch(/^\[-one\]\[\+1\] (same )+… (same )+\[-two\]\[\+2\]$/);
    expect(text.length).toBeLessThan(400);
  });

  it("stops inside a block with many small changes, after what took the place of what was taken out", () => {
    const whole = diff([manySteps("Monday")], [manySteps("Friday")]);
    const brief = briefDiff(whole);
    const shown = said(brief.hunks[0]?.rows[0]);
    expect(said(hunksOf(whole)[0]?.rows[0]).length).toBeGreaterThan(20_000);
    expect(shown.length).toBeLessThan(FIRST_CHARACTERS * 1.5);
    expect(shown).toMatch(/\[\+Friday\] …$/);
    expect(brief).toMatchObject({ more: 0, cut: true });
  });

  it("shows no more than a few lines of a passage added whole", () => {
    const text = said(changed(briefDiff(diff(["Before."], ["Before.", codeWith("new")])).hunks[0]!.rows)[0]);
    expect(text.split("\n")).toHaveLength(12);
    expect(text).toMatch(/line 11 …$/);
  });

  it("cuts text without spaces, and never through a character", () => {
    const brief = briefDiff(diff(["前"], ["前", "好".repeat(695) + "🚢".repeat(400)]));
    const text = said(changed(brief.hunks[0]!.rows)[0]);
    expect(text.isWellFormed()).toBe(true);
    expect(text.endsWith(" …")).toBe(true);
  });
});
