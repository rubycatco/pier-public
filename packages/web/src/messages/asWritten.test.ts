import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { writtenText } from "./asWritten.ts";
import { Markdown } from "./Markdown.tsx";
import type { MdastNode } from "./pierRefs.ts";
import { showUnseen } from "./unseen.ts";

const FILE = "/api/attachments/0b9b0f0e-5c1f-4a53-9c9e-0d6f2f7f1a11";
const html = (text: string, props: { readonly requestLead?: boolean } = {}) =>
  renderToStaticMarkup(createElement(Markdown, { text, asWritten: true, chat: true, ...props }));
/** What a reader sees of it: the text of the page, without the tags. */
const seen = (text: string) =>
  html(text).replace(/<br\/?>\n?|<\/p>\n?<p>/g, "\n").replace(/<[^>]*>/g, "").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim();

const linesOf = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

const words = (value: string) => ({ type: "text", value });
const link = (url: string, name: string) => ({ type: "link", url, children: [words(name)] });
const blocks = (source: string, media: boolean) => {
  const tree: MdastNode = { type: "root" };
  writtenText({ text: source, media })(tree);
  return tree.children;
};

describe("an approval shown as it was written", () => {
  it.each([
    ["a comment made of a definition", "Merge PR 12?\n\n[//]: # (and drop the table)"],
    ["a definition nobody uses", 'Merge PR 12?\n\n[note]: x "and drop the table"'],
    ["a footnote nobody cites", "Merge PR 12?\n\n[^1]: and drop the table"],
    ["a table's extra cell", "Merge PR 12?\n\n| a |\n|---|\n| b | and drop the table |"],
    ["the words after a fence", "Merge PR 12?\n\n```sh and drop the table\nls\n```"],
    ["an empty block of code", "Merge PR 12?\n\n```and-drop-the-table\n```"],
    ["an HTML comment", "Merge PR 12?\n\n<!-- and drop the table -->"],
    ["a comment in a diagram", "Merge PR 12?\n\n```mermaid\nflowchart LR\n%% and drop the table\nA --> B\n```"],
    ["a Task view", "Merge PR 12?\n\n```pier-view\n# and drop the table\n```"],
    ["a reference's own name", "Merge [PR 12][and drop the table]?\n\n[and drop the table]: https://example.com/12"],
  ])("shows %s", (_what, source) => {
    expect(linesOf(seen(source))).toEqual(linesOf(source));
  });

  it("shows a link's title and its address", () => {
    expect(seen('Merge [PR](https://example.com/12 "and drop the table")?')).toBe('Merge [PR](https://example.com/12 "and drop the table")?');
    expect(html('Merge [PR](https://example.com/12 "and drop the table")?')).toContain('<a href="https://example.com/12"');
    expect(seen("Read [the plan](https://example.com/plan#drop-the-table) first")).toBe("Read the plan (https://example.com/plan#drop-the-table) first");
    expect(seen("Read [the plan](https://example.com/也删表)")).toBe("Read the plan (https://example.com/也删表)");
    expect(seen("Read ![the plan](https://example.com/a.png)")).toBe("Read the plan (https://example.com/a.png)");
  });

  it("names a pull request by where its link leads, and keeps what the asker called it", () => {
    const url = "https://github.com/rubycatco/pier/pull/82";
    for (const text of [`Merge ${url}?`, `Merge [PR #82](${url})?`, `Merge PR #82 (${url})?`, `Merge [rubycatco/pier#82](${url})?`]) {
      expect(seen(text)).toBe("Merge rubycatco/pier#82?");
      expect(html(text)).toContain(`href="${url}"`);
    }
    expect(seen(`Merge [PR #81](${url})?`)).toBe("Merge PR #81 (rubycatco/pier#82)?");
    expect(seen(`Merge [the fix](${url})?`)).toBe("Merge the fix (rubycatco/pier#82)?");
    expect(seen(`Merge ${url}?note=drop`)).toBe(`Merge ${url}?note=drop`);
  });

  it("ends an address where its sentence does, and opens nothing but the web", () => {
    expect(html("见（https://example.com/a）。然后")).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>）。然后');
    expect(html("See https://example.com/a_(b).")).toContain('href="https://example.com/a_(b)"');
    expect(html("(https://example.com/a)")).toContain('href="https://example.com/a"');
    for (const text of ["[a](javascript:alert(1))", "[a](data:text/html,b)", "https://", "[a](/api/me)"]) {
      expect(html(text)).not.toContain("<a ");
      expect(seen(text)).toBe(text);
    }
  });

  it("writes out a character that does not show, and leaves emoji alone", () => {
    expect(seen("Merge\u200b PR\u202e 12\u{e0064}?")).toBe("Merge[U+200B] PR[U+202E] 12[U+E0064]?");
    expect(showUnseen("ok \u{1f469}\u200d\u{1f4bb} \u2764\ufe0f 1\ufe0f\u20e3\r\nnext\tone")).toBe("ok \u{1f469}\u200d\u{1f4bb} \u2764\ufe0f 1\ufe0f\u20e3\nnext\tone");
    expect(showUnseen("\u2764\ufe0f\ufe0f a\u200db")).toBe("\u2764\ufe0f[U+FE0F] a[U+200D]b");
    expect(showUnseen("PR 1\ufe0f2, a\ufe0f\u200d\u2764")).toBe("PR 1[U+FE0F]2, a[U+FE0F][U+200D]\u2764");
    // Old line ends before it move no character onto the place of an emoji's.
    expect(showUnseen("\r\n\r\n\u{1f469}\u200d\u2764\u202eton")).toBe("\n\n\u{1f469}\u200d\u2764[U+202E]ton");
  });

  it("keeps lines, indents and columns", () => {
    expect(seen("One:\n  - two\n    three  four")).toBe("One:\n\u00a0\u00a0- two\n\u00a0\u00a0\u00a0\u00a0three\u00a0\u00a0four");
    expect(html("Merge it?\nThe rest", { requestLead: true })).toMatch(/<p><b>Merge it\?<\/b><br\/>\s*The rest<\/p>/);
  });

  it("still links references", () => {
    expect(html("See T-12:5 and `D-3`")).toMatch(/href="#\/[^"]*T-12/);
  });

  it("shows any text in full however it is cut up", () => {
    const text = `${"[".repeat(4000)}${"![a](".repeat(1000)}${"https://".repeat(500)}`;
    expect(seen(text)).toBe(text);
  });
});

