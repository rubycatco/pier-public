import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { alignedColumns, codeBlockInfo, foldedCodeLines, isLongHash, GRAMMAR_NAMES, MAX_HIGHLIGHTED_LENGTH } from "./codeBlock.ts";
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

it("recognizes full commit IDs and SHA-256 digests without matching short IDs or commands", () => {
  expect(isLongHash("a13c".repeat(10))).toBe(true);
  expect(isLongHash("ABCD".repeat(16))).toBe(true);
  expect(isLongHash("sha256:" + "abcd".repeat(16))).toBe(true);
  expect(isLongHash("abc1234")).toBe(false);
  expect(isLongHash("sha256:" + "a".repeat(40))).toBe(false);
  expect(isLongHash("git show " + "a".repeat(40))).toBe(false);
  expect(isLongHash(["a".repeat(40)])).toBe(false);
});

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

it("keeps box drawings and aligned columns intact without mistaking indentation or a shell pipeline for a table", () => {
  expect(alignedColumns("┌───┐\n│ A │\n└───┘", undefined)).toBe("drawing");
  expect(alignedColumns("+---+\n| A |\n+---+", "ascii")).toBe("drawing");
  expect(alignedColumns("Name    Score\nAda     12", "text")).toBe("table");
  expect(alignedColumns("| Name | Score |\n| Ada  |    12 |", undefined)).toBe("table");
  expect(alignedColumns("  next step\n  last step", undefined)).toBeUndefined();
  expect(alignedColumns("- Long lines here\n- And here", undefined)).toBeUndefined();
  expect(alignedColumns("-  First item\n-  Second item", undefined)).toBeUndefined();
  expect(alignedColumns("cat a | grep b\ncat c | grep d", undefined)).toBeUndefined();
  expect(alignedColumns("cat a | grep b\ncat c | grep d", "bash")).toBeUndefined();
  expect(alignedColumns("const x = 1;\nconst y = 2;", "ts")).toBeUndefined();
});

describe("folding a long block of code in a message (T-321)", () => {
  it("only folds above 20 rows at the measured line height", () => {
    expect(foldedCodeLines(20 * 21, 21)).toBeUndefined();
    expect(foldedCodeLines(21 * 21, 21)).toBe(21);
    expect(foldedCodeLines(476, 19.8)).toBe(24);
  });

  it("keeps the entire source selectable before layout and highlighting, without the closing fence's newline", () => {
    const long = renderToStaticMarkup(createElement(Markdown, { text: fenced(21), codeFold: {} }));
    expect(long).toContain(`<code>${lines(21)}</code>`);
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
