import { describe, expect, it } from "vitest";

import { buildDocTaskBody, type DocTaskDraft } from "./docTaskBody.ts";
import { docTaskSource, titleOfPassage } from "./docTaskSource.ts";

const content = "# Plan\n\n## A1 Split\n\n- 从 Doc 段落原地建 Task，自动带上标签。\n\n## Notes\n\n从 Doc 段落原地建 Task\n";
const channel = { kind: "channel" as const, target: "#dev" };
const doc = { ref: "D-7", status: "working" as const, home: channel, content };
const draft = (source: ReturnType<typeof docTaskSource>, change: Partial<DocTaskDraft> = {}): DocTaskDraft => ({
  title: source.title,
  assignee: null,
  home: source.home,
  brief: source.brief,
  outcome: true,
  append: source.canAppend,
  ...change,
});

describe("a New Task from a passage of a Doc", () => {
  it("keeps the header in a table quote while linking the Task to just the chosen row", () => {
    const header = "| Item | Owner |\n| --- | --- |";
    const row = "| Plan | Ada |";
    const table = header + "\n| Draft | Ada |\n" + row;
    const source = docTaskSource({ ...doc, content: table }, { quote: row, start: table.indexOf(row), header });
    expect(source.brief).toBe("> From D-7:\n>\n> | Item | Owner |\n> | --- | --- |\n> | Plan | Ada |\n\n");
    expect(source.canAppend).toBe(true);
    expect(source.quote).toBe(row);
  });

  it("starts with the Doc's Home, the passage's line as title, a quoted source and a ticked box", () => {
    const quote = "从 Doc 段落原地建 Task，自动带";
    const source = docTaskSource(doc, { quote, start: content.indexOf(quote) });

    expect(source).toEqual({
      doc: "D-7",
      home: "#dev",
      homeFixed: false,
      title: quote,
      brief: `> From D-7 §1「A1 Split」:\n>\n> ${quote}\n\n`,
      quote,
      canAppend: true,
    });
    expect(buildDocTaskBody(source, draft(source, { brief: `${source.brief}Ship it.` }))).toEqual({
      title: quote,
      home: "#dev",
      from_doc: { doc: "D-7", quote },
      brief: `> From D-7 §1「A1 Split」:\n>\n> ${quote}\n\nShip it.`,
    });
  });

  it("offers no box for text that occurs again, takes the section of the selection, and keeps the quote", () => {
    const quote = "从 Doc 段落原地建 Task";
    const source = docTaskSource(doc, { quote, start: content.lastIndexOf(quote) });

    expect([source.canAppend, source.brief]).toEqual([false, `> From D-7 §2「Notes」:\n>\n> ${quote}\n\n`]);
    expect(buildDocTaskBody(source, draft(source, { append: true }))?.from_doc).toEqual({ doc: "D-7" });
  });

  it("offers no box for a passage drawn in a code block", () => {
    const quote = "自动带上标签";
    expect(docTaskSource(doc, { quote, start: content.indexOf(quote), code: true }).canAppend).toBe(false);
  });

  it("offers no box on a Doc that is not working", () => {
    const quote = "自动带上标签";
    expect(docTaskSource({ ...doc, status: "settled" }, { quote, start: content.indexOf(quote) }).canAppend).toBe(false);
  });

  it("sends everyone as null, and a pill taken off as outcome null, so the server does not put back the Doc's", () => {
    const source = docTaskSource(doc);
    expect(source).toMatchObject({ title: "", brief: "> From D-7「Plan」.\n\n", canAppend: false });

    expect(buildDocTaskBody(source, draft(source, { title: "x", home: null, outcome: false, brief: "" }))).toEqual({
      title: "x",
      home: null,
      from_doc: { doc: "D-7" },
      labels: { outcome: null },
    });
    expect(buildDocTaskBody(source, draft(source))).toBeUndefined();
  });

  it("keeps a private Doc's Home, whatever is chosen", () => {
    const source = docTaskSource({ ...doc, home: { kind: "dm", target: "@ada" } });
    expect(source.homeFixed).toBe(true);
    expect(buildDocTaskBody(source, draft(source, { title: "x", home: null }))?.home).toBe("@ada");
  });
});

describe("the title a passage gives", () => {
  it("is its first line without heading, list, quote or task-box marks", () => {
    expect(titleOfPassage("### A1 Split it\nmore")).toBe("A1 Split it");
    expect(titleOfPassage("- [ ] Ship it")).toBe("Ship it");
    expect(titleOfPassage("> 1. Tell everyone")).toBe("Tell everyone");
  });
});