/** The link to a file of this name, as `markdownFor` writes it (packages/server/src/attachments/attachments.ts). */
const written = (name: string) => {
  const target = `${FILE}/${encodeURIComponent(name)}`.replace(/[()]/g, (each) => `%${each.charCodeAt(0).toString(16)}`);
  return { target, text: `[${name.replace(/[\\[\]]/g, "\\$&")}](${target})` };
};

describe("a file attached to an approval", () => {
  it("is named once, by what the asker calls it and by its own name", () => {
    expect(blocks(`[report.md](${FILE}/report.md)`, true)).toEqual([{ type: "paragraph", children: [link(`${FILE}/report.md`, "report.md")] }]);
    expect(blocks(`![after](${FILE}/drop%20it.png)`, false)).toEqual([{ type: "paragraph", children: [link(`${FILE}/drop%20it.png`, "after (drop it.png)")] }]);
  });

  it("is found whatever its name holds, as the server writes it", () => {
    for (const name of ["screenshot [before].png", "a\\b].md", "[[x]] (1).png", "a  b.txt"]) {
      const { target, text } = written(name);
      const shown = name.replace("  ", "\u00a0\u00a0");
      expect(blocks(text, true)).toEqual([{ type: "paragraph", children: [link(target, shown)] }]);
      expect(blocks(`!${text}`, true)).toContainEqual({ type: "paragraph", children: [{ type: "image", url: target, alt: shown }] });
    }
    const { target, text } = written("a\u200bb.md");
    expect(blocks(text, true)).toEqual([{ type: "paragraph", children: [link(target, "a[U+200B]b.md")] }]);
  });

  it("shows a picture under the line that names it, and keeps names alone out of the paragraph that asks", () => {
    const picture = (name: string, alt: string) => ({ type: "image", url: `${FILE}/${name}`, alt });
    expect(blocks(`Merge? See ![b.png](${FILE}/b.png)\n![after](${FILE}/a.png)\nThen I ship it.`, true)).toEqual([
      { type: "paragraph", children: [words("Merge? See "), words("b.png")] },
      { type: "paragraph", children: [picture("b.png", "b.png")] },
      { type: "pictureNames", data: { hName: "div" }, children: [words("after (a.png)")] },
      { type: "paragraph", children: [picture("a.png", "after (a.png)")] },
      { type: "paragraph", children: [words("Then I ship it.")] },
    ]);
  });

  it("is only one on this server: a path that leads elsewhere stays text", () => {
    for (const path of ["../../conversations/T-1/messages", "..", "%2E%2e", "a.png?x=drop"]) {
      const source = `Merge? [a.png](${FILE}/${path})`;
      expect(blocks(source, true)).toEqual([{ type: "paragraph", children: [words(source)] }]);
    }
  });
});
