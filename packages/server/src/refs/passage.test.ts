import { describe, expect, it } from "vitest";

import { MAX_REF_PASSAGE_LENGTH } from "@pier/shared/protocol";

import { markdownRefs } from "./markdownRefs.ts";
import { passageText } from "./passage.ts";

/** The passage around each `T-7` of `content`. */
const passages = (content: string): (string | undefined)[] =>
  markdownRefs(content).filter(({ text }) => text === "T-7").map(({ passage }) => (passage === undefined ? undefined : passageText(content, passage)));

describe("the text around a reference", () => {
  it("is its whole paragraph, and none of the next", () => {
    expect(passages("# Log\n\nBefore.\n\nFirst line,\nthen **T-7** here,\nand a last line.\n\nAfter.")).toEqual(["First line,\nthen **T-7** here,\nand a last line."]);
    expect(passages("## 2. After T-7\n\nText.")).toEqual(["## 2. After T-7"]);
  });

  it("is one item of a list, with its mark and without its indent, not what is under it", () => {
    expect(passages("1. One\n2. Two, see T-7\n   on two lines\n   - deeper\n3. Three")).toEqual(["2. Two, see T-7\n   on two lines"]);
    expect(passages("- One\n    - [x] deeper T-7\n      goes on\n- Two")).toEqual(["- [x] deeper T-7\n  goes on"]);
    expect(passages("- One\n\n  Its second paragraph, T-7.\n")).toEqual(["Its second paragraph, T-7."]);
  });

  it("keeps a quote a quote, and drops a footnote's name", () => {
    expect(passages("> He said\n> T-7 first.\n\nNo.")).toEqual(["> He said\n> T-7 first."]);
    expect(passages("Word[^1].\n\n[^1]: Decided in T-7.")).toEqual(["Decided in T-7."]);
  });

  it("is a table's row under its header, wherever the table stands", () => {
    const table = "| Task | State |\n| --- | :-: |\n| T-6 | done |\n| T-7 | open |\n| T-8 | open |";
    expect(passages(`Text\n\n${table}\n\nAfter`)).toEqual(["| Task | State |\n| --- | :-: |\n| T-7 | open |"]);
    expect(passages("| T-7 | State |\n| --- | --- |\n| a | b |")).toEqual(["| T-7 | State |\n| --- | --- |"]);
    expect(passages("| T-7 | State |\n| --- | --- |")).toEqual(["| T-7 | State |\n| --- | --- |"]);
    expect(passages(`- Item\n\n${table.replace(/^/gm, "  ")}`)).toEqual(["| Task | State |\n| --- | :-: |\n| T-7 | open |"]);
    expect(passages(table.replace(/^/gm, "> "))).toEqual(["> | Task | State |\n> | --- | :-: |\n> | T-7 | open |"]);
  });

  it("brings the addresses its own links need, and no others", () => {
    const links = '[guide]: https://guide.example "The guide"\n[other]: https://other.example\n[guide]: https://second.example';
    expect(passages(`See T-7 and [the guide][Guide].\n\nThen [other].\n\n${links}`)).toEqual(['See T-7 and [the guide][Guide].\n\n[guide]: https://guide.example "The guide"']);
    expect(passages(`- One\n  - See T-7, [other]\n\n${links}`)).toEqual(["- See T-7, [other]\n\n[other]: https://other.example"]);
    expect(passages(`| [Guide] | b |\n| --- | --- |\n| [other] | c |\n| T-7 | d |\n\n${links}`)).toEqual(['| [Guide] | b |\n| --- | --- |\n| T-7 | d |\n\n[guide]: https://guide.example "The guide"']);
    expect(passages(`See T-7 and [the guide][guide].\n\n[guide]: https://guide.example/${"x".repeat(MAX_REF_PASSAGE_LENGTH)}`)).toEqual(["See T-7 and [the guide][guide]."]);
    // What was cut off needs none.
    const [cut = ""] = passages(`T-7 ${"some words here ".repeat(100)}[the guide][guide]\n\n${links}`);
    expect(cut).toMatch(/ …$/);
  });

  it("is cut around the reference when long, at a space or a clause, never inside a link or code", () => {
    const words = "some words here ".repeat(100);
    const [cut = ""] = passages(`- ${words}[a link](https://example.com/a) then T-7, ${words}`);
    expect(cut).toMatch(/^- …\w+ /);
    expect(cut).toMatch(/\w …$/);
    expect(cut).toContain("[a link](https://example.com/a) then T-7, some");
    expect(cut.length).toBeLessThanOrEqual(MAX_REF_PASSAGE_LENGTH + 4);

    const chinese = "这一段很长，没有空格。".repeat(100);
    const [short = ""] = passages(`${chinese}见 T-7。${chinese}`);
    expect(short).toMatch(/^…(?:这一段很长，)?没有空格。|^…这一段很长，/);
    expect(short).toMatch(/[，。]…$/);
    expect(short).toContain("见 T-7。");

    const quoted = `> ${"a quoted line of words\n> ".repeat(80)}T-7 ends it.`;
    const [quote = ""] = passages(quoted);
    expect(quote).toMatch(/^> …[a-z]/);
    expect(quote.split("\n").every((line) => line.startsWith("> "))).toBe(true);
    expect(quote).toContain("T-7 ends it.");
  });

  it("is left out where nothing near the reference may be cut, and for a row that is too long", () => {
    const code = `\`${"x".repeat(MAX_REF_PASSAGE_LENGTH)}\``;
    expect(passages(`${code}T-7${code}`)).toEqual([undefined]);
    expect(passages(`**${"bold words ".repeat(100)}T-7**`)).toEqual([undefined]);
    expect(passages(`| a | b |\n| - | - |\n| T-7 | ${"long ".repeat(200)} |`)).toEqual([undefined]);
  });

  it("finds the reference after any number of escapes, entities and quote marks before it", () => {
    for (const before of ["\\*a\\* &amp; ".repeat(120), "&amp; ".repeat(300), "T-70 &amp; ".repeat(200)]) {
      const [cut = ""] = passages(`${before}T-7 ${"end ".repeat(300)}`);
      expect(cut).toContain("T-7 end");
      expect(cut).toMatch(/^…(?:\\\*a\\\* |&amp; |T-70 )/);
    }
    const [quote = ""] = passages(`${"> >   words of a quote &amp;\n".repeat(200)}> > T-7 last.`);
    expect(quote).toContain("T-7 last.");
  });

  it("is left out of a long paragraph when an escape in the reference's own text hides where it is", () => {
    expect(passages(`T&#45;7 and T-7 ${"end ".repeat(300)}`)).toEqual([undefined, undefined]);
    // The first is no reference in the text, and the second none in the source.
    expect(passages(`T-7&#120; ${"end ".repeat(300)}T&#45;7`)).toEqual([undefined]);
    expect(passages("Short: T&#45;7.")).toEqual(["Short: T&#45;7."]);
  });

  it("is cut around each of many references in one long paragraph", () => {
    const all = passages("T-7 and `code` with &amp; T-7, ".repeat(300));
    expect(all).toHaveLength(600);
    expect(all.every((each) => each?.includes("T-7") === true && each.length <= MAX_REF_PASSAGE_LENGTH + 2)).toBe(true);
  });
});
