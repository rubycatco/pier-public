import { describe, expect, it } from "vitest";

import { MAX_DOC_COMMENT_LENGTH } from "@pier/shared/protocol";

import { checkQuote } from "./docPage.ts";
import { parseDoc } from "@pier/editor/passages";
import { extractDocOutline } from "./toc.ts";

describe("Doc selections in Markdown source coordinates", () => {
  it("keeps partial words inside formatted runs, skipping destinations even when their text matches a later word", () => {
    const content = "See [here](https://example.org/here) and **here** in `code`.";
    const { text } = extractDocOutline(content);
    const block = { start: 0, end: content.length };
    const start = text.offset(block, "See he", "start")!;
    const end = text.offset(block, "See here and her", "end")!;
    const quote = content.slice(start, end);
    expect(quote).toBe("ere](https://example.org/here) and **her");
    expect(text.excerpt(start, quote)).toBe("ere and her");
    expect(text.offset(block, "See here and here in co", "end")).toBe(content.indexOf("code") + 2);
    expect(text.offset(block, "Unexpected text", "start")).toBeUndefined();
  });

  it("uses the selected block, even when the rendered selection occurs verbatim somewhere else", () => {
    const content = "See this note.\n\nSee **this** note.";
    const { text } = extractDocOutline(content);
    const block = { start: content.lastIndexOf("See"), end: content.length };
    const start = text.offset(block, "S", "start")!;
    const end = text.offset(block, "See this note.", "end")!;
    expect(content.slice(start, end)).toBe("See **this** note.");
    expect(text.excerpt(start, content.slice(start, end))).toBe("See this note.");
    expect(text.excerpt(start, "A quote from a different version")).toBe("A quote from a different version");
  });

  it("keeps UTF-16 offsets through escapes, entities, soft breaks and quoted continuation lines", () => {
    const content = "> A &amp; 👋\\*\r\n> B\r\n> C";
    const { text } = extractDocOutline(content);
    const block = { start: 2, end: content.length };
    const start = text.offset(block, "A &", "start")!;
    const end = text.offset(block, "A & 👋* B", "end")!;
    expect(content.slice(start, end)).toBe("&amp; 👋\\*\r\n> B");
    expect(text.excerpt(start, content.slice(start, end))).toBe("& 👋* B");
    expect(text.offset(block, "A & 👋*", "start")).toBe(content.indexOf("\\*"));
    expect(text.offset(block, "A &", "end")).toBe(content.indexOf(";") + 1);
    const plain = "one\r\ntwo";
    expect(extractDocOutline(plain).text.offset({ start: 0, end: plain.length }, "one t", "start")).toBe(5);
  });

  it("keeps a code fence's language out of the quote and preserves line breaks inside code", () => {
    const content = "```js\njs + 1\n  + 2\n```";
    const { text } = extractDocOutline(content);
    expect(text.offset({ start: 0, end: content.length }, "j", "start")).toBe(content.lastIndexOf("js"));
    expect(text.excerpt(content.lastIndexOf("js"), "js + 1\n  + 2")).toBe("js + 1\n  + 2");
  });

  it("preserves hard breaks, nested list items and table rows, without copying Markdown separators", () => {
    const content = "one  \ntwo\n\n- [x] three\n  - four\n\n| A | B |\n| --- | --- |\n| five | six |";
    const { text } = extractDocOutline(content);
    expect(text.excerpt(0, content)).toBe("one\ntwo\nthree\nfour\nA\tB\nfive\tsix");
    expect(text.excerpt(content.indexOf("B"), "B |\n| --- | --- |\n| fi")).toBe("B\nfi");
  });

  it("rechecks the server's length and uniqueness constraints after an edit", () => {
    const quote = "A\n\n- B";
    expect(checkQuote(quote, quote).ok).toBe(true);
    expect(checkQuote(quote, quote.repeat(2)).ok).toBe(false);
    expect(checkQuote(quote, "A\n\n- C").ok).toBe(false);
    const long = "x".repeat(MAX_DOC_COMMENT_LENGTH + 1);
    expect(checkQuote(long, long).ok).toBe(false);
  });

  it("goes on after the words of a table cell, and between the bars of an empty one", () => {
    const content = "Before\n\n| Item | Who | Notes |\r\n| --- | --- | --- |\r\n| Sync | | A \\| b |\r\n|One||  |\r\nTwo | Ada | x";
    const root = parseDoc(content);
    const { text } = extractDocOutline(content, root);
    const marked = root.children!.find(({ type }) => type === "table")!.children!.map((row) => row.children!.map((cell) => {
      const at = text.cellEnd(cell.position!.start!.offset!);
      return `${content.slice(content.lastIndexOf("\n", at - 1) + 1, at)}^`;
    }));
    expect(marked).toEqual([
      ["| Item^", "| Item | Who^", "| Item | Who | Notes^"],
      ["| Sync^", "| Sync |^", "| Sync | | A \\| b^"],
      ["|One^", "|One|^", "|One|| ^"],
      ["Two^", "Two | Ada^", "Two | Ada | x^"],
    ]);
  });
});
