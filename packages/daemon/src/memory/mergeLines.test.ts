import { describe, expect, it } from "vitest";

import { mergeLines } from "./mergeLines.ts";

const text = (...lines: string[]): string => lines.map((line) => `${line}\n`).join("");
const BASE = text("- one", "- two", "- three");

describe("two changes of one text, joined by its lines", () => {
  it.each([
    ["lines added at one place", text("- one", "- two", "- three", "- a"), text("- one", "- two", "- three", "- b"), text("- one", "- two", "- three", "- a", "- b")],
    ["the same line changed", text("- one", "- two a", "- three"), text("- one", "- two b", "- three"), text("- one", "- two a", "- two b", "- three")],
    ["lines next to each other changed", text("- one a", "- two", "- three"), text("- one", "- two b", "- three"), text("- one a", "- two b", "- three")],
    ["one changed a line, the other removed it", text("- one", "- two a", "- three"), text("- one", "- three"), text("- one", "- two a", "- three")],
    ["one made it shorter, the other added a line in the middle", text("- all three"), text("- one", "- two", "- b", "- three"), text("- all three", "- b")],
    ["the same added by both", text("- one", "- two", "- three", "- same"), text("- one", "- two", "- three", "- same"), text("- one", "- two", "- three", "- same")],
    ["everything removed by one, and nothing changed by the other", "", BASE, ""],
  ])("%s", (_, first, second, both) => {
    expect(mergeLines(BASE, first, second)).toBe(both);
  });

  it("keeps an entry or a block of code of each side whole, also where they have lines alike", () => {
    const block = (name: string): string => text("", "```sh", name, "```");
    expect(mergeLines(BASE, BASE + block("first"), BASE + block("second"))).toBe(BASE + block("first") + block("second"));
    // Two files of one name, made on both sides.
    expect(mergeLines("", text("# Hosts", "", "- heron"), text("# Hosts", "", "- otter"))).toBe(text("# Hosts", "", "- heron", "# Hosts", "", "- otter"));
  });

  it("ends the text as either side does", () => {
    expect(mergeLines("- one", "- one\n- a", "- one\n- b")).toBe("- one\n- a\n- b");
    expect(mergeLines("- one", "- one\n- a", "- one\n- b\n")).toBe("- one\n- a\n- b\n");
  });

  it("does not compare what is too far apart", () => {
    const [a = "", b = ""] = ["a", "b"].map((name) => text(...Array.from({ length: 2_001 }, (_, index) => `${name} ${index}`)));
    expect(mergeLines(a, b, a)).toBeUndefined();
  });

  it("has every line either wrote and none that either removed, in each side's order, whatever they changed", () => {
    let seed = 7;
    const below = (limit: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * limit);
    };
    for (let round = 0; round < 2_000; round += 1) {
      const base = Array.from({ length: below(9) }, (_, index) => `base ${index}`);
      let count = 0;
      const changed = (name: string): string[] =>
        [...base, undefined].flatMap((line) => {
          const added = Array.from({ length: Math.max(0, below(6) - 3) }, () => `${name} ${(count += 1)}`);
          return line === undefined || below(4) === 0 ? added : [...added, line];
        });
      const [first, second] = [changed("first"), changed("second")];
      const merged = (mergeLines(text(...base), text(...first), text(...second)) ?? "").split("\n").slice(0, -1);

      const stays = (line: string): boolean => !base.includes(line) || (first.includes(line) && second.includes(line));
      expect(merged.toSorted()).toEqual([...new Set([...first, ...second])].filter(stays).toSorted());
      for (const side of [first, second]) expect(merged.filter((line) => side.includes(line))).toEqual(side.filter(stays));
    }
  });
});
