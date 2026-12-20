import { describe, expect, it } from "vitest";

import {
  MAX_PAIRING_CELLS,
  WORD_DIFF_MS,
  diffVersions,
  pairAlike,
  versionBlocks,
  type VersionBlock,
  type VersionDiffHunk,
  type VersionDiffRow,
} from "./versionDiff.ts";

/** Blocks as the server cuts a Doc of plain paragraphs and headings: each runs from its start to where the next begins. */
function blocksOf(content: string) {
  const starts = [0];
  for (const match of content.matchAll(/\n\n+/g)) starts.push(match.index + match[0].length);
  return versionBlocks(
    content,
    starts.map((start, index) => ({ start, end: starts[index + 1] ?? content.length })),
    starts.filter((start) => content[start] === "#"),
  );
}

function diff(before: readonly string[], after: readonly string[]) {
  return diffVersions(blocksOf(before.join("\n\n")), blocksOf(after.join("\n\n")));
}

function shown(row: VersionDiffRow): string {
  switch (row.kind) {
    case "same":
      return `= ${row.after.text}`;
    case "removed":
      return `- ${row.before.text}`;
    case "added":
      return `+ ${row.after.text}`;
    case "changed":
      return `~ ${row.parts.map((part) => (part.removed ? `[-${part.value}]` : part.added ? `[+${part.value}]` : part.value)).join("")}`;
  }
}

const hunks = (pieces: ReturnType<typeof diffVersions>["pieces"]) =>
  pieces.filter((piece): piece is VersionDiffHunk => piece.kind === "hunk");

const at = (after: readonly string[], hunk: VersionDiffHunk) => after.join("\n\n").slice(hunk.target!.start, hunk.target!.end);
const section = (hunk: VersionDiffHunk) => hunk.section && `${hunk.section.in}: ${hunk.section.block.text}`;

