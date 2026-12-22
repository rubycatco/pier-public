import { describe, expect, it } from "vitest";

import { searchContent, searchDocLine, searchExcerpt, searchHighlights, searchWords } from "./search.ts";

const ID = "01f035fa-5f2c-4bab-8b2a-9358a4544d5c";
const HARBOUR = `![lighthouse.webp](/api/attachments/${ID}/lighthouse.webp)`;

describe("a search's words", () => {
  it("are split on any run of spaces", () => {
    expect(searchWords("  fly   部署\tnow ")).toEqual(["fly", "部署", "now"]);
    expect(searchWords("   ")).toEqual([]);
  });
});

describe("a found message as its reader sees it", () => {
  it("keeps the words and takes its pictures out of the text", () => {
    expect(searchContent(`Two **options** for the header:\n\n${HARBOUR}`, ["header"])).toEqual({
      text: "Two options for the header:",
      images: [{ path: `/api/attachments/${ID}/lighthouse.webp`, name: "lighthouse.webp" }],
    });
  });

  it("names a picture found by its file name, whatever its label, and puts it first", () => {
    const night = `![Night](/api/attachments/${ID}/harbor-night.webp)`;
    expect(searchContent(`${HARBOUR}\n${night}`, ["Harbor"])).toEqual({
      text: "Night (harbor-night.webp)",
      images: [
        { path: `/api/attachments/${ID}/harbor-night.webp`, name: "Night" },
        { path: `/api/attachments/${ID}/lighthouse.webp`, name: "lighthouse.webp" },
      ],
    });
    expect(searchContent(`![灯塔](/api/attachments/${ID}/%E7%81%AF%E5%A1%94%20%281%29.png)`, ["(1)"]).text).toBe("灯塔 (灯塔 (1).png)");
  });

  it("shows nothing of an address when only the address holds the word", () => {
    expect(searchContent(HARBOUR, ["attachments"])).toMatchObject({ text: "", images: [{ name: "lighthouse.webp" }] });
    expect(searchContent(`See [plan.pdf](/api/attachments/${ID}/plan.pdf)`, ["api"]).text).toBe("See plan.pdf");
  });

  it("shows where a link points when the word is only there", () => {
    const content = "Fixed in [the pull request](https://example.com/pull/703).";
    expect(searchContent(content, ["fixed"]).text).toBe("Fixed in the pull request.");
    expect(searchContent(content, ["pull/703"]).text).toBe("Fixed in the pull request (https://example.com/pull/703).");
  });

  it("reads a table by its cells, with or without outer pipes", () => {
    expect(searchContent(`| Day | Night |\n|---|:-:|\n| ${HARBOUR} | dark \\| calm |`, ["day"]).text).toBe("Day · Night dark | calm");
    expect(searchContent("Day | Night\n--- | ---\n1 | 2\n\na | b", ["day"]).text).toBe("Day · Night 1 · 2 a | b");
  });

  it("drops the marks of quotes, headings, lists and rules, and keeps code as written", () => {
    expect(searchContent("## Plan\n> quoted\n- [x] done\n---\nRun `a | b`", ["plan"]).text).toBe("Plan quoted done Run a | b");
    expect(searchContent("Before\n```py\n# __init__\n| a |\n```\nAfter", ["__init__"]).text).toBe("Before # __init__ | a | After");
  });

  it("shows a line as written when its marks hold a searched word, but never an attachment's address", () => {
    expect(searchContent("**Example**:\n\n    __init__ = True", ["__init__"]).text).toBe("Example: __init__ = True");
    expect(searchContent("**Example**:\n\n    __init__ = True", ["example"]).text).toBe("Example: init = True");
    expect(searchDocLine("def __INIT__(self, *args):", ["__init__"])).toBe("def __INIT__(self, *args):");
    expect(searchContent(`__init__ ${HARBOUR}`, ["__init__"]).text).not.toContain("/api/");
    expect(searchDocLine(`| ${HARBOUR} | calm |`, [ID])).toBe("lighthouse.webp · calm");
  });

  it("reads a Doc's line the same way, also one cut inside a link", () => {
    expect(searchDocLine("| **Step** | Who |", ["step"])).toBe("Step · Who");
    expect(searchDocLine(`Header: ![lighthouse.webp](/api/attachments/${ID.slice(0, 9)}…`, ["header"])).toBe("Header: lighthouse.webp…");
    expect(searchDocLine(HARBOUR, ["lighthouse"])).toBe("lighthouse.webp");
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
