import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { INLINE_MENTION_LINK, INLINE_MENTION_SELF, Markdown } from "./Markdown.tsx";
import {
  channelNamesFromList,
  mentionedActorsForMessage,
  mentionLinkTitle,
  pierRefs,
  pierRefTag,
  type MdastNode,
  type MentionedActor,
} from "./pierRefs.ts";

describe("pierRefs remark plugin", () => {
  it("turns standalone T-n and D-n mentions in plain text and CJK prose into inline tag links", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: "See T-12, (T-33), 把T-40放回todo和D-2 [source: T-23:11]. Done in T-9 / D-12。",
      }),
    );
    const refs = [...html.matchAll(/<a href="([^"]+)" data-pier-ref="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(
      ([, href, ref, text]) => ({
        href,
        ref,
        text,
      }),
    );

    expect(refs).toEqual([
      { href: "#/t/T-12", ref: "T-12", text: "T-12" },
      { href: "#/t/T-33", ref: "T-33", text: "T-33" },
      { href: "#/t/T-40", ref: "T-40", text: "T-40" },
      { href: "#/d/D-2", ref: "D-2", text: "D-2" },
      { href: "#/t/T-23", ref: "T-23", text: "T-23" },
      { href: "#/t/T-9", ref: "T-9", text: "T-9" },
      { href: "#/d/D-12", ref: "D-12", text: "D-12" },
    ]);
    expect(html).toContain(":11]");
  });

  it("autolinks #channel:seq everywhere and standalone #channel only for known channels", () => {
    const knownChannels = channelNamesFromList([
      { name: "general", target: "#general" },
      { name: "dev", target: "#dev" },
      { name: "ops-2", target: "#ops-2" },
      { name: "123", target: "#123" },
    ]);
    expect(knownChannels).toEqual(new Set(["general", "dev", "ops-2"]));
    // A renamed channel's old names still name it.
    expect(channelNamesFromList([{ name: "pier-dev", target: "#pier-dev", former_names: ["dev", "devs"] }])).toEqual(
      new Set(["pier-dev", "dev", "devs"]),
    );

    const html = renderToStaticMarkup(
      createElement(Markdown, {
        knownChannels,
        text: "来源：#dev:139，见 (#general:12) 和 #dev:141: 定稿。讨论在 #dev 与#ops-2。未知 #random 不链，但 #archive-ch:7 照链。",
      }),
    );
    const refs = [...html.matchAll(/<a href="([^"]+)" data-pier-ref="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(
      ([, href, ref, text]) => ({
        href,
        ref,
        text,
      }),
    );

    expect(refs).toEqual([
      { href: "#/c/dev%3A139", ref: "#dev:139", text: "#dev:139" },
      { href: "#/c/general%3A12", ref: "#general:12", text: "#general:12" },
      { href: "#/c/dev%3A141", ref: "#dev:141", text: "#dev:141" },
      { href: "#/c/dev", ref: "#dev", text: "#dev" },
      { href: "#/c/ops-2", ref: "#ops-2", text: "#ops-2" },
      { href: "#/c/archive-ch%3A7", ref: "#archive-ch:7", text: "#archive-ch:7" },
    ]);
    expect(html).toContain("未知 #random 不链");
  });

  it("skips inline code, fenced code blocks, existing links, bare URLs and URL fragments", () => {
    const knownChannels = new Set(["dev", "general"]);
    const sample = [
      "Inline `T-12, D-1, #dev and #dev:121`, [custom T-15 link](https://example.com/T-15), [already linked](#/t/T-18), [doc](#/d/D-2), [thread](#/c/dev:121)",
      "URLs: https://example.com/tasks/T-20 https://example.com/docs#dev https://example.com/docs#dev:12 /local/path#dev file.ts#L12",
      "```sh",
      "pier task show T-40 && pier send '#dev:121' 'hi' && pier read #general",
      "```",
    ].join("\n");
    const html = renderToStaticMarkup(createElement(Markdown, { text: sample, knownChannels }));

    expect(html).toContain("<code>T-12, D-1, #dev and #dev:121</code>");
    expect([...html.matchAll(/data-pier-ref="([^"]+)"/g)]).toEqual([]);
    expect(html).not.toContain('href="#/t/T-12"');
    expect(html).not.toContain('href="#/c/dev"');
    expect(html).not.toContain('href="#/c/dev%3A121"');
    expect(html).toContain('<a href="https://example.com/T-15" target="_blank" rel="noopener noreferrer">custom T-15 link</a>');
    expect(html).toContain('<a href="#/t/T-18">already linked</a>');
    expect(html).toContain('<a href="#/d/D-2">doc</a>');
    expect(html).toContain('<a href="#/c/dev:121">thread</a>');
  });

  it("ignores branch paths, identifiers, versions, filenames, pure numbers, CSS hex colors, invalid seqs and partial channel prefixes", () => {
    const knownChannels = new Set(["dev", "general"]);
    const value = [
      "GPT-4 UTF-8 ID-5 3D-6 pier/T-40 T-40/pier ~/.pier/worktrees/T-40/pier pier/D-2 D-2/pier foo-T-12 T-12-fix foo-D-8 T-12_1 T-12.5 T-12.md D-4.md t-12 d-10 T-0 D-0 T-01 D-01 #T-9 @T-9 #D-2 @D-2",
      "#123 #72 #0 #123:45 #0:1 #fff #000 #fff0 #1a2b3c #e5ecf0 #1a2b3c80 #deadbeef",
      "#dev-ops #dev_extra #dev2 #dev:0 #dev:01 #dev:foo #dev:12:3 #dev:12a #dev:12.5 #dev.md #dev/sub",
      "#Dev #DEV:12 #dEv:12 ##dev @#dev foo#dev foo/#dev ?ch=#dev ch=#dev :#dev:1",
    ].join(" ");
    const tree: MdastNode = {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value }] }],
    };

    pierRefs({ knownChannels })(tree);
    expect(tree.children?.[0]?.children).toEqual([{ type: "text", value }]);
  });

  it("leaves non-text AST subtrees untouched and identifies inline reference tags", () => {
    const tree: MdastNode = {
      type: "root",
      children: [
        { type: "inlineCode", value: "T-1 #dev:3" },
        { type: "paragraph", children: [{ type: "text", value: "See D-4 and #dev:12." }] },
      ],
    };
    pierRefs()(tree);
    expect(tree.children?.[0]).toEqual({ type: "inlineCode", value: "T-1 #dev:3" });
    expect(tree.children?.[1]).toEqual({
      type: "paragraph",
      children: [
        { type: "text", value: "See " },
        { type: "link", url: "#/d/D-4", children: [{ type: "text", value: "D-4" }] },
        { type: "text", value: " and " },
        { type: "link", url: "#/c/dev%3A12", children: [{ type: "text", value: "#dev:12" }] },
        { type: "text", value: "." },
      ],
    });

    expect(pierRefTag("#/t/T-41", "T-41")).toEqual({ kind: "task", ref: "T-41" });
    expect(pierRefTag("#/d/D-2", "D-2")).toEqual({ kind: "doc", ref: "D-2" });
    expect(pierRefTag("#/c/dev%3A121", "#dev:121")).toEqual({ kind: "thread", ref: "#dev:121" });
    expect(pierRefTag("#/c/dev:121", "#dev:121")).toEqual({ kind: "thread", ref: "#dev:121" });
    expect(pierRefTag("#/c/dev", "#dev")).toEqual({ kind: "channel", ref: "#dev" });
    expect(pierRefTag("#/c/dev?details=1", "#dev")).toBeUndefined();
    expect(pierRefTag("#/c/123", "#123")).toBeUndefined();
    expect(pierRefTag("#/d/D-2", "design guide")).toBeUndefined();
    expect(pierRefTag("https://example.com", "T-41")).toBeUndefined();
    expect(pierRefTag("#/dm/v50", "@V50")).toEqual({ kind: "mention", ref: "@v50", handle: "v50" });
    expect(pierRefTag("#/dm/tibo", "@tibo")).toEqual({ kind: "mention", ref: "@tibo", handle: "tibo" });
    expect(pierRefTag("#/dm/tibo?details=1", "@tibo")).toBeUndefined();
    expect(pierRefTag("#/dm/other", "@tibo")).toBeUndefined();
    expect(pierRefTag("#/c/tibo", "@tibo")).toBeUndefined();
    expect(pierRefTag("https://example.com", "@tibo")).toBeUndefined();
  });

  it("maps message.mentions IDs to actor metadata with fallback for self and formats link titles", () => {
    const actors = new Map([
      ["id-tibo", { id: "id-tibo", handle: "tibo", display_name: "Tibo Reviewer" }],
      ["id-v50", { id: "id-v50", handle: "v50", display_name: "v50" }],
    ]);
    const me = { id: "id-marlow", handle: "marlow", display_name: "Ann Tam" };

    expect(mentionedActorsForMessage([], actors, me)).toBeUndefined();
    expect(mentionedActorsForMessage(["missing-id"], actors, me)).toBeUndefined();

    const mapped = mentionedActorsForMessage(["id-tibo", "id-v50", "id-marlow", "missing-id"], actors, me);
    expect(mapped).toEqual(
      new Map<string, MentionedActor>([
        ["tibo", { handle: "tibo", display_name: "Tibo Reviewer" }],
        ["v50", { handle: "v50", display_name: "v50" }],
        ["marlow", { handle: "marlow", display_name: "Ann Tam" }],
      ]),
    );
    expect(mentionLinkTitle({ handle: "tibo", display_name: "Tibo Reviewer" })).toBe(
      "Direct message Tibo Reviewer (@tibo)",
    );
    expect(mentionLinkTitle({ handle: "v50", display_name: "v50" })).toBe("Direct message @v50");
    expect(mentionLinkTitle({ handle: "v50", display_name: "V50" })).toBe("Direct message @v50");
  });

  it("highlights counted @mentions as finger card buttons for others and self while preserving written casing", () => {
    const mentioned = new Map<string, MentionedActor>([
      ["tibo", { handle: "tibo", display_name: "Tibo Reviewer" }],
      ["v50", { handle: "v50", display_name: "v50" }],
      ["marlow", { handle: "marlow", display_name: "Ann Tam" }],
    ]);
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: "请@tibo 和 (@V50) 看看，也提醒 @Marlow。不亮 @pick、@typo、a@tibo.com、@@tibo、@_tibo。",
        mentions: { actors: mentioned, myHandle: "marlow" },
      }),
    );

    const otherMentions = [
      ...html.matchAll(
        /<button type="button" data-pier-ref="([^"]+)" data-pier-mention="other" data-finger-trigger="([^"]+)" title="([^"]+)" class="([^"]+)">([^<]+)<\/button>/g,
      ),
    ].map(([, ref, handle, title, className, text]) => ({ ref, handle, title, className, text }));

    expect(otherMentions).toEqual([
      {
        ref: "@tibo",
        handle: "tibo",
        title: "Inspect Tibo Reviewer (@tibo)",
        className: INLINE_MENTION_LINK,
        text: "@tibo",
      },
      {
        ref: "@v50",
        handle: "v50",
        title: "Inspect @v50",
        className: INLINE_MENTION_LINK,
        text: "@V50",
      },
    ]);

    const selfMentions = [
      ...html.matchAll(
        /<button type="button" data-pier-ref="([^"]+)" data-pier-mention="self" data-finger-trigger="([^"]+)" title="([^"]+)" class="([^"]+)">([^<]+)<\/button>/g,
      ),
    ].map(([, ref, handle, title, className, text]) => ({ ref, handle, title, className, text }));

    expect(selfMentions).toEqual([
      {
        ref: "@marlow",
        handle: "marlow",
        title: "Inspect Ann Tam (@marlow)",
        className: INLINE_MENTION_SELF,
        text: "@Marlow",
      },
    ]);

    expect(html).not.toContain('href="#/dm/marlow"');
    expect(html).not.toContain('href="#/dm/pick"');
    expect(html).not.toContain('href="#/dm/typo"');
    expect(html).toContain("不亮 @pick、@typo、");
  });

  it("highlights only the prose occurrence when the same actor also appears in blockquotes and code, while keeping T-n/#ch links in blockquotes", () => {
    const mentioned = new Map<string, MentionedActor>([
      ["tibo", { handle: "tibo", display_name: "Tibo" }],
    ]);
    const sample = [
      "> Quoted @tibo in T-42 and #dev:12",
      "lazy continuation @tibo",
      "",
      "Inline `@tibo` stays plain, but prose @tibo lights up.",
      "",
      "```sh",
      "pier send @tibo hi",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: sample,
        knownChannels: new Set(["dev"]),
        mentions: { actors: mentioned, myHandle: "marlow" },
      }),
    );

    const mentionMatches = [...html.matchAll(/data-pier-mention="([^"]+)"/g)];
    expect(mentionMatches).toHaveLength(1);
    expect(mentionMatches[0]?.[1]).toBe("other");
    expect(html).toContain('<blockquote>\n<p>Quoted @tibo in <a href="#/t/T-42" data-pier-ref="T-42"');
    expect(html).toContain('href="#/c/dev%3A12" data-pier-ref="#dev:12"');
    expect(html).toContain("lazy continuation @tibo");
    expect(html).toContain("<code>@tibo</code>");
    expect(html).toContain("pier send @tibo hi");
  });

  it("leaves mentions plain when Markdown has no message mention options and never nests or rewrites existing links", () => {
    const plainHtml = renderToStaticMarkup(
      createElement(Markdown, {
        text: "Doc prose mentioning @tibo and [@tibo](#/dm/tibo).",
      }),
    );
    expect(plainHtml).not.toContain("data-pier-mention");
    expect(plainHtml).toContain("Doc prose mentioning @tibo and ");
    expect(plainHtml).toContain('<a href="#/dm/tibo">@tibo</a>');

    const mentioned = new Map<string, MentionedActor>([
      ["tibo", { handle: "tibo", display_name: "Tibo" }],
    ]);
    const linkedHtml = renderToStaticMarkup(
      createElement(Markdown, {
        text: "Ping @tibo, keep [@tibo](https://example.com/@tibo), [talk to @tibo](#/c/dev), [@tibo](#/dm/tibo?details=1), and https://example.com/@tibo.",
        mentions: { actors: mentioned, myHandle: "marlow" },
      }),
    );

    expect([...linkedHtml.matchAll(/data-pier-mention="other"/g)]).toHaveLength(1);
    expect(linkedHtml).toContain('<a href="https://example.com/@tibo" target="_blank" rel="noopener noreferrer">@tibo</a>');
    expect(linkedHtml).toContain('<a href="#/c/dev">talk to @tibo</a>');
    expect(linkedHtml).toContain('<a href="#/dm/tibo?details=1">@tibo</a>');
    expect(linkedHtml).toContain(
      '<a href="https://example.com/@tibo" target="_blank" rel="noopener noreferrer">https://example.com/@tibo</a>',
    );
  });
});
