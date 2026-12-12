import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { codeBlockInfo, foldedCodeLines, GRAMMAR_NAMES, MAX_HIGHLIGHTED_LENGTH } from "./codeBlock.ts";
import type { MarkdownNode } from "./diagram.ts";
import { GRAMMARS, highlight } from "./highlight.ts";
import { Markdown } from "./Markdown.tsx";

const text = (value: string): MarkdownNode => ({ type: "text", value });
const code = (language: string | undefined, source: string): MarkdownNode => ({
  type: "element",
  tagName: "code",
  properties: language === undefined ? {} : { className: [`language-${language}`] },
  children: [text(source)],
});
const pre = (...children: MarkdownNode[]): MarkdownNode => ({ type: "element", tagName: "pre", children });

/** All the text in a highlighted tree, in order. */
const textOf = (node: { readonly type: string; readonly value?: string; readonly children?: readonly unknown[] }): string =>
  node.type === "text" ? (node.value ?? "") : (node.children ?? []).map((child) => textOf(child as typeof node)).join("");

describe("blocks of code", () => {
  it("copy takes the code as written, indentation and inner blank lines kept, without the fence's line break", () => {
    expect(codeBlockInfo(pre(code("ts", "if (a) {\n  b();\n\n}\n")))?.source).toBe("if (a) {\n  b();\n\n}");
  });

  it("a known language, in any case or by an alias, gets its grammar", () => {
    expect(codeBlockInfo(pre(code("ts", "x")))).toMatchObject({ language: "ts", grammar: "typescript" });
    expect(codeBlockInfo(pre(code("Shell", "x")))).toMatchObject({ language: "Shell", grammar: "bash" });
    expect(codeBlockInfo(pre(code("console", "$ ls")))).toMatchObject({ grammar: "shell" });
    expect(codeBlockInfo(pre(code("toml", "a = 1")))).toMatchObject({ grammar: "ini" });
  });

  it("an unknown language keeps the author's label and is shown uncoloured", () => {
    expect(codeBlockInfo(pre(code("brainfuck", "+++")))).toEqual({ source: "+++", language: "brainfuck", grammar: undefined });
  });

  it("a block without a language is not guessed at", () => {
    expect(codeBlockInfo(pre(code(undefined, "SELECT 1")))).toEqual({ source: "SELECT 1", language: undefined, grammar: undefined });
  });

  it("a very long block is not coloured, but can still be copied", () => {
    const long = "a".repeat(MAX_HIGHLIGHTED_LENGTH + 1);
    expect(codeBlockInfo(pre(code("ts", long)))).toMatchObject({ source: long, grammar: undefined });
  });

  it("a pre holding anything but one code element is not a block of code", () => {
    expect(codeBlockInfo(pre(text("x")))).toBeUndefined();
    expect(codeBlockInfo(pre(code("ts", "a"), code("ts", "b")))).toBeUndefined();
    expect(codeBlockInfo(undefined)).toBeUndefined();
  });

  it("every grammar named is one the highlight chunk registers", () => {
    expect(GRAMMAR_NAMES).toEqual(Object.keys(GRAMMARS).toSorted());
  });

  it("colouring keeps the text exactly, and markup in code stays text", () => {
    const source = '<script>alert("x")</script>\nconst a = `${b}`; // <b>';
    for (const grammar of ["xml", "typescript", "markdown"]) {
      const tree = highlight(source, grammar);
      expect(tree).toBeDefined();
      expect(textOf(tree!)).toBe(source);
    }
    expect(highlight("x", "cobol")).toBeUndefined();
  });
});

const lines = (count: number): string => Array.from({ length: count }, (_, n) => `line ${n + 1}`).join("\n");
const fenced = (count: number): string => ["Here:", "", "```", lines(count), "```"].join("\n");

describe("folding a long block of code in a message (T-321)", () => {

  it("folds a block of more than 20 lines, counted as written", () => {
    expect(foldedCodeLines(lines(20))).toBeUndefined();
    expect(foldedCodeLines(lines(21))).toBe(21);
    expect(foldedCodeLines(`${lines(19)}\n\n`)).toBe(21);
  });

  it("in a message, a 21-line block shows its first lines and Show all 21 lines; a 20-line one shows whole", () => {
    const long = renderToStaticMarkup(createElement(Markdown, { text: fenced(21), codeFold: {} }));
    expect(long).toContain('data-code-fold="folded"');
    expect(long).toContain('data-code-fold-toggle="expand"');
    expect(long).toContain("Show all 21 lines");
    expect(long).toMatch(/<pre style="max-height:calc\(12lh \+ 2\.5rem\)">/);
    // All of it is still on the page: Copy and the browser's search take every line.
    expect(long).toContain("line 21");

    const short = renderToStaticMarkup(createElement(Markdown, { text: fenced(20), codeFold: {} }));
    expect(short).not.toContain("data-code-fold");
    expect(short).not.toContain("<pre style");
  });

  it("does not fold where Markdown is not a message: a Doc, MEMORY, a Task's brief", () => {
    for (const html of [
      renderToStaticMarkup(createElement(Markdown, { text: fenced(21) })),
      renderToStaticMarkup(createElement(Markdown, { text: fenced(21), breaks: false })),
    ]) {
      expect(html).not.toContain("data-code-fold");
      expect(html).not.toContain("Show all");
      expect(html).toContain("line 21");
    }
  });
});
