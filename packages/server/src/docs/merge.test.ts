import { describe, expect, it } from "vitest";

import { splitBlocks } from "./blocks.ts";
import { mergeDoc, type MergeInput } from "./merge.ts";

const BASE = "# Plan\n\nShip on Monday.\n\nTests first.\n\n- one\n- two\n- three\n";

/** Merges with every block of `theirs` last written by `owner`, unless `authors` says otherwise. */
const merge = (theirs: string, yours: string, options: Partial<MergeInput> & { authors?: string[] } = {}) =>
  mergeDoc({
    base: BASE,
    theirs,
    yours,
    theirAuthorIds: options.authors ?? splitBlocks(theirs).map(() => "owner"),
    ...options,
  });

const merged = (result: ReturnType<typeof mergeDoc>) => {
  if (result.outcome !== "merged") throw new Error(`expected a merge, got ${JSON.stringify(result)}`);
  return result.content;
};

/** Choices for two conflicts with the same text, "new" against "mine", at base blocks 0 and 2. */
const choose = (first: "theirs" | "yours", second: "theirs" | "yours") => [
  { theirs: "new", yours: "mine", base_block: 0, take: first },
  { theirs: "new", yours: "mine", base_block: 2, take: second },
];

/** A choice for the conflict between Friday and Tuesday. */
const pick = (take: "theirs" | "yours") => [{ theirs: "Ship on Friday.", yours: "Ship on Tuesday.", base_block: 1, take }];

