import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "./Markdown.tsx";
import { groupMessageAttachments } from "./messageAttachments.ts";
import { endInYouDot } from "./requestLead.ts";

const withDot = (text: string) => renderToStaticMarkup(createElement(Markdown, { text, requestLead: true, youDot: true }));
/** Without the mark around the last letter, for what the words themselves say. */
const render = (text: string) => withDot(text).replace(/<span class="asked-end" data-you-dot="">([^<]*)<\/span>/, "$1");

const words = (value: string) => ({ type: "text", value });
const end = (letter: string) => `<span class="asked-end" data-you-dot="">${letter}</span>`;

describe("the first sentence on a request", () => {
  it("keeps the link definitions shared by the question and the rest of the request", () => {
    const html = render("可以合并[改动][pr]吗？先看[检查][pr]。\n\n[pr]: https://example.com/change");
    expect(html).toMatch(/<b>可以合并<a [^>]+>改动<\/a>吗？<\/b>先看<a [^>]+>检查<\/a>。/);
    expect(html.match(/href="https:\/\/example.com\/change"/g)).toHaveLength(2);
  });

  it("leaves emphasis, code and punctuation inside a link intact", () => {
    const html = render("Ship **v1.2? Check** `a!` and [the plan?](https://example.org) now? Then update the notes.");
    expect(html).toMatch(/<b>Ship <strong>v1.2\? Check<\/strong> <code[^>]*>a!<\/code> and <a [^>]+>the plan\?<\/a> now\?<\/b> Then/);
    expect(render("**发版吗？**\n稍后合并。")).toContain("<b><strong>发版吗？</strong></b><br/>");
  });

  it("does not cut a long sentence or turn a list, heading or quote into a question", () => {
    const note = "先确认每个步骤都通过了".repeat(10) + "再合并吗？";
    expect(render(note)).toContain(`<p>${note}</p>`);
    for (const text of ["- Can I?", "> Can I?", "# Can I?", "A | B\n---|---\n1 | 2"]) {
      expect(render(text)).not.toContain("<b>");
    }
  });

  it("ends the question in one red dot, held to its last letter", () => {
    expect(withDot("可以合并吗？先看检查。\n\n- 没有迁移。")).toContain(`<b>可以合并吗${end("？")}</b>先看检查。`);
    expect(withDot("Read [the plan](https://example.org)")).toMatch(/<b>Read <a [^>]+>the plan<\/a><span class="asked-end" data-you-dot=""><\/span><\/b>/);
    // An emoji of several parts stays whole, and an opening too long for a title has the dot after its paragraph.
    expect(withDot("Ship it 👩‍🚀")).toContain(`👩‍🚀${end("")}`);
    const long = "先确认每个步骤都通过了".repeat(10);
    expect(withDot(`${long}\n\n再合并。`)).toContain(`<p>${long.slice(0, -1)}${end("了")}</p>`);
    expect(withDot("可以吗？\n\n第二段。").match(/data-you-dot/g)).toHaveLength(1);
    // The title face alone, as on an Activity row whose words are red already.
    expect(renderToStaticMarkup(createElement(Markdown, { text: "可以吗？", requestLead: true }))).toContain("<b>可以吗？</b>");
  });

  it("passes over lines of pictures and files, and leaves them grouped", () => {
    type Tree = Parameters<ReturnType<typeof groupMessageAttachments>>[0];
    const br = { type: "element", tagName: "br" };
    const picture = { type: "element", tagName: "img", properties: { src: "/api/attachments/11111111-2222-4333-b444-555555555555/a.png" } };
    const paragraph = (...children: Tree["children"][number]["children"]) => ({ type: "element", tagName: "p", children });
    const shown = (...children: Tree["children"]) => {
      const tree: Tree = { children };
      endInYouDot()({ type: "root", children: tree.children });
      groupMessageAttachments()(tree);
      return tree.children.map(({ children: parts }) => parts.map((part) => part.properties?.className ?? part.value ?? part.tagName));
    };
    const pictures = [picture, br, words("\n"), picture];
    expect(shown(paragraph(...pictures), paragraph(words("Which?")))).toEqual([[["chat-images"]], ["Which", "asked-end"]]);
    expect(shown(paragraph(words("Which?"), br, words("\n"), ...pictures))).toEqual([["Which", "asked-end", ["chat-images"]]]);
    expect(shown(paragraph(...pictures))).toEqual([[["chat-images"]]]);
  });

  it("ends a request without a paragraph where its heading, list or quote ends", () => {
    expect(withDot("# Can I ship?\n\n- It passed.")).toContain(`Can I ship${end("?")}</h1>`);
    expect(withDot("- Ship A\n- Keep B\n  - Until Friday")).toMatch(/Ship A<\/li>[^]*Keep B[^]*Until Frida<span class="asked-end" data-you-dot="">y<\/span><\/li>/);
    expect(withDot("> Can I ship?")).toContain(`<p>Can I ship${end("?")}</p>`);
    // Nothing but code or a table: the card's red words say who is asked.
    for (const text of ["```\nship\n```", "A | B\n---|---\n1 | 2", "> ```\n> ship\n> ```"]) expect(withDot(text)).not.toContain("data-you-dot");
  });
});
