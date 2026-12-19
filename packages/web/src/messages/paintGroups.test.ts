import { describe, expect, it } from "vitest";

import { blockWeight, paintGroups, paintTree } from "./paintGroups.ts";

interface Node {
  type: string;
  tagName?: string | undefined;
  value?: string | undefined;
  properties?: { className?: string[]; dataPaintGroup?: boolean } | undefined;
  children?: Node[] | undefined;
}

const block = (tagName: string, children: Node[] = []): Node => ({ type: "element", tagName, properties: {}, children });
const text = (value: string): Node => ({ type: "text", value });
const newline = text("\n");

/** The tree's shape: a wrapper as its blocks in brackets, a block as its tag. */
const shape = (node: Node): unknown => (node.properties?.dataPaintGroup === true ? (node.children ?? []).map(shape) : node.tagName);

describe("paintGroups (T-1211)", () => {
  it("guesses how tall a block is from its text, lines and pictures", () => {
    expect(blockWeight(block("p", [text("ab")]))).toBe(52);
    expect(blockWeight(block("p", [text("中文")]))).toBe(54);
    expect(blockWeight(block("pre", [text("a\nb")]))).toBe(52);
    expect(blockWeight(block("table", [block("tr"), block("tr")]))).toBe(100);
    expect(blockWeight(block("p", [block("img")]))).toBe(300);
  });

  it("splits blocks where the two sides are about equally tall, then each side again", () => {
    const blocks = [
      block("p", [text("a".repeat(100))]),
      block("ul", [block("li", [text("b".repeat(300))])]),
      block("h2", [text("c")]),
      block("p", [text("中".repeat(50))]),
      block("table", Array.from({ length: 3 }, () => block("tr", [text("d".repeat(20))]))),
    ];
    expect((paintTree(blocks, []) as Node[]).map(shape)).toEqual([
      ["p", "ul"],
      [["h2", "p"], "table"],
    ]);
  });

  it("wraps a message's blocks as Markdown, and a long list's items in plain wrappers", () => {
    const items = Array.from({ length: 4 }, () => block("li"));
    const table = block("table", Array.from({ length: 4 }, () => block("tr")));
    const tree = { children: [block("p"), newline, block("ol", [newline, ...items, newline]), newline, table] };
    paintGroups()(tree);
    expect(tree.children.map(shape)).toEqual([["p", "ol"], "table"]);
    const top = tree.children[0]!;
    expect(top.properties?.className).toEqual(["markdown"]);
    const list = top.children![1]!;
    expect(list.children!.map(shape)).toEqual([["li", "li"], ["li", "li"]]);
    expect(list.children![0]!.properties?.className).toEqual([]);
  });

  it("leaves a short message and a short list as they are", () => {
    const list = block("ul", [block("li"), block("li")]);
    const tree = { children: [block("p"), newline, list] };
    paintGroups()(tree);
    expect(tree.children).toEqual([block("p"), newline, list]);
  });
});