describe("merging a whole-Doc submission", () => {
  it("takes from each side the blocks only that side changed", () => {
    const theirs = BASE.replace("Monday", "Friday");
    const yours = BASE.replace("Tests first.", "Tests and docs first.").replace("- two\n", "- two, done\n");

    expect(merged(merge(theirs, yours))).toBe(
      "# Plan\n\nShip on Friday.\n\nTests and docs first.\n\n- one\n- two, done\n- three\n",
    );
  });

  it("keeps a block one side removed when the other left it alone, and drops it otherwise", () => {
    const theirs = BASE.replace("Tests first.\n\n", "");
    expect(merged(merge(theirs, BASE.replace("- three\n", "")))).toBe("# Plan\n\nShip on Monday.\n\n- one\n- two\n");
    expect(merged(merge(BASE, BASE.replace("Ship on Monday.\n\n", "")))).toBe("# Plan\n\nTests first.\n\n- one\n- two\n- three\n");
  });

  it("refuses where both changed the same block differently, showing all three", () => {
    const result = merge(BASE.replace("Monday", "Friday"), BASE.replace("Monday", "Tuesday").replace("one", "uno"));

    expect(result).toEqual({
      outcome: "conflict",
      conflicts: [{ base: "Ship on Monday.", theirs: "Ship on Friday.", theirAuthorIds: ["owner"], yours: "Ship on Tuesday.", baseBlock: 1 }],
    });
    // A change one side made and the other removed is a conflict too.
    expect(merge(BASE.replace("Tests first.\n\n", ""), BASE.replace("Tests first.", "Tests last.")).outcome).toBe("conflict");
  });

  it("settles a conflict as the writer chose, keeping the rest of both sides, and refuses one no choice names", async () => {
    const theirs = BASE.replace("Monday", "Friday").replace("- one", "- uno");
    const yours = BASE.replace("Monday", "Tuesday").replace("- three", "- 3");

    expect(merged(merge(theirs, yours, { resolutions: pick("yours") }))).toBe(theirs.replace("Friday", "Tuesday").replace("- three", "- 3"));
    expect(merged(merge(theirs, yours, { resolutions: pick("theirs") }))).toBe(theirs.replace("- three", "- 3"));
    // A choice made about other text settles nothing here.
    expect(merge(theirs.replace("Friday", "Sunday"), yours, { resolutions: pick("yours") }).outcome).toBe("conflict");
  });

  it("settles two conflicts with the same text each as chosen", () => {
    const base = "old\n\n# Middle\n\nold\n";
    const both = (side: string) => base.replaceAll("old", side);
    const run = (resolutions: MergeInput["resolutions"]) =>
      mergeDoc({ base, theirs: both("new"), yours: both("mine"), theirAuthorIds: splitBlocks(both("new")).map(() => "owner"), resolutions });

    expect(merged(run(choose("theirs", "yours")))).toBe("new\n\n# Middle\n\nmine\n");
    expect(merged(run(choose("yours", "theirs")))).toBe("mine\n\n# Middle\n\nnew\n");
    // A choice for the second alone leaves the first refused.
    expect(run([{ theirs: "new", yours: "mine", base_block: 2, take: "yours" }]).outcome).toBe("conflict");
    // When another writer settles the first meanwhile, the second keeps its own choice, not the first's.
    const settledFirst = mergeDoc({
      base,
      theirs: "mine\n\n# Middle\n\nnew\n",
      yours: both("mine"),
      theirAuthorIds: ["owner", "owner", "owner"],
      resolutions: choose("theirs", "yours"),
    });
    expect(merged(settledFirst)).toBe("mine\n\n# Middle\n\nmine\n");
  });

  it("takes a change both made alike once, and keeps both sides' additions at one place, theirs first", () => {
    const theirs = BASE.replace("- three\n", "- three\n- four\n").replace("Monday", "Friday");
    const yours = BASE.replace("- three\n", "- three\n- 4b\n").replace("Monday", "Friday");

    expect(merged(merge(theirs, yours))).toBe("# Plan\n\nShip on Friday.\n\nTests first.\n\n- one\n- two\n- three\n- four\n- 4b\n");
  });

  it("does not take one block for two whose texts read the same when joined", () => {
    expect(merge("a,b\n", "a\n\nb\n", { base: "old\n" }).outcome).toBe("conflict");
    expect(merge("a\n\nb\n", "a,b\n", { base: "old\n" }).outcome).toBe("conflict");
  });

  it("keeps what came between two unchanged blocks from the side that changed it", () => {
    const loose = BASE.replace("- one\n- two\n", "- one\n\n- two\n");

    expect(merged(merge(loose, BASE))).toBe(loose);
    expect(merged(merge(loose, BASE.replace("Monday", "Friday")))).toBe(loose.replace("Monday", "Friday"));
    expect(merged(merge(BASE.replace("Monday", "Friday"), loose))).toBe(loose.replace("Monday", "Friday"));
    // Both changed the same blocks alike, and one side also what came between them.
    const changed = BASE.replace("- one\n- two\n", "- ONE\n- TWO\n");
    const changedLoose = BASE.replace("- one\n- two\n", "- ONE\n\n- TWO\n");
    expect(merged(merge(changed, changedLoose))).toBe(changedLoose);
    expect(merged(merge(changedLoose, changed))).toBe(changedLoose);
  });

  it("keeps what one side changed after a block whose text the other changed", () => {
    const base = "- a\n- b\n";
    const both = (theirs: string, yours: string) => merged(merge(theirs, yours, { base }));

    expect(both("- A\n- b\n", "- a\n\n- b\n")).toBe("- A\n\n- b\n");
    expect(both("- a\n\n- b\n", "- A\n- b\n")).toBe("- A\n\n- b\n");
    // Changed on one side only, nothing is taken from the other.
    expect(both("- A\n- b\n", base)).toBe("- A\n- b\n");
    expect(both(base, "- A\n\n- b\n")).toBe("- A\n\n- b\n");
  });

  it("keeps two tables added at one place apart", () => {
    const [base, table] = ["Intro.\n", "\n| --- |\n"];

    expect(merged(merge(`Intro.\n\n| a |${table}| 1 |\n`, `Intro.\n\n| b |${table}| 2 |\n`, { base }))).toBe("Intro.\n\n| a |\n| --- |\n| 1 |\n\n| b |\n| --- |\n| 2 |\n");
  });

  it("puts a blank line between a list item and a paragraph that were never next to each other", () => {
    const theirs = BASE.replace("Tests first.\n\n", "Tests first.\n\nNew note.\n\n");
    const yours = BASE.replace("- three\n", "- three\n\nAfter the list.\n");

    expect(merged(merge(theirs, yours))).toBe(
      "# Plan\n\nShip on Monday.\n\nTests first.\n\nNew note.\n\n- one\n- two\n- three\n\nAfter the list.\n",
    );
    // A fenced block with blank lines inside is one block, copied as written.
    const fence = "```\na\n\n\nb\n```";
    expect(merged(merge(BASE, `${BASE}\n${fence}\n`))).toBe(`${BASE}\n${fence}\n`);
  });

  it("returns their text as it is when the submission changed nothing", () => {
    const theirs = BASE.replace("Monday", "Friday");
    expect(merged(merge(theirs, BASE))).toBe(theirs);
    // Down to how it ends, when the last block is gone.
    const shorter = "# Plan\n\nShip on Monday.\n\nTests first.\n\n- one\n- two\n- two\n";
    expect(mergeDoc({ base: `${shorter}\n- two\n`, theirs: shorter, yours: `${shorter}\n- two\n`, theirAuthorIds: [] })).toMatchObject({
      content: shorter,
    });
  });
});

