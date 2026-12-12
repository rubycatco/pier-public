/**
 * The server and the page each work out which handles a text mentions (T-79): the
 * server to notify, wake and put people in a channel, the page to say before
 * sending whom a message will add. The two copies must agree, so both answer the
 * same cases here.
 */

import { describe, expect, it } from "vitest";

import { mentionedHandles as onServer } from "../packages/server/src/messages/mentions.ts";
import { mentionedHandles as onPage, parseMarkdown } from "../packages/web/src/messages/mention.ts";
import { pierRefs, pierRefTag, type MdastNode } from "../packages/web/src/messages/pierRefs.ts";

const CASES: readonly { readonly name: string; readonly text: string; readonly mentions: readonly string[] }[] = [
  { name: "prose calls whom it names", text: "@marlow 请拍板", mentions: ["marlow"] },
  {
    name: "boundaries stay as they were",
    text: "Hi @V50, 请@tibo 看一下 (@v50) and mail a@b.com or @@bad or @_no",
    mentions: ["v50", "tibo"],
  },
  { name: "no @ at all", text: "no mentions here", mentions: [] },
  { name: "emphasis is still prose", text: "**@pick** and *@max*", mentions: ["pick", "max"] },
  { name: "inline code is no mention", text: "执行 `pier task block T-1 --for @marlow`", mentions: [] },
  { name: "prose beside inline code still counts", text: "@pick 跑一下 `pier watch @max`", mentions: ["pick"] },
  { name: "a fenced code block is no mention", text: "```sh\npier send @marlow hi\n```\n@pick 看看", mentions: ["pick"] },
  { name: "an indented code block is no mention", text: "示例：\n\n    pier send @marlow hi\n\n完", mentions: [] },
  { name: "an unclosed fence runs to the end, as it renders", text: "```\n@marlow\n\n@pick", mentions: [] },
  { name: "a quote on its own line is no mention", text: "来源：\n> @marlow 说…", mentions: [] },
  { name: "a nested quote is no mention", text: "> > @marlow 早先说", mentions: [] },
  { name: "`>` within a line is not a quote", text: "来源：> @marlow 说…", mentions: ["marlow"] },
  {
    name: "a line right after a quote continues it, as it renders",
    text: "> 来源 #dev:134\n@marlow 请拍板",
    mentions: [],
  },
  {
    name: "a blank line after a quote ends it, and one name counts once",
    text: "> @marlow 说过\n\n@marlow 请拍板",
    mentions: ["marlow"],
  },
  { name: "a quote inside a list item is no mention", text: "- 引用：\n  > @marlow 说\n- @pick 跟进", mentions: ["pick"] },
  { name: "offsets survive text before the code", text: "中文 `@a` 然后 @b", mentions: ["b"] },
  { name: "offsets survive emoji, tabs and CRLF", text: "🙂\t`@a`\r\n> @b\r\n\r\n𝒳 @c", mentions: ["c"] },
  {
    name: "a dm:a+b:seq citation is not a mention while a trailing @handle still is",
    text: "dm:carol+pick:110 [2] @sam",
    mentions: ["sam"],
  },
  { name: "a mention right after a bare address and Chinese punctuation counts", text: "见https://x.com/a，@tibo 看下", mentions: ["tibo"] },
  { name: "so does one after a closing full-width parenthesis", text: "（https://x.com/a）@pick", mentions: ["pick"] },
  // Too deep to parse quickly (the parser is quadratic in nesting, and overflows its stack): matched as written.
  { name: "a pathologically deep nesting is matched as written", text: `${"- ".repeat(50_000)}\`@x\``, mentions: ["x"] },
  { name: "ordinary nesting is still parsed", text: `${"- ".repeat(50)}\`@x\``, mentions: [] },
];

describe.each([
  ["server", onServer],
  ["page", onPage],
])("mentionedHandles on the %s", (_where, mentionedHandles) => {
  it.each(CASES)("$name", ({ text, mentions }) => {
    expect(mentionedHandles(text)).toEqual(mentions);
  });
});

const RENDERABLE_CASES = CASES.filter(({ name }) => name !== "a pathologically deep nesting is matched as written");

function collectLinks(node: MdastNode, out: { readonly url: string | undefined; readonly label: string; readonly nestedLinks: number }[] = [], depth = 0) {
  if (node.type === "link") {
    const label =
      node.children?.length === 1 && node.children[0]?.type === "text" ? (node.children[0].value ?? "") : "";
    let nestedLinks = 0;
    const countNested = (child: MdastNode): void => {
      if (child.type === "link") nestedLinks += 1;
      for (const grand of child.children ?? []) countNested(grand);
    };
    for (const child of node.children ?? []) countNested(child);
    out.push({ url: node.url, label, nestedLinks });
  }
  for (const child of node.children ?? []) collectLinks(child, out, depth + 1);
  return out;
}

describe("pierRefs mention linkification matches server mentionedHandles on auto-linkable prose", () => {
  const allHandles = new Set(["marlow", "v50", "tibo", "pick", "max", "sam", "carol", "a", "b", "c", "x", "bad"]);

  it.each(RENDERABLE_CASES)("$name", ({ text, mentions }) => {
    // As the page renders it: remark-gfm and `autolinkEnd` (both in `parseMarkdown`), then `pierRefs`.
    const tree = parseMarkdown(text) as MdastNode;
    pierRefs({ mentionedHandles: allHandles, myHandle: "carol" })(tree);
    const linked = [
      ...new Set(
        collectLinks(tree)
          .map((link) => pierRefTag(link.url, link.label, { myHandle: "carol" }))
          .filter((tag) => tag?.kind === "mention")
          .map((tag) => tag.handle),
      ),
    ];
    expect(linked).toEqual(mentions);
  });

  it("never nests links or rewrites author-provided link destinations containing @handles", () => {
    const tree = parseMarkdown(
      "See [@tibo](https://example.com/@tibo) and [ping @tibo](#/c/dev) and https://example.com/@tibo",
    ) as MdastNode;
    pierRefs({ mentionedHandles: new Set(["tibo"]) })(tree);
    const links = collectLinks(tree);
    expect(links).toEqual([
      { url: "https://example.com/@tibo", label: "@tibo", nestedLinks: 0 },
      { url: "#/c/dev", label: "ping @tibo", nestedLinks: 0 },
      { url: "https://example.com/@tibo", label: "https://example.com/@tibo", nestedLinks: 0 },
    ]);
    expect(links.map((link) => pierRefTag(link.url, link.label))).toEqual([undefined, undefined, undefined]);
  });
});
