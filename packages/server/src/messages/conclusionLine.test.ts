import { describe, expect, it } from "vitest";

import { textWidth } from "@pier/shared/protocol";

import { conclusionLine } from "./conclusionLine.ts";

const line = (content: string) => conclusionLine(content).line;

describe("a message's conclusion (T-1666)", () => {
  it("is what follows its TL;DR, in full, and nothing under it", () => {
    expect(conclusionLine("TL;DR: Ship it on Friday.\n\n- The build is green.")).toEqual({ line: "Ship it on Friday.", whole: false });
    expect(conclusionLine("**TL;DR：** 周五发。")).toEqual({ line: "周五发。", whole: true });
    expect(conclusionLine("**TL;DR: Ship it.**\n\nMore.")).toEqual({ line: "Ship it.", whole: false });
    // Longer than the sentences of a message without one may be, as its writer meant it to be read.
    const long = "这一句说了一件要紧的事，也说了为什么。".repeat(12);
    expect([textWidth(long) > 300, line(`TL;DR: ${long}\n\nMore.`)]).toEqual([true, long]);
    expect(textWidth(line(`TL;DR: ${long.repeat(5)}`))).toBeLessThanOrEqual(1_000);
  });

  it("is otherwise the whole sentences its first paragraph opens with", () => {
    expect(conclusionLine("It is ready. Ask me anything.")).toEqual({ line: "It is ready. Ask me anything.", whole: true });
    expect(conclusionLine("It is ready.\n\nMore of it.")).toEqual({ line: "It is ready.", whole: false });
    expect(line("Two things:\n- one\n- two")).toBe("Two things:");
    expect(line("The first line\n**goes on** here.")).toBe("The first line\n**goes on** here.");
    const sentence = "这一句说了一件要紧的事，也说了为什么。";
    const cut = line(sentence.repeat(20));
    expect(cut).toBe(sentence.repeat(cut.length / sentence.length));
    expect(textWidth(cut)).toBeLessThanOrEqual(300);
    expect(textWidth(cut) + textWidth(sentence)).toBeGreaterThan(300);
  });

  it("is not cut inside code, a link or bold", () => {
    const filler = "word ".repeat(56);
    const spans = ["`a. b. c. d. e. f. g. h.`", "``a. b. has a `c. d.` in. it``", "[see. this. page. and. that.](https://example.com/a)", "[this. one. too.](https://example.com/a_(b))", "(all. of. this. is. an aside.)"];
    for (const mark of ["**", "__", "~~", "*", "_"]) spans.push(`${mark}all. of. this. is. one thing${mark}`);
    for (const kept of spans) {
      const text = `Start here. ${filler}${kept} and the rest of it goes on. ${filler}`;
      expect(line(text), kept).toBe("Start here.");
      expect(line(`${filler}${kept} and the rest goes on for a while. ${filler}`), kept).toBe(`${filler}${kept} and the rest goes on for a while.`);
    }
    expect(line(`**It is ready.** ${filler}${filler}.`)).toBe("**It is ready.**");
    // A mark with no partner, or inside a name, opens nothing.
    for (const odd of ["Use ` with care.", "2 * 3 is 6.", "Read snake__case_name.", "**Not closed.", "A smile :(."]) {
      expect(line(`${odd} ${filler}${filler}.`), odd).toBe(odd);
    }
  });

  it("cuts a sentence that never ends between words, and says so", () => {
    const cut = line("word ".repeat(300));
    expect([cut.endsWith("word…"), textWidth(cut) <= 601]).toEqual([true, true]);
    // Nowhere to cut it: as plain text then, like any one-line preview.
    expect(line(`[${"label ".repeat(200)}](https://example.com)`)).toMatch(/^label label .*…$/);
  });

  it("says when there is more to see than the line", () => {
    expect(conclusionLine("Here it is.\n\n![before](/api/attachments/1/a.png)")).toEqual({ line: "Here it is.", whole: false });
    expect(conclusionLine("> Is it ready?\n\nIt is.")).toEqual({ line: "It is.", whole: false });
    expect(conclusionLine("It is.", true).whole).toBe(false);
  });

  it("falls back to plain text for a message that opens with no words", () => {
    expect(conclusionLine("![](/api/attachments/1/screen%20shot.png)")).toEqual({ line: "screen shot.png", whole: false });
    expect(line("```ts\nconst x = 1;\n```")).toBe("const x = 1;");
    expect(line("| a | b |\n| --- | --- |\n| 1 | 2 |")).toBe("a b 1 2");
    expect(line("---")).toBe("");
  });
});