const paragraphs = Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1} stays as it was.`);

describe("versionBlocks", () => {
  it("keeps each block's text without its surrounding whitespace, where it is in the version", () => {
    const content = "\n# Title\n\nFirst line.\n\n\n- item\n";
    const blocks = versionBlocks(content, [
      { start: 0, end: 10 },
      { start: 10, end: 24 },
      { start: 24, end: 24 },
      { start: 24, end: content.length },
    ]);
    expect(blocks.map((block) => block.text)).toEqual(["# Title", "First line.", "- item"]);
    for (const block of blocks) expect(content.slice(block.start, block.end)).toBe(block.text);
  });
});

describe("diffVersions", () => {
  it("folds a Doc that did not change into one gap", () => {
    const result = diff(paragraphs, paragraphs);
    expect(result.changes).toBe(0);
    expect(result.pieces.map((piece) => piece.kind)).toEqual(["gap"]);
  });

  it("marks the changed words of an edited block and keeps one unchanged block around it", () => {
    const after = paragraphs.map((text, index) => (index === 5 ? "Paragraph 6 moved to Thursday." : text));
    const result = diff(paragraphs, after);
    expect(result.changes).toBe(1);
    expect(result.pieces.map((piece) => `${piece.kind} ${piece.rows.length}`)).toEqual(["gap 4", "hunk 3", "gap 5"]);
    const [hunk] = hunks(result.pieces);
    expect(hunk!.rows.map(shown)).toEqual([
      "= Paragraph 5 stays as it was.",
      "~ Paragraph 6 [-stays][+moved] [-as][+to] [-it was][+Thursday].",
      "= Paragraph 7 stays as it was.",
    ]);
    const content = after.join("\n\n");
    expect(content.slice(hunk!.target!.start, hunk!.target!.end)).toBe("Paragraph 6 moved to Thursday.");
  });

  it("compares Chinese text character by character without losing any of either version", () => {
    const before = ["## 发布", "周一发布，**午饭后**再说。"];
    const after = ["## 发布", "周三发布，**午饭前**再说。"];
    const [hunk] = hunks(diff(before, after).pieces);
    const changed = hunk!.rows.find((row) => row.kind === "changed");
    if (changed?.kind !== "changed") throw new Error("expected a changed row");
    expect(changed.parts.filter((part) => !part.added).map((part) => part.value).join("")).toBe(before[1]);
    expect(changed.parts.filter((part) => !part.removed).map((part) => part.value).join("")).toBe(after[1]);
    expect(changed.parts.filter((part) => part.removed).map((part) => part.value)).toEqual(["一", "后"]);
  });

  it("shows a block inserted before an edited one as added, not as a rewrite of the edited one", () => {
    const before = ["Intro.", "The deploy goes out on Monday after the checks pass.", "End."];
    const after = ["Intro.", "A completely new note about tests.", "The deploy goes out on Tuesday after the checks pass.", "End."];
    const [hunk] = hunks(diff(before, after).pieces);
    expect(hunk!.rows.map(shown)).toEqual([
      "= Intro.",
      "+ A completely new note about tests.",
      "~ The deploy goes out on [-Monday][+Tuesday] after the checks pass.",
      "= End.",
    ]);
  });

  it("points a removal at the block that now stands where it was", () => {
    const after = paragraphs.filter((_, index) => index !== 3);
    const [hunk] = hunks(diff(paragraphs, after).pieces);
    expect(hunk!.rows.map(shown)).toEqual([
      "= Paragraph 3 stays as it was.",
      "- Paragraph 4 stays as it was.",
      "= Paragraph 5 stays as it was.",
    ]);
    expect(after.join("\n\n").slice(hunk!.target!.start, hunk!.target!.end)).toBe("Paragraph 5 stays as it was.");

    const last = hunks(diff(paragraphs, paragraphs.slice(0, -1)).pieces)[0]!;
    expect(last.rows.map((row) => row.kind)).toEqual(["same", "removed"]);
    const shortened = paragraphs.slice(0, -1).join("\n\n");
    expect(shortened.slice(last.target!.start, last.target!.end)).toBe("Paragraph 11 stays as it was.");
  });

  it("names a removal's section as it was, and shows it at a block of that section still there", () => {
    // Only a paragraph of First goes: the card is First's, not Last's, the next heading.
    const middle = ["## First", "Drop this.", "## Last"];
    const [dropped] = hunks(diff(middle, ["## First", "## Last"]).pieces);
    expect([section(dropped!), at(["## First", "## Last"], dropped!)]).toEqual(["before: ## First", "## First"]);

    // B's heading goes, its paragraph stays: shown at that paragraph.
    const two = ["## A", "a", "## B", "b"];
    const [heading] = hunks(diff(two, ["## A", "a", "b"]).pieces);
    expect([section(heading!), at(["## A", "a", "b"], heading!)]).toEqual(["before: ## B", "b"]);

    // All of B goes: shown at the block next to where it was.
    const [whole] = hunks(diff(two, ["## A", "a"]).pieces);
    expect([section(whole!), at(["## A", "a"], whole!)]).toEqual(["before: ## B", "a"]);

    // An edit is named by the newer version's section.
    const [edited] = hunks(diff(two, ["## A", "a", "## B", "b, edited"]).pieces);
    expect([section(edited!), at(["## A", "a", "## B", "b, edited"], edited!)]).toEqual(["after: ## B", "b, edited"]);
    expect(hunks(diff(["Intro.", "Old."], ["Intro.", "New."]).pieces)[0]!.section).toBeUndefined();
  });

  it("keeps indentation that changes what a block is", () => {
    const result = diff(["Intro.", "hello"], ["Intro.", "    hello"]);
    expect(hunks(result.pieces).flatMap((hunk) => hunk.rows.map(shown))).toEqual(["= Intro.", "~ [+    ]hello"]);
  });

  it("points nowhere when the newer version has no text left", () => {
    const result = diffVersions(blocksOf(paragraphs.slice(0, 2).join("\n\n")), []);
    expect(hunks(result.pieces).map((hunk) => [hunk.rows.map(shown), hunk.target])).toEqual([
      [["- Paragraph 1 stays as it was.", "- Paragraph 2 stays as it was."], undefined],
    ]);
  });

  it("points a hunk at its first and last changed blocks, not at unchanged ones between them", () => {
    const after = paragraphs.flatMap((text, index) => (index === 3 ? [] : index === 5 ? [`${text} Edited.`] : [text]));
    const [hunk] = hunks(diff(paragraphs, after).pieces);
    expect(hunk!.rows.map((row) => row.kind)).toEqual(["same", "removed", "same", "changed", "same"]);
    expect(after.join("\n\n").slice(hunk!.target!.start, hunk!.target!.end)).toBe("Paragraph 6 stays as it was. Edited.");
  });

  it("joins changes whose unchanged blocks between them would show anyway, and folds longer runs", () => {
    const close = paragraphs.map((text, index) => (index === 2 || index === 5 ? `${text} Edited.` : text));
    expect(diff(paragraphs, close).pieces.map((piece) => `${piece.kind} ${piece.rows.length}`)).toEqual([
      "gap 1",
      "hunk 6",
      "gap 5",
    ]);
    const apart = paragraphs.map((text, index) => (index === 2 || index === 6 ? `${text} Edited.` : text));
    expect(diff(paragraphs, apart).pieces.map((piece) => `${piece.kind} ${piece.rows.length}`)).toEqual([
      "gap 1",
      "hunk 3",
      "gap 1",
      "hunk 3",
      "gap 4",
    ]);
  });

  it("shows pairs whole once the time for word-by-word comparisons is spent", () => {
    const before = paragraphs.map((text) => `${text} Old.`);
    const after = paragraphs.map((text) => `${text} New.`);
    let clock = 0;
    // Each reading of the clock is 15 ms later: the first two pairs start in time, the rest after `WORD_DIFF_MS`.
    const result = diffVersions(blocksOf(before.join("\n\n")), blocksOf(after.join("\n\n")), () => (clock += 15) - 15);
    const rows = hunks(result.pieces).flatMap((hunk) => hunk.rows);
    const compared = Math.ceil(WORD_DIFF_MS / 15) - 1;
    expect(rows.filter((row) => row.kind === "changed")).toHaveLength(compared);
    expect(rows.slice(compared).map((row) => row.kind)).toEqual(
      Array.from({ length: paragraphs.length - compared }, () => ["removed", "added"]).flat(),
    );
    expect(result.changes).toBe(compared + 2 * (paragraphs.length - compared));
  });

  it("shows a full rewrite of the largest Doc as one region of whole blocks", () => {
    // 100,000 characters (the most a Doc holds) in 2,500 blocks, every one rewritten: past the block budget, unpaired.
    const before = Array.from({ length: 2_500 }, (_, index) => `甲${index} ${"旧".repeat(36)}`);
    const after = Array.from({ length: 2_500 }, (_, index) => `乙${index} ${"新".repeat(36)}`);
    const result = diff(before, after);
    expect(result.changes).toBe(5_000);
    expect(hunks(result.pieces)).toHaveLength(1);
  });
});

const block = (text: string): VersionBlock => ({ text, start: 0, end: text.length });

describe("pairAlike", () => {
  it("pairs in order, as alike as possible, and leaves unlike blocks unpaired", () => {
    const removed = ["Ship on Monday.", "Unrelated old remark."].map(block);
    const added = ["Brand new paragraph.", "Ship on Tuesday."].map(block);
    expect(pairAlike(removed, added)).toEqual([[0, 1]]);
  });

  it("pairs a region larger than its budget only place by place", () => {
    const side = Math.floor(Math.sqrt(MAX_PAIRING_CELLS)) + 1;
    const removed = Array.from({ length: side }, (_, index) => block(`Line ${index} of the old text`));
    // One block inserted at the top shifts the rest: place by place, only unlike blocks meet, so none pair.
    const shifted = [block("A different opening"), ...removed.slice(0, -1).map((_, index) => block(`条目 ${index}：完全不同的内容`))];
    expect(pairAlike(removed, shifted)).toEqual([]);
    const edited = removed.map((one) => block(one.text.replace("old", "new")));
    expect(pairAlike(removed, edited)).toEqual(removed.map((_, index) => [index, index]));
  });
});
