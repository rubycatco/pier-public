import { expect, it } from "vitest";

import { docBlocks } from "@pier/editor/docBlocks";
import { whoChanged } from "./whoChanged.ts";

const content = "# Plan\n\nFirst.\n\nSecond.\n\n- One\n- Two\n";
const written = (versions: readonly (readonly [string, number])[]) => {
  const shown = docBlocks(content);
  return {
    content,
    blocks: versions.map(([author, version], index) => ({ start: shown[index]!.from, end: shown[index + 1]?.from ?? content.length, author, version })),
  };
};
const doc = written([["bob", 1], ["alice", 3], ["bob", 4], ["scout", 2], ["scout", 5]]);

it("names who changed a block after the version, but not the reader", () => {
  expect([...whoChanged(doc, 2, "alice", content, docBlocks(content))]).toEqual([[2, "bob"], [4, "scout"]]);
  expect(whoChanged(doc, 5, "alice", content, docBlocks(content)).size).toBe(0);
});

it("finds the blocks where they are among words not saved yet, and leaves out one the reader has changed", () => {
  const now = content.replace("First.", "Mine, new.\n\nFirst.").replace("- Two", "- Two of mine");
  expect([...whoChanged(doc, 2, "alice", now, docBlocks(now))]).toEqual([[3, "bob"]]);
});
