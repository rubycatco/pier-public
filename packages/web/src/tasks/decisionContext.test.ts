import { describe, expect, it } from "vitest";

import { CITED_LIMIT, citedDocBody, citedItems, sectionText } from "./decisionContext.ts";

describe("citedItems", () => {
  it("opens the messages a request names, code spans included, in order and once", () => {
    const text = "方案 `T-688:4`，修订 `T-688:7`，tibo 已同意（`T-688:6`）。再看一眼 T-688:4。";
    expect(citedItems(text, "T-688", "alice").map((each) => each.label)).toEqual(["T-688:4", "T-688:7", "T-688:6"]);
    expect(citedItems(text, "T-688", "alice")[0]).toMatchObject({ kind: "message", in: "T-688", message: { target: "T-688", seq: 4, reply: false } });
  });

  it("leaves out the Task the request is on, but lists other Tasks, Docs with their section, and PRs", () => {
    const text = "For T-688: see T-679, D-2 §1「合并和部署」 and https://github.com/rubycatco/pier/pull/413 (and D-4).";
    expect(citedItems(text, "t-688", "alice")).toEqual([
      { kind: "task", key: "T-679", label: "T-679", ref: "T-679" },
      { kind: "doc", key: "D-2 §1", label: "D-2 §1", ref: "D-2", section: "§1", heading: "合并和部署" },
      { kind: "pr", key: "rubycatco/pier#413", label: "#413", url: "https://github.com/rubycatco/pier/pull/413", pr: "rubycatco/pier#413" },
      { kind: "doc", key: "D-4", label: "D-4", ref: "D-4" },
    ]);
  });

  it("reads thread replies and direct messages as the viewer names them", () => {
    const items = citedItems("#dev:12:3 and dm:alice+bob:7, dm:carol+dave:1", "T-1", "alice");
    expect(items.map((each) => (each.kind === "message" ? each.message : each.kind))).toEqual([
      { target: "#dev:12", seq: 3, reply: true },
      { target: "@bob", seq: 7, reply: false },
    ]);
  });

  it("opens at most CITED_LIMIT", () => {
    const text = Array.from({ length: CITED_LIMIT + 3 }, (_, index) => `T-9:${index + 1}`).join(" ");
    expect(citedItems(text, "T-9", undefined)).toHaveLength(CITED_LIMIT);
  });
});

describe("sectionText", () => {
  it("runs from the heading to the next one as high, keeping the ones under it", () => {
    const content = "# T\n\n## A\none\n### A.1\ntwo\n## B\nthree\n";
    const at = (text: string, depth: number) => ({ depth, startOffset: content.indexOf(text) });
    const headings = [at("# T", 1), at("## A", 2), at("### A.1", 3), at("## B", 2)];
    expect(sectionText(content, headings, headings[1]!)).toBe("## A\none\n### A.1\ntwo");
    expect(sectionText(content, headings, headings[3]!)).toBe("## B\nthree");
  });
});

describe("citedDocBody", () => {
  it("hides only a card title repeated by the opening H1, keeping the original Markdown intact", () => {
    const content = "\n# **Release** notes\n\nA short Doc.";
    expect(citedDocBody(content, "Release notes")).toMatchObject({ text: content, repeatsTitle: true, preview: undefined });
    for (const text of ["# Different", "## Release notes", "First.\n\n# Release notes", "```\n# Release notes\n```"]) {
      expect(citedDocBody(text, "Release notes").repeatsTitle).toBe(false);
    }
  });

  it("starts the preview after the repeated heading and respects the selected section, even if it moved", () => {
    const content = "# Plan\n\nFirst **steps**.\n\n## Start\nOutside.\n\n## End\n" + "重要".repeat(40);
    const whole = citedDocBody(content, "Plan");
    expect(whole.preview).toMatch(/^First steps\./);
    expect(whole.text).toBe(content);
    const moved = citedDocBody(content, "Plan", "§1", "End");
    expect(moved.preview).toMatch(/^End 重要/);
    expect(moved.text).toBe("## End\n" + "重要".repeat(40));
    expect(citedDocBody(content, "Plan", "§1").preview).toBeUndefined();
    const missing = citedDocBody(content, "Plan", "§9");
    expect(missing.note).toContain("not in this Doc");
    expect(missing.text).toBeUndefined();
    expect(missing.preview).toBeUndefined();
  });

  it("keeps the mockup's source out of the preview and in the full Doc", () => {
    const content = "# A\n\nCompare both.\n\n```html\n<p>First</p>\n```";
    expect(citedDocBody(content, "A")).toMatchObject({ text: content, preview: "Compare both." });
  });
});
