import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "./Markdown.tsx";

/** Each link of `text` as the page has it: its words, then its address, or undefined when it has none and leads nowhere. */
const links = (text: string): [string | undefined, string | undefined][] =>
  [...renderToStaticMarkup(createElement(Markdown, { text })).matchAll(/<a\b([^>]*)>(.*?)<\/a>/g)]
    .map(([, attributes, words]) => [words, /\shref="([^"]*)"/.exec(attributes!)?.[1]]);

/**
 * `rehype-sanitize` is one of two layers (docs/DESIGN.md §6 rule 5). HTML never reaches it as HTML (`htmlAsText`), and
 * react-markdown filters addresses again after it, so without it no script runs either. These are the inputs it alone
 * stops: each fails when it is taken out of the plugins.
 */
describe("what the sanitizer alone stops in Markdown", () => {
  it("leaves a link no address when it may not have the one written", () => {
    // react-markdown alone would leave `href=""`: still a link, which opens Pier itself in a new tab.
    for (const address of ["javascript:alert(1)", "JavaScript:alert(1)", "vbscript:x", "data:text/html,x", "file:///etc/passwd"]) {
      expect(links(`[words](${address})`), address).toEqual([["words", undefined]]);
    }
    expect(links("[page](https://example.com/) [mail](mailto:a@example.com)")).toEqual([
      ["page", "https://example.com/"],
      ["mail", "mailto:a@example.com"],
    ]);
  });

  it("takes only a web address for a picture", () => {
    // A picture from elsewhere is shown as a link to it. react-markdown alone lets it have any address a link may have.
    for (const address of ["mailto:a@example.com", "xmpp:a@example.com", "irc://example.com/pier"]) {
      expect(links(`![picture](${address})`), address).toEqual([["picture", undefined]]);
    }
    expect(links("![picture](https://example.com/a.png)")).toEqual([["picture", "https://example.com/a.png"]]);
  });
});