describe("an agent's submission", () => {
  // "# Plan" and "Ship on Monday." are the owner's; the rest the agent's own.
  const authors = ["owner", "owner", "agent", "agent", "agent", "agent"];
  const guard = { submitterId: "agent", keepOthers: false };

  it("is refused where it changes or removes what someone else wrote last, and nowhere else", () => {
    const removed = BASE.replace("Ship on Monday.\n\n", "");
    expect(merge(BASE, removed, { authors, guard })).toEqual({
      outcome: "overwrites",
      overwrites: [{ text: "Ship on Monday.", authorIds: ["owner"], yours: "" }],
    });
    const yours = BASE.replace("# Plan", "# The plan").replace("Tests first.", "Tests last.");
    expect(merge(BASE, yours, { authors, guard })).toEqual({
      outcome: "overwrites",
      overwrites: [{ text: "# Plan", authorIds: ["owner"], yours: "# The plan" }],
    });
    // Its own blocks and new text are its to change.
    const own = BASE.replace("Tests first.", "Tests last.") + "\nA new paragraph.\n";
    expect(merged(merge(BASE, own, { authors, guard }))).toBe(own);
  });

  it("with keep_others leaves those blocks as they are and applies the rest", () => {
    const yours = BASE.replace("Monday", "Tuesday").replace("Tests first.", "Tests last.");
    const result = merge(BASE, yours, { authors, guard: { ...guard, keepOthers: true } });

    expect(result).toEqual({
      outcome: "merged",
      content: BASE.replace("Tests first.", "Tests last."),
      kept: [{ text: "Ship on Monday.", authorIds: ["owner"], yours: "Ship on Tuesday." }],
    });
    // A block rewritten as two: the other's stays, and what the agent added goes in after it.
    const split = BASE.replace("Ship on Monday.", "Ship on Tuesday.\n\nThen tell everyone.");
    expect(merged(merge(BASE, split, { authors, guard: { ...guard, keepOthers: true } }))).toBe(
      BASE.replace("Ship on Monday.", "Ship on Monday.\n\nThen tell everyone."),
    );
  });

  it("may not settle a conflict with its own text over what someone else wrote", () => {
    const theirs = BASE.replace("Monday", "Friday");
    const result = merge(theirs, BASE.replace("Monday", "Tuesday"), {
      authors,
      guard,
      resolutions: [{ theirs: "Ship on Friday.", yours: "Ship on Tuesday.", base_block: 1, take: "yours" }],
    });
    expect(result).toEqual({ outcome: "overwrites", overwrites: [{ text: "Ship on Friday.", authorIds: ["owner"], yours: "Ship on Tuesday." }] });
  });

  it("is not held back by others' changes it did not touch", () => {
    const theirs = BASE.replace("Monday", "Friday");
    const result = merge(theirs, BASE.replace("- one", "- uno"), { authors, guard });
    expect(merged(result)).toBe(theirs.replace("- one", "- uno"));
  });
});

const conflicts = (theirs: string, yours: string) => {
  const result = merge(theirs, yours, { ask: true });
  return result.outcome === "conflict" ? result.conflicts.map((conflict) => [conflict.theirs, conflict.yours, conflict.baseBlock]) : result.outcome;
};

describe("a merge that is to ask", () => {
  it("leaves each place the submission changed to the writer, and takes what only others changed", () => {
    const theirs = BASE.replace("Ship on Monday.", "Ship on Friday.");
    expect(conflicts(theirs, BASE)).toBe("merged");
    expect(conflicts(theirs, theirs)).toBe("merged");
    expect(conflicts(theirs, BASE.replace("- three", "- drei"))).toEqual([["- three", "- drei", 5]]);
    // Both put something in: it would keep both by itself.
    expect(conflicts(BASE.replace("Tests first.", "One.\n\nTests first."), BASE.replace("Tests first.", "Two.\n\nTests first."))).toEqual([["One.", "Two.", 2]]);
  });

  it("takes changes next to each other as one place, where the same words may stand on both sides", () => {
    const theirs = BASE.replace("Ship on Monday.", "Ship on Friday.\n\nMine.");
    const yours = BASE.replace("Ship on Monday.", "Ship on Monday.\n\nMine.");
    expect(conflicts(theirs, yours)).toEqual([["Ship on Friday.\n\nMine.", "Ship on Monday.\n\nMine.", 1]]);
    const choice = { theirs: "Ship on Friday.\n\nMine.", yours: "Ship on Monday.\n\nMine.", base_block: 1, take: "yours" as const };
    expect(merged(merge(theirs, yours, { ask: true, resolutions: [choice] }))).toBe(yours);
  });
});
