import { describe, expect, it } from "vitest";

import type { MarkdownNode } from "./diagram.ts";
import { richBlockOf } from "./richBlock.ts";

const code = (language: string | undefined, source: string): MarkdownNode => ({
  type: "element",
  tagName: "code",
  properties: language === undefined ? {} : { className: [`language-${language}`] },
  children: [{ type: "text", value: source }],
});
/** A `pre` as the page's Markdown gives it: where its fence starts, and the code in it. */
const pre = (column: number, ...children: MarkdownNode[]): MarkdownNode =>
  ({ type: "element", tagName: "pre", children, position: { start: { line: 3, column } } }) as MarkdownNode;
const MESSAGE = { htmlBlocks: false };
/** A Doc's text, or a question's detail on its card. */
const DOC = { htmlBlocks: true };

describe("which blocks Markdown shows as more than code", () => {
  it("a diagram, wherever it is and in any text", () => {
    expect(richBlockOf(pre(1, code("mermaid", "flowchart LR\n  A --> B\n")), MESSAGE)).toEqual({ kind: "diagram", source: "flowchart LR\n  A --> B\n" });
    expect(richBlockOf(pre(3, code("mermaid", "flowchart LR\n  A --> B\n")), DOC)?.kind).toBe("diagram");
  });

  it("a Task view, in a message as in a Doc, when its fence starts its line", () => {
    expect(richBlockOf(pre(1, code("pier-view", "group: status\n")), MESSAGE)).toEqual({ kind: "task-view", source: "group: status\n" });
    expect(richBlockOf(pre(1, code("pier-view", "group: status\n")), DOC)?.kind).toBe("task-view");
  });

  it("a Task view in a quote or a list item is code, as pier doc show reads it", () => {
    expect(richBlockOf(pre(3, code("pier-view", "group: status\n")), DOC)).toBeUndefined();
    expect(richBlockOf({ type: "element", tagName: "pre", children: [code("pier-view", "group: status\n")] }, DOC)).toBeUndefined();
  });

  it("an html block only in a Doc's text or a question's detail: in a message it is code", () => {
    expect(richBlockOf(pre(1, code("html", "<p>Hi</p>\n")), DOC)).toEqual({ kind: "html", source: "<p>Hi</p>\n" });
    expect(richBlockOf(pre(1, code("html", "<p>Hi</p>\n")), MESSAGE)).toBeUndefined();
  });

  it("other code, an empty block or no block is code", () => {
    expect(richBlockOf(pre(1, code("ts", "const a = 1;")), DOC)).toBeUndefined();
    expect(richBlockOf(pre(1, code(undefined, "flowchart LR")), DOC)).toBeUndefined();
    expect(richBlockOf(pre(1, code("xml", "<p>Hi</p>")), DOC)).toBeUndefined();
    expect(richBlockOf(pre(1, code("pier-view", "  \n")), DOC)).toBeUndefined();
    expect(richBlockOf(pre(1, code("html", "  \n")), DOC)).toBeUndefined();
    expect(richBlockOf(pre(1), DOC)).toBeUndefined();
    expect(richBlockOf(undefined, DOC)).toBeUndefined();
  });
});
