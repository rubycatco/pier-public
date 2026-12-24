import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RefParts, RefStub } from "./RefStub.tsx";

const html = (text: string, viewer?: string) => renderToStaticMarkup(createElement(RefParts, { text, viewer }));
/** What is copied: every word, seen or not. */
const copied = (markup: string) => markup.replace(/<[^>]+>/g, "");
/** What is read on the page: words drawn at no size are left out. */
const seen = (markup: string) => copied(markup.replace(/<span class="text-\[0px\]">.*?<\/span>/g, ""));

describe("RefParts (T-1755)", () => {
  it("copies as it was written, whatever it shows", () => {
    for (const text of ["T-42", "T-42:5", "D-12", "D-12 §4「Before the release」", "D-7§13", "#dev", "#dev:12", "#a-channel-with-a-long-name:1234:12", "dm:alice+bob:7", "dm:alice+bob:7:2", "dm:a-name-as-long-as-they-come+bob:1234", "dm:bob+someone-with-a-long-name:1234"]) {
      expect(copied(html(text, "bob"))).toBe(text);
    }
  });

  it("names the other one of a direct conversation, and both to anyone else", () => {
    expect(seen(html("dm:alice+bob:7", "bob"))).toBe("alice:7");
    expect(seen(html("dm:alice+bob:7:2", "Alice"))).toBe("bob:7:2");
    expect(seen(html("dm:alice+bob:7", "carol"))).toBe("dm:alice+bob:7");
  });

  it("marks a Task, a Doc and a channel each their own way", () => {
    expect(html("T-42")).toContain('data-pier-icon="board"');
    expect(html("D-12 §4")).toContain('data-pier-icon="docs"');
    expect(html("#dev:12")).toContain('<span data-ref-mark="#">#</span>dev:12');
  });

  it("keeps a short one on one line and lets a long one break after its number", () => {
    expect(html("D-12 §4")).toMatch(/^<span class="whitespace-nowrap[^>]*>.*D-12 §4<\/span>$/);
    expect(html("D-12 §4「Before the release」")).toMatch(/D-12<\/span> §4「Before the release」$/);
    expect(html("dm:bob+someonewithalongname:7", "bob")).toMatch(/some<\/span>onewithalongname:7$/);
    // One in between breaks only in a table, after the first hyphen of its name.
    expect(html("#a-channel:123")).toMatch(/^<span class="whitespace-nowrap[^>]*td,th[^>]*><span class="whitespace-nowrap.*>a-<\/span>channel:123<\/span>$/);
  });

  it("leaves a target that is no reference as words", () => {
    expect(renderToStaticMarkup(createElement(RefStub, { text: "@bob" }))).toBe('<span class="font-mono text-[11px] ">@bob</span>');
  });
});
