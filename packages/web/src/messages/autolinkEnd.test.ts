import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";

import { autolinkEnd } from "./autolinkEnd.ts";
import { Markdown } from "./Markdown.tsx";
import { parseMarkdown } from "./mention.ts";

/** The paragraph of `text` as rendered, its wrappers and the new-tab attributes of outside links dropped. */
function rendered(text: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text }))
    .replace(/^<div class="markdown"><p>|<\/p><\/div>$/g, "")
    .replaceAll(' target="_blank" rel="noopener noreferrer"', "");
}

/** Each link of the rendered `text` as `href|label`. */
function links(text: string): string[] {
  return [...rendered(text).matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(([, href, label]) => `${href}|${label}`);
}

type Piece = readonly ["link", string, string | undefined] | readonly ["text", string];
interface TreeNode {
  readonly type: string;
  readonly value?: string;
  readonly url?: string;
  readonly children?: readonly TreeNode[];
}

/** A tree's paragraph as links (text, address) and the text between them, adjacent text joined. */
function fromTree(node: TreeNode, out: Piece[] = []): Piece[] {
  for (const child of node.children ?? []) {
    if (child.type === "link") {
      out.push(["link", (child.children ?? []).map((each) => each.value ?? "").join(""), child.url]);
    } else if (child.type === "text") {
      const last = out.at(-1);
      if (last?.[0] === "text") out[out.length - 1] = ["text", last[1] + (child.value ?? "")];
      else out.push(["text", child.value ?? ""]);
    } else {
      fromTree(child, out);
    }
  }
  return out;
}

/** The same from a rendered paragraph, its addresses decoded. */
function fromPage(html: string): Piece[] {
  return [...html.matchAll(/<a href="([^"]*)">([^<]*)<\/a>|([^<]+)/g)].map(([, href, label, text]): Piece =>
    href === undefined ? ["text", text ?? ""] : ["link", label ?? "", decodeURI(href)],
  );
}

describe("autolinkEnd", () => {
  it("ends a bare address at the Chinese punctuation right after it", () => {
    expect(rendered("（https://pier.example.com/#/t/T-236）：")).toBe(
      '（<a href="https://pier.example.com/#/t/T-236">https://pier.example.com/#/t/T-236</a>）：',
    );
    expect(rendered("看这里https://x.com/a，然后")).toBe('看这里<a href="https://x.com/a">https://x.com/a</a>，然后');
    expect(rendered("（见 https://x.com/a）")).toBe('（见 <a href="https://x.com/a">https://x.com/a</a>）');
    expect(rendered("“https://x.com/a”")).toBe('“<a href="https://x.com/a">https://x.com/a</a>”');
    expect(links("www.x.com/a。下一句")).toEqual(["http://www.x.com/a|www.x.com/a"]);
    expect(links("https://localhost/a）")).toEqual(["https://localhost/a|https://localhost/a"]);
    expect(links("https://例子.测试/a）")).toEqual(["https://%E4%BE%8B%E5%AD%90.%E6%B5%8B%E8%AF%95/a|https://例子.测试/a"]);
  });

  it("finds every address in what it cuts off", () => {
    expect(rendered("https://a.com/a，https://b.com/b。")).toBe(
      '<a href="https://a.com/a">https://a.com/a</a>，<a href="https://b.com/b">https://b.com/b</a>。',
    );
    expect(links("https://a.com/a，https://localhost/b）www.c.com。")).toEqual([
      "https://a.com/a|https://a.com/a",
      "https://localhost/b|https://localhost/b",
      "http://www.c.com|www.c.com",
    ]);
    expect(rendered("https://a.com/a，*b*_c_`d`")).toBe('<a href="https://a.com/a">https://a.com/a</a>，*b*_c_`d`');
  });

  it("applies GFM's own end rules to what is left", () => {
    expect(links("https://x.com/a.）")).toEqual(["https://x.com/a|https://x.com/a"]);
    expect(links("https://en.wikipedia.org/wiki/Foo_(bar)。")).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)|https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
    expect(links("(https://x.com/a)，")).toEqual(["https://x.com/a|https://x.com/a"]);
  });

  it("leaves what an address may hold", () => {
    expect(links("https://x.com/a?b=1&c=2#/t/T-236，")).toEqual(["https://x.com/a?b=1&amp;c=2#/t/T-236|https://x.com/a?b=1&amp;c=2#/t/T-236"]);
    expect(links("https://x.com/人々。")).toEqual(["https://x.com/%E4%BA%BA%E3%80%85|https://x.com/人々"]);
    expect(links("https://zh.wikipedia.org/wiki/中文")).toEqual([
      "https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87|https://zh.wikipedia.org/wiki/中文",
    ]);
  });

  it("leaves links that are not bare addresses", () => {
    expect(links("<https://x.com/a）>")).toEqual(["https://x.com/a%EF%BC%89|https://x.com/a）"]);
    expect(links("[https://x.com/a）](https://x.com/a）)")).toEqual(["https://x.com/a%EF%BC%89|https://x.com/a）"]);
    expect(links("a@b.com，")).toEqual(["mailto:a@b.com|a@b.com"]);
  });

  it("links counted mentions in the cut-off text but leaves references there as text, as the server counts them", () => {
    expect(rendered("https://x.com/a，见T-5")).toBe('<a href="https://x.com/a">https://x.com/a</a>，见T-5');
    expect(rendered("见 T-5，https://x.com/a")).toContain('data-pier-ref="T-5"');
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: "见https://x.com/a，@tibo，T-5 再看 T-6",
        mentions: { actors: new Map([["tibo", { handle: "tibo", display_name: "Tibo" }]]) },
      }),
    );
    expect(html).toContain('href="https://x.com/a"');
    expect(html).toContain('data-mention-face="true"');
    expect(withoutFaces(html)).toMatch(/<button[^>]*>@tibo<\/button>|<a[^>]*href="#\/dm\/tibo"[^>]*>@tibo<\/a>/);
    expect(html).not.toContain('data-pier-ref="T-5"');
    expect(html).toContain('data-pier-ref="T-6"');
  });

  it("keeps source positions of the pieces", () => {
    const parser = unified().use(remarkParse).use(remarkGfm);
    const source = "前 https://x.com/a）：尾";
    const tree = parser.parse(source);
    autolinkEnd()(tree);
    const paragraph = tree.children[0] as { children: { type: string; position?: { start: { offset?: number }; end: { offset?: number } } }[] };
    expect(
      paragraph.children.map((node) => [node.type, source.slice(node.position?.start.offset, node.position?.end.offset)]),
    ).toEqual([
      ["text", "前 "],
      ["link", "https://x.com/a"],
      ["text", "）：尾"],
    ]);
  });

  it("gives the page and mention.ts the same links and the same text around them", () => {
    for (const text of [
      "（https://pier.example.com/#/t/T-236）：",
      "看这里https://x.com/a，然后",
      "https://a.com/a，https://b.com/b。",
      "https://localhost/a）和https://例子.测试/a）",
      "“https://x.com/a”。www.x.com/a。下一句",
      "（见 https://en.wikipedia.org/wiki/Foo_(bar)）",
      "https://x.com/a.）",
    ]) {
      expect(fromPage(rendered(text)), text).toEqual(fromTree(parseMarkdown(text) as TreeNode));
    }
  });
});

/** Rendered HTML with each mention's avatar folded back into its `@` (T-928), to compare the text people read. */
const withoutFaces = (html: string) => html.replace(/<span aria-hidden="true" data-mention-face="true"[^>]*>[\s\S]*?<span class="text-\[0px\]">@<\/span>/g, "@");
