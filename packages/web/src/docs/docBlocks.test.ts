import { describe, expect, it } from "vitest";

import { blockAt, docBlocks } from "@pier/editor/docBlocks";

import { quoteForMessage } from "./docPassage.ts";

describe("Passages in the Doc editor", () => {
  it("keeps nested lists and fenced code together but addresses each table row and outer item separately", () => {
    const items = ["- First\n  - Nested", "- Second"];
    const code = "```md\n## Literal\n\n- Item\n```";
    const header = "| Item | Owner |\n|:---- | ----: |";
    const rows = ["| One | @ada |", "| Two | @ada |"];
    const content = ["# Notes", items.join("\n"), code, [header, ...rows].join("\n")].join("\n\n");
    const blocks = docBlocks(content);
    expect(blocks.map((block) => content.slice(block.from, block.to))).toEqual(["# Notes", ...items, code, header, ...rows]);
    expect(blockAt(blocks, content.indexOf("Nested"))).toEqual(blocks[1]);
    expect(blockAt(blocks, content.indexOf("@ada"))).toEqual(blocks[5]);
  });

  it("quotes the source section and column names with a data row, without inserting a second copy of the header", () => {
    const content = "# Notes\r\n\r\n## Steps\r\n\r\n| Item | Owner |\r\n| --- | --- |\r\n| A | @ada |\r\n| B | @ada |\r\n";
    const blocks = docBlocks(content);
    const head = "> From D-2 §1「Steps」:\n>\n> | Item | Owner |\n> | --- | --- |";
    expect(quoteForMessage("D-2", content, blocks[2]!)).toBe(head + "\n\n");
    expect(quoteForMessage("D-2", content, blocks[4]!)).toBe(head + "\n> | B | @ada |\n\n");
  });

  it("keeps the clicked occurrence in the correct section of a long Doc", () => {
    const content = "# Notes\n\n## One\n\n- Item\n\n## Two\n\n- Item";
    const blocks = docBlocks(content);
    expect(quoteForMessage("D-7", content, blocks.at(-1)!)).toBe("> From D-7 §2「Two」:\n>\n> - Item\n\n");
  });
});
