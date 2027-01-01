import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import { formatted, readsAlike, type Mark } from "./docFormat.ts";
import { parseDoc, type MdastNode } from "./passages.ts";

const MARKS = ["bold", "italic", "code"] as const;
/** With 1, every selection there can be is tried, in half a minute. This takes other ends for each beginning, in a second. */
const STEP = 11;
const bare = (marked: string) => marked.replaceAll("¦", "");

/** Presses each of `what` in turn on what stands between two `¦`. */
function press(marked: string, ...what: Mark[]): string {
  let text = marked;
  for (const each of what) {
    const [before = "", inside = "", after = ""] = text.split("¦");
    const plain = bare(text);
    const done = formatted(plain, { from: before.length, to: before.length + inside.length }, each);
    if (done === undefined) return `unchanged: ${before}¦${inside}¦${after}`;
    const now = done.changes.apply(Text.of(plain.split("\n"))).toString();
    text = `${now.slice(0, done.from)}¦${now.slice(done.from, done.to)}¦${now.slice(done.to)}`;
  }
  return text;
}

describe("Bold, italic and code on selected words", () => {
  it("go on and come off again", () => {
    expect(press("a ¦word, ¦b", "bold")).toBe("a **¦word¦**, b");
    for (const what of MARKS) expect(bare(press("a ¦word¦ b", what, what))).toBe("a word b");
    expect(press("a ¦word¦", "italic", "bold", "italic")).toBe("a **¦word¦**");
  });
  it("go by what is bold, not by the marks at both ends", () => {
    expect(press("¦**A** 和 **B**¦", "bold")).toBe("**¦A 和 B¦**");
    expect(press("¦**A** 和 **B**¦", "bold", "bold")).toBe("¦A 和 B¦");
    expect(press("¦**A 和 B**¦", "bold")).toBe("¦A 和 B¦");
    expect(press("¦*a* b *c*¦", "italic", "italic")).toBe("¦a b c¦");
    expect(press("¦`a` b `c`¦", "code", "code")).toBe("¦a b c¦");
  });
  it("leave the rest of what was bold, and become one with what touches it", () => {
    expect(press("**one ¦two¦**", "bold")).toBe("**one** ¦two¦");
    expect(press("**one ¦two¦ three**", "bold")).toBe("**one** ¦two¦ **three**");
    expect(press("**one ¦two¦ three**", "bold", "bold")).toBe("**one** **¦two¦** **three**");
    expect(press("**a**¦b¦", "bold")).toBe("**a¦b¦**");
  });
  it("reach across the end of other marks in pieces, and take code and links whole", () => {
    expect(press("**a ¦b** c¦", "italic")).toBe("**a *¦b*** *c¦*");
    expect(press("a ¦`b c¦ d`", "bold")).toBe("a **¦`b c d`¦**");
    expect(press("¦see [here](https://a.example/x)¦", "bold")).toBe("**¦see [here](https://a.example/x)¦**");
    expect(press("see [¦here](https://a.exa¦mple/x)", "bold")).toBe("see [**¦here¦**](https://a.example/x)");
    expect(press("¦a **b** c¦", "code")).toBe("`¦a b c¦`");
    expect(press("*a* **¦b**c¦ d", "italic")).toBe("*a* *¦**b**c¦* d");
    expect(press("see https://a.exa¦mple/x¦ now", "bold")).toBe("see **¦https://a.example/x¦** now");
  });
  it("put code around an address, and beside a link and a picture", () => {
    expect(press("¦curl https://a.example/x¦", "code")).toBe("`¦curl https://a.example/x¦`");
    expect(press("¦curl <https://a.example/x>¦", "code", "code")).toBe("¦curl https://a.example/x¦");
    expect(press("¦see [**here**](https://a.example/x) ![](b.png) now¦", "code")).toBe("`¦see` [`here`](https://a.example/x) ![](b.png) `now¦`");
  });
  it("are seen beside Chinese letters, where a mark before a bracket is not", () => {
    expect(press("看¦「甲」¦吧", "bold")).toBe("看「**¦甲¦**」吧");
    expect(press("看 ¦「甲」¦ 吧", "bold")).toBe("看 **¦「甲」¦** 吧");
  });
  it("go line by line and cell by cell, wherever a table stands", () => {
    expect(press("¦ | A | B |\n | --- | --- |\n | C | D |¦", "bold")).toBe(" | **¦A** | **B** |\n | --- | --- |\n | **C** | **D¦** |");
    expect(bare(press("¦ | A | B |\n | --- | --- |\n | C | D |¦", "bold", "bold"))).toBe(" | A | B |\n | --- | --- |\n | C | D |");
    expect(press("> ¦one\n> two\n>\n> | A |\n> | - |¦", "bold")).toBe("> **¦one**\n> **two**\n>\n> | **A¦** |\n> | - |");
    expect(press("- ¦one\n- [ ] two\n\n  ```\n  code\n  ```¦", "bold")).toBe("- **¦one**\n- [ ] **two¦**\n\n  ```\n  code\n  ```");
  });
  it("go on the rest when they cannot be on some of it", () => {
    expect(press("¦one\n\na `` ` `` b\n\ntwo\n\nthree¦", "code")).toBe("`¦one`\n\na `` ` `` b\n\n`two`\n\n`three¦`");
    expect(bare(press("¦one\n\na `` ` `` b\n\ntwo¦", "code", "code"))).toBe("one\n\na ` b\n\ntwo");
    expect(press("¦one [two https://a.example\n\nthree¦", "bold")).toBe("one [two https://a.example\n\n**¦three¦**");
  });
  it("change nothing that they cannot be on", () => {
    expect(press("```\n¦code¦\n```", "bold")).toMatch(/^unchanged/);
    expect(press("a ¦tick ` here¦", "code")).toMatch(/^unchanged/);
    expect(press("¦, ¦", "bold")).toMatch(/^unchanged/);
    // The parser finds this address too late to say where the words around it are.
    expect(press("¦one¦ [two https://a.example", "bold")).toMatch(/^unchanged/);
  });

  it("never change the words that are read, whatever is selected", () => {
    const words = (node: MdastNode): string => `${node.value ?? ""}${(node.children ?? []).map(words).join("")}${node.type === "paragraph" || node.type === "tableCell" ? "/" : ""}`;
    const broken: string[] = [];
    let done = 0;
    for (const text of [
      "a **b *c* d** e", "*a* **b**c ***d***", "`a` b `` c`d ``", "a [b **c**](https://a.example/x_y) d", "~~a **b~~ c** d", "__a__ _b c_ d", "看「**甲**」乙，丙", "a\\*b *c*", "**a\nb** c\nd",
      "# a **b**\n\n> c *d\n> e* f", " | a | **b** c |\n | --- | --- |\n | `d` | e\\|f |", "- [ ] a *b*\n  1. **c**", "a ![b](c.png) d <b>e</b> &amp; f",
    ]) {
      for (let from = 0; from < text.length; from++) for (let to = from + 1; to <= text.length; to += STEP) for (const what of MARKS) {
        const once = formatted(text, { from, to }, what);
        const at = `${what}: ${text.slice(0, from)}¦${text.slice(from, to)}¦${text.slice(to)}`;
        if (once === undefined) {
          // Only what is not read, and code beside a mark or a letter, is left as it is.
          if (what !== "code" && !/[[\\&~]/.test(text) && /\p{L}/u.test(text.slice(from, to))) broken.push(`${at} is left`);
          continue;
        }
        done += 1;
        const now = once.changes.apply(Text.of(text.split("\n"))).toString();
        const again = formatted(now, once, what);
        const back = again?.changes.apply(Text.of(now.split("\n"))).toString();
        if (words(parseDoc(now)) !== words(parseDoc(text)) || (back === undefined ? !/[`*]/.test(now.slice(once.from, once.to)) : words(parseDoc(back)) !== words(parseDoc(text)))) broken.push(`${at} → ${now} → ${back}`);
      }
    }
    expect(broken.slice(0, 8)).toEqual([]);
    expect(done).toBeGreaterThan(500);
  }, 30_000);
});

describe("What reads alike", () => {
  it("has the same words, whatever they are marked as", () => {
    expect(readsAlike("a b", "**a** [b]()")).toBe(true);
    expect(readsAlike("**a b** c", "**a [b** c]()")).toBe(false);
  });
});
