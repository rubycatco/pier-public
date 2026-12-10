import { describe, expect, it } from "vitest";

import { docStructure, findSection, formatSectionLine, sectionText, topLevelOf } from "./protocol/index.ts";

const doc = [
  "# Guide",
  "",
  "> Status: kept up / Conclusion: read this first / Next: nothing",
  "",
  "## Before you start",
  "",
  "- one",
  "",
  "## Merging",
  "",
  "- two",
  "",
  "### Who merges",
  "",
  "- three",
  "",
  "## Merging",
  "",
  "- the same heading again",
  "",
].join("\n");

describe("a Doc's structure", () => {
  it("takes a lone leading level-1 heading for the title, and the text before the first section for the opening", () => {
    const structure = docStructure(doc);

    expect(structure.title).toBe("# Guide");
    expect(structure.opening).toBe("> Status: kept up / Conclusion: read this first / Next: nothing");
    expect(structure.sections.map((section) => [section.number, section.heading, section.lines])).toEqual([
      [1, "## Before you start", 3],
      [2, "## Merging", 7],
      [3, "### Who merges", 3],
      [4, "## Merging", 3],
    ]);
  });

  it("gives a section with its subsections, as written, up to the next heading of its level", () => {
    const structure = docStructure(doc);

    expect(sectionText(doc, structure.sections[1]!)).toBe("## Merging\n\n- two\n\n### Who merges\n\n- three");
    expect(sectionText(doc, structure.sections[2]!)).toBe("### Who merges\n\n- three");
    expect(doc.includes(sectionText(doc, structure.sections[3]!))).toBe(true);
  });

  it("numbers every level-1 heading when there is more than one, so the first is a section too", () => {
    const content = "# One\n\nfirst\n\n# Two\n\nsecond\n";
    const structure = docStructure(content);

    expect(structure.title).toBeNull();
    expect(structure.opening).toBe("");
    expect(structure.sections.map((section) => section.heading)).toEqual(["# One", "# Two"]);
    const first = findSection(structure, "1");
    expect(first.found === null ? "" : sectionText(content, first.found)).toBe("# One\n\nfirst");
  });

  it("takes no title when the level-1 heading is not the first heading", () => {
    expect(docStructure("intro\n\n## A\n\nx\n\n# B\n").title).toBeNull();
  });

  it("has only an opening when it has no headings, or only a title", () => {
    expect(docStructure("Just text.\n\nMore.\n")).toEqual({ title: null, opening: "Just text.\n\nMore.", sections: [] });
    expect(docStructure("# Title\n\nJust text.\n")).toEqual({ title: "# Title", opening: "Just text.", sections: [] });
    expect(docStructure("")).toEqual({ title: null, opening: "", sections: [] });
  });

  it("reads no # line inside a fenced code block, nor one without a space, as a heading, and drops closing #s", () => {
    const content = "# Real\n\n```sh\n# not a heading\n~~~\n## still not\n```\n\n## Also real ##\n~~~\n# no\n~~~\n#hashtag\n    ## indented code\n";

    const structure = docStructure(content);

    expect(structure.title).toBe("# Real");
    expect(structure.sections.map((section) => section.text)).toEqual(["Also real"]);
  });

  it("writes each line of the outline with its number, indented under the heading it belongs to", () => {
    const { sections } = docStructure(doc);

    expect(sections.map((section) => formatSectionLine(section, topLevelOf(sections)))).toEqual([
      "§1  ## Before you start  (3 lines)",
      "§2  ## Merging  (7 lines)",
      "§3    ### Who merges  (3 lines)",
      "§4  ## Merging  (3 lines)",
    ]);
  });
});

describe("naming a section", () => {
  const structure = docStructure(doc);
  const named = (name: string): number | string => {
    const found = findSection(structure, name);
    return found.found === null ? found.candidates.map((section) => section.number).join(",") : found.found.number;
  };

  it("takes its number, with or without §", () => {
    expect(named("3")).toBe(3);
    expect(named("§3")).toBe(3);
    expect(named("9")).toBe("");
    expect(named("0")).toBe("");
  });

  it("takes its heading's text, in any case and with its #s, and then a part of one heading", () => {
    expect(named("who merges")).toBe(3);
    expect(named("### Who merges")).toBe(3);
    expect(named("before")).toBe(1);
  });

  it("lists what it could mean when a heading's text is the same as another's, or a part of several", () => {
    expect(named("Merging")).toBe("2,4");
    expect(named("merg")).toBe("2,3,4");
    expect(named("nowhere")).toBe("");
  });
});
