import { describe, expect, it } from "vitest";

import { DOC_STATUS_LINE_MAX, docStatusLine, docStructure, findSection, formatSectionLine, sectionText, topLevelOf } from "./protocol/index.ts";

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

  it("opens no fence on a line where backticks are inline code, so the headings after it still count (T-417)", () => {
    const content = "Intro\n\n```pier doc show D-1``` prints it.\n\n## One\n\ntext\n\n```sh\n# a comment\n```\n\n## Two\n";

    expect(docStructure(content).sections.map((section) => section.heading)).toEqual(["## One", "## Two"]);
  });

  it("closes a fence only on a bare run of its character at least as long, so a line with an info string is code (T-417)", () => {
    const withInfo = "## A\n\n```md\n# in code\n```js\n# still code\n```\n\n## B\n";
    const nested = "## A\n\n````md\n```js\n# not a heading\n```\n````\n\n## B\n";
    const shorterOrOther = "## A\n\n````\n```\n~~~~\n# code\n```` \t\n\n## B\n";
    const crlf = "## A\r\n```sh\r\n# code\r\n```\r\n## B\r\n";

    for (const content of [withInfo, nested, shorterOrOther, crlf]) {
      expect(docStructure(content).sections.map((section) => section.text)).toEqual(["A", "B"]);
    }
  });

  it("opens a tilde fence whose info string has backticks, and leaves a fence that never closes open to the end", () => {
    const content = "## A\n\n~~~ `x`\n# code\n~~~\n\n## B\n\n```\n## unclosed code\n";

    expect(docStructure(content).sections.map((section) => section.text)).toEqual(["A", "B"]);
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

describe("a Doc's status line (T-557)", () => {
  it("takes the first line of the opening, as plain text, in the ways Docs write it", () => {
    expect(docStatusLine(doc)).toBe("Status: kept up / Conclusion: read this first / Next: nothing");
    expect(docStatusLine("# T\n\n> 状态：已定 / 结论：做 / 下一步：开 Task\n\n正文\n")).toBe("状态：已定 / 结论：做 / 下一步：开 Task");
    expect(docStatusLine("状态 / 2026-12-12，五批均已合并　·　结论 / 66 个视图已复核\n")).toBe("状态 / 2026-12-12，五批均已合并 · 结论 / 66 个视图已复核");
    expect(docStatusLine("**状态**：调研完成（T-181）/ **结论**：见 §7\n")).toBe("状态：调研完成（T-181）/ 结论：见 §7");
    expect(docStatusLine("**状态 / 结论 / 下一步**　已完成一次恢复\n")).toBe("状态 / 结论 / 下一步 已完成一次恢复");
    expect(docStatusLine("状态 评审完成，见 [PR #331](https://github.com/x/y/pull/331) 和 `D-2`\n")).toBe("状态 评审完成，见 PR #331 和 D-2");
    expect(docStatusLine("\n\n> **Status**: draft\n")).toBe("Status: draft");
    expect(docStatusLine("STATUS - open\n")).toBe("STATUS - open");
    expect(docStatusLine("状态\n")).toBe("状态");
  });

  it("is null when the opening is empty or starts with anything else", () => {
    expect(docStatusLine("")).toBeNull();
    expect(docStatusLine("# Title\n\n## First section\n\n状态：在小节里\n")).toBeNull();
    expect(docStatusLine("> **暂停（2026-12-07）**：观察员计划暂停\n\n> 状态：在第二行\n")).toBeNull();
    expect(docStatusLine("**建议维持单实例。** 状态：…\n")).toBeNull();
    expect(docStatusLine("状态机的设计见下文\n")).toBeNull();
    expect(docStatusLine("StatusPage is the new page\n")).toBeNull();
    expect(docStatusLine("Statuses: three\n")).toBeNull();
  });

  it("cuts a long line, ending it with an ellipsis", () => {
    const line = docStatusLine(`状态：${"长".repeat(300)}\n`);
    expect(line).not.toBeNull();
    expect(Array.from(line!)).toHaveLength(DOC_STATUS_LINE_MAX);
    expect(line!.endsWith("…")).toBe(true);
    expect(docStatusLine(`Status: ${"😀".repeat(300)}`)!.endsWith("😀…")).toBe(true);
  });

  it("matches docStructure opening across fenced headings, multiple level-1 headings, and long bodies", () => {
    const cases: readonly [string, string, string | null][] = [
      [
        "fenced headings inside code blocks do not count as a second level-1 heading or close the opening",
        "# Guide\n\n> Status: fenced ok\n\n```md\n# not a second title\n## not a section\n```\n\n~~~\n# also code\n~~~\n",
        "Status: fenced ok",
      ],
      [
        "inline triple backticks do not swallow a real second level-1 heading",
        "# One\n\n> Status: hidden by second h1\n\n```inline``` text\n\n# Two\n",
        null,
      ],
      [
        "a second level-1 heading leaves no title so the text under the first heading is no longer in the opening",
        "# First\n\n状态：不在开篇\n\n# Second\n\nBody\n",
        null,
      ],
      [
        "text before a first level-1 heading remains the opening even when a second level-1 heading exists",
        "> Status: before first h1\n\n# First\n\n# Second\n",
        "Status: before first h1",
      ],
      [
        "a lone level-1 heading with a fenced second level-1 heading keeps its status line",
        "# Only\n\n状态：有效\n\n````markdown\n# fake\n````\n\n## Section\n",
        "状态：有效",
      ],
    ];
    for (const [label, content, expected] of cases) {
      expect(docStatusLine(content), label).toBe(expected);
      const openingFirst = docStructure(content)
        .opening.split("\n")
        .find((line) => line.trim() !== "");
      expect(openingFirst === undefined, `${label} opening presence`).toBe(expected === null);
    }
  });
});
