import { describe, expect, it } from "vitest";

import { mergeDocs, textStart } from "@pier/shared/protocol";

import { applyChanges, changesBetween, cutDoc, layIn } from "./theirChanges.ts";

/** `[` and `]` are the ends of the selection, `|` the cursor. */
function read(text: string) {
  const from = text.search(/[[|]/);
  const plain = text.replace(/[[|]/, "");
  const to = plain.indexOf("]");
  return { text: plain.replace("]", ""), selection: { from, to: to === -1 ? from : to } };
}

/** The text after others' changes came in, with the cursor or the selection in it; undefined when they wait. */
function lay(base: string, theirs: string, marked: string): string | undefined {
  const { text, selection } = read(marked);
  const laid = layIn(base, theirs, text, selection);
  if (laid === undefined) return undefined;
  expect(applyChanges(text, laid.changes)).toBe(laid.text);
  const [from, to] = [selection.from + laid.shift, selection.to + laid.shift];
  expect(laid.text.slice(from, to)).toBe(text.slice(selection.from, selection.to));
  return from === to ? `${laid.text.slice(0, from)}|${laid.text.slice(from)}` : `${laid.text.slice(0, from)}[${laid.text.slice(from, to)}]${laid.text.slice(to)}`;
}

const DOC = "Up\n\nAsk?\n\nDown\n";
const ANSWERED = "Up\n\nAsk?\n\n> **b**: yes\n\nDown\n";

describe("what others saved, laid into a text being written", () => {
  it("puts an answer above the line being written, wherever the cursor is", () => {
    expect(lay(DOC, ANSWERED, "Up\n\nAsk?\n\nNext|\n\nDown\n")).toBe("Up\n\nAsk?\n\n> **b**: yes\n\nNext|\n\nDown\n");
    expect(lay(DOC, ANSWERED, "Up\n\nAsk?|\n\nDown\n")).toBe("Up\n\nAsk?|\n\n> **b**: yes\n\nDown\n");
    expect(lay(DOC, ANSWERED, "Up\n\nAsk?\n\n|Down\n")).toBe("Up\n\nAsk?\n\n> **b**: yes\n\n|Down\n");
    expect(lay("Down\n", "New\n\nDown\n", "|Down\n")).toBe("New\n\n|Down\n");
    expect(lay(DOC, ANSWERED, "Up\n\nAsk?\n\nDo mine|wn\n")).toBe("Up\n\nAsk?\n\n> **b**: yes\n\nDo mine|wn\n");
  });

  it("keeps the empty line the cursor is in, and the cursor in it", () => {
    expect(lay(DOC, ANSWERED, "Up\n\nAsk?\n\n|\n\nDown\n")).toBe("Up\n\nAsk?\n\n> **b**: yes\n\n|\n\nDown\n");
    expect(lay("Up\n\nAsk?", "Up\n\nAsk?\n\n> **b**: yes", "Up\n\nAsk?\n\n|")).toBe("Up\n\nAsk?\n\n> **b**: yes\n\n|");
    expect(lay(DOC, DOC.replace("Up", "Above"), "Up\n\nAsk?\n\n|\n\nDown\n")).toBe("Above\n\nAsk?\n\n|\n\nDown\n");
    expect(lay("- a\n- b\n", "- a\n- new\n- b\n", "- a\n- |\n- b\n")).toBe("- a\n- new\n- |\n- b\n");
  });

  it("keeps an empty line only when the writer made it", () => {
    // They tightened the list: the cursor stood in a blank line that was theirs to take away (T-1726:16).
    expect(lay("- A\n\n- B", "- A\n- B", "- A\n|\n- B")).toBe("- A|\n- B");
    expect(lay("Ask", "Ask\n\nYes", "Ask\n\nYes\n\n|")).toBe("Ask\n\nYes\n\n|");
    // A space just typed belongs to its line, and what is new goes below that.
    expect(lay(DOC, ANSWERED, "Up\n\nAsk? |\n\nDown\n")).toBe("Up\n\nAsk? |\n\n> **b**: yes\n\nDown\n");
    expect(lay("Ask?", "Ask?\n\nYes", "Ask? |")).toBe("Ask? |\n\nYes");
    expect(lay("Ask?", "Ask them?", "Ask? |")).toBeUndefined();
  });

  it("moves a selection with its words, and takes new text right after them", () => {
    const above = "New.\n\n".repeat(12);
    expect(lay(DOC, above + DOC, "Up\n\nA[sk]?\n\nDown\n")).toBe(`${above}Up\n\nA[sk]?\n\nDown\n`);
    expect(lay(DOC, ANSWERED, "Up\n\n[Ask?]\n\nDown\n")).toBe("Up\n\n[Ask?]\n\n> **b**: yes\n\nDown\n");
  });

  it("waits while they changed the block the cursor is in, or anything in the selection or the blocks at its ends", () => {
    const changed = DOC.replace("Ask?", "Ask them?");
    for (const yours of ["Up\n\nAs|k?\n\nDown\n", "U[p\n\nAsk?\n\nDo]wn\n", "U[p\n\nAs]k?\n\nDown\n"]) expect(lay(DOC, changed, yours)).toBeUndefined();
    // New text between the selected blocks would be selected too.
    expect(lay(DOC, ANSWERED, "Up\n\nAs[k?\n\nDo]wn\n")).toBeUndefined();
    expect(lay(DOC, changed, "U|p\n\nAsk?\n\nDown\n")).toBe("U|p\n\nAsk them?\n\nDown\n");
  });

  it("waits when they add to either end of the block the cursor is in", () => {
    for (const theirs of ["Ask?\n\nDown", "New Ask\n\nDown", "- Ask\n\nDown"]) for (const yours of ["As|k\n\nDown", "|Ask\n\nDown", "Ask|\n\nDown"]) expect(lay("Ask\n\nDown", theirs, yours)).toBeUndefined();
    expect(lay("Ask\n\nDown", "Ask\n\nDown more", "Ask|\n\nDown")).toBe("Ask|\n\nDown more");
  });

  it("waits with all of it when one place was changed by both", () => {
    const theirs = `New.\n\n${DOC.replace("Down", "Downward")}`;
    expect(lay(DOC, theirs, "Up|\n\nAsk?\n\nDown here\n")).toBeUndefined();
  });

  it("is their text when nothing here was changed", () => {
    expect(layIn(DOC, ANSWERED, DOC, { from: 1, to: 1 })?.text).toBe(ANSWERED);
  });

  it("takes apart and puts together any two texts, and never shows more or less than the merge says", () => {
    const parts = ["a", "b", "a, b", "- c", "- d", "> e", "# f", "| x | y |\n|---|---|\n| 1 | 2 |", "```\ng\n\nh\n```", "1. i"];
    let seed = 7;
    const pick = (n: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return Math.floor((seed / 2_147_483_647) * n);
    };
    const part = () => parts[pick(parts.length)]!;
    const write = () => Array.from({ length: 2 + pick(6) }, part).join(pick(3) ? "\n\n" : "\n") + (pick(2) ? "\n" : "");
    const change = (text: string) => {
      const blocks = text.split("\n\n");
      const at = pick(blocks.length);
      return [...blocks.slice(0, at), ...(pick(3) ? [part()] : []), ...blocks.slice(at + pick(2))].join("\n\n") + (pick(4) ? "" : "\n\n");
    };
    let laidIn = 0;
    for (let round = 0; round < 700; round += 1) {
      const base = write();
      const theirs = change(base);
      const plain = pick(4) ? change(base) : base;
      const merged = mergeDocs({ base: cutDoc(base), theirs: cutDoc(theirs), yours: cutDoc(plain), theirAuthorIds: [] });
      if (merged.outcome === "merged") expect(applyChanges(plain, changesBetween(cutDoc(plain), cutDoc(merged.content)))).toBe(merged.content);

      // The writer pressed Enter between two paragraphs, and is on the empty line that made; or did not, and is anywhere.
      const after = cutDoc(plain).blocks.filter((block, index, all) => block.after === "\n\n" && block.kind === "block" && all[index + 1]?.kind === "block");
      const above = pick(2) ? after[pick(after.length || 1)] : undefined;
      const end = above === undefined ? 0 : textStart(above) + above.text.length;
      const at = above === undefined ? pick(plain.length + 1) : end + 2;
      const yours = above === undefined ? plain : `${plain.slice(0, end)}\n\n${plain.slice(end)}`;
      const laid = layIn(base, theirs, yours, { from: at, to: at });
      if (merged.outcome !== "merged") {
        expect(laid).toBeUndefined();
        continue;
      }
      if (laid === undefined) continue;
      laidIn += 1;
      expect(applyChanges(yours, laid.changes)).toBe(laid.text);
      const now = at + laid.shift;
      const block = cutDoc(yours).blocks.find((each) => textStart(each) <= at && at <= textStart(each) + each.text.length);
      // To the letter what the merge says, but for that line, or for blank lines `change` made where the cursor is.
      if (above === undefined) {
        if (block !== undefined || plain === base) expect(laid.text).toBe(merged.content);
        else expect(cutDoc(laid.text).blocks.map((each) => each.text)).toEqual(cutDoc(merged.content).blocks.map((each) => each.text));
      } else {
        expect(laid.text.slice(now - 2, now)).toBe("\n\n");
        const below = cutDoc(plain).blocks.find((each) => textStart(each) > end);
        if (base.includes(`${above.text}\n\n${below?.text}`)) expect(laid.text.slice(0, now - 2) + laid.text.slice(now)).toBe(merged.content);
        else {
          // `change` had already set the blank line here, which is the writer's then, as what they make of it is.
          const [left, right] = [laid.text.slice(0, now).trimEnd(), laid.text.slice(now).trimStart()];
          const rest = merged.content.length - right.length;
          expect([merged.content.slice(0, left.length), merged.content.slice(rest)]).toEqual([left, right]);
          expect(merged.content.slice(left.length, rest).trim()).toBe("");
        }
      }
      if (plain === base && above === undefined) expect(laid.text).toBe(theirs);
      if (block !== undefined) expect(cutDoc(laid.text).blocks.map((each) => [textStart(each), each.text])).toContainEqual([textStart(block) + laid.shift, block.text]);
    }
    expect(laidIn).toBeGreaterThan(250);
  }, 30_000);
});
