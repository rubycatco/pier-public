import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { REF_STUB } from "@pier/design/bits";

import { INLINE_MENTION_LINK, INLINE_MENTION_SELF, Markdown, PierRefsContext } from "./Markdown.tsx";
import {
  channelNamesFromList,
  everyoneMentionOf,
  mentionedActorsForMessage,
  mentionLinkTitle,
  pierRefs,
  pierRefTag,
  type MdastNode,
  type MentionedActor,
} from "./pierRefs.ts";

/** A reference's link with only its words: its mark and their layout are left out (`ui/RefStub.tsx`). */
const rendered = (element: ReactElement): string =>
  renderToStaticMarkup(element).replace(/(<a [^>]*class="ref-stub[^>]*>)(.*?)<\/a>/g, (_, open: string, inner: string) => `${open}${inner.replace(/<[^>]+>/g, "")}</a>`);

describe("pierRefs remark plugin", () => {
  it("keeps an outline number on a Doc link without guessing sections in code, messages or dotted labels", () => {
    const text = "见 D-74 §2 和 D-7§13。D-4 §4.2, D-5 §0, D-6:4 §2, T-7 §8, `D-3 §1`, [D-2 §4](#/d/D-2?section=notes)";
    const html = rendered(createElement(Markdown, { text }));
    expect([...html.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(([, url, label]) => [url, label])).toEqual([
      ["#/d/D-74?section=%C2%A72", "D-74 §2"],
      ["#/d/D-7?section=%C2%A713", "D-7§13"],
      ["#/d/D-4", "D-4"],
      ["#/d/D-5", "D-5"],
      ["#/t/D-6?m=4", "D-6:4"],
      ["#/t/T-7", "T-7"],
      ["#/d/D-2?section=notes", "D-2 §4"],
    ]);
  });

  it("keeps the heading written after a section number, in quotes or as the code span right after it (T-556)", () => {
    const text = [
      "按 D-46 §7「4. 提议」做，见 D-1 §8 “8. 待”。",
      "",
      "D-2 §3 `@max 的看法` and D-2 §4 then `code`, D-5 §2「」, D-6 §2「unclosed",
    ].join("\n");
    const html = rendered(createElement(Markdown, { text }));
    const links = [...html.matchAll(/<a href="([^"]+)" data-pier-ref="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(([, url, ref, label]) => [
      decodeURIComponent(url!.replaceAll("&amp;", "&")).replaceAll("+", " "),
      ref,
      label,
    ]);
    expect(links).toEqual([
      ["#/d/D-46?section=§7&heading=4. 提议", "D-46 §7", "D-46 §7「4. 提议」"],
      ["#/d/D-1?section=§8&heading=8. 待", "D-1 §8", "D-1 §8 “8. 待”"],
      ["#/d/D-2?section=§3&heading=@max 的看法", "D-2 §3", "D-2 §3"],
      ["#/d/D-2?section=§4", "D-2 §4", "D-2 §4"],
      ["#/d/D-5?section=§2", "D-5 §2", "D-5 §2"],
      ["#/d/D-6?section=§2", "D-6 §2", "D-6 §2"],
    ]);
    // A reference inside the heading is part of it, not a second link.
    const nested = rendered(createElement(Markdown, { text: "See D-1 §2「Fix T-2」 now." }));
    expect([...nested.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(([, label]) => label)).toEqual(["D-1 §2「Fix T-2」"]);
    expect(nested).toContain("</a> now.");
    // The heading in backticks stays code: no mention in it.
    expect(html).toContain("<code>@max 的看法</code>");
    expect(pierRefTag("#/d/D-46?section=%C2%A77&heading=4.+%E6%8F%90%E8%AE%AE", "D-46 §7「4. 提议」")).toEqual({
      kind: "doc",
      ref: "D-46 §7",
      section: "§7",
      heading: "4. 提议",
    });
    // A label whose heading is not the address's, or whose section is another, stays a prose link.
    expect(pierRefTag("#/d/D-46?section=%C2%A77&heading=other", "D-46 §7「4. 提议」")).toBeUndefined();
    expect(pierRefTag("#/d/D-46?section=%C2%A78", "D-46 §7")).toBeUndefined();
    expect(pierRefTag("#/d/D-47?section=%C2%A77", "D-46 §7")).toBeUndefined();
  });

  it("lets a line break between references joined by an arrow or a dash, and copies nothing for it (T-1755)", () => {
    const html = rendered(createElement(Markdown, { text: "T-1→T-2–T-3，（T-4）和 [x](https://e.com)/[y](https://e.com)" }));
    expect(html.replace(/<a [^>]*>/g, "<a>")).toContain("<a>T-1</a>→<wbr/><a>T-2</a>–<wbr/><a>T-3</a>，（<a>T-4</a>）和 <a>x</a>/<a>y</a>");
  });

  it("turns standalone T-n and D-n mentions in plain text and CJK prose into inline tag links", () => {
    const html = rendered(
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
      { href: "#/t/T-23?m=11", ref: "T-23:11", text: "T-23:11" },
      { href: "#/t/T-9", ref: "T-9", text: "T-9" },
      { href: "#/d/D-12", ref: "D-12", text: "D-12" },
    ]);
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

    const html = rendered(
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
    const html = rendered(createElement(Markdown, { text: sample, knownChannels }));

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
      "#dev-ops #dev_extra #dev2 #dev:0 #dev:01 #dev:foo #dev:12:3:4 #dev:12:03 #dev:12a #dev:12.5 #dev.md #dev/sub",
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
    // Since T-669 a direct message is linked in its conversation; links to the thread under it, as before, still count.
    expect(pierRefTag("#/dm/pick?m=110", "dm:carol+pick:110", { myHandle: "carol" })).toEqual({ kind: "thread", ref: "dm:carol+pick:110" });
    expect(pierRefTag("#/dm/pick%3A110", "dm:carol+pick:110", { myHandle: "carol" })).toEqual({
      kind: "thread",
      ref: "dm:carol+pick:110",
    });
    expect(pierRefTag("#/dm/pick:110", "dm:carol+pick:110", { myHandle: "Carol" })).toEqual({
      kind: "thread",
      ref: "dm:carol+pick:110",
    });
    expect(pierRefTag("#/dm/bighead%3A42", "dm:bighead+carol:42", { myHandle: "carol" })).toEqual({
      kind: "thread",
      ref: "dm:bighead+carol:42",
    });
    expect(pierRefTag("#/dm/carol%3A110", "dm:carol+pick:110", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/bighead%3A42", "dm:carol+bighead:42", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/carol%3A1", "dm:carol+carol:1", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/sam%3A12", "dm:pick+sam:12", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/pick%3A999", "dm:carol+pick:110", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/pick%3A110?details=1", "dm:carol+pick:110", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/c/pick%3A110", "dm:carol+pick:110", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("https://example.com", "dm:carol+pick:110", { myHandle: "carol" })).toBeUndefined();
    expect(pierRefTag("#/dm/pick%3A110", "dm:carol+pick:110")).toBeUndefined();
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

  it("decorates a renamed agent's mention under its old handle too, as the handle it has now (T-752)", () => {
    const actors = new Map([["id-rook", { id: "id-rook", handle: "rook", display_name: "rook", former_handles: ["keel"] }]]);
    const mapped = mentionedActorsForMessage(["id-rook"], actors);
    expect(mapped).toEqual(
      new Map<string, MentionedActor>([
        ["keel", { handle: "rook", display_name: "rook" }],
        ["rook", { handle: "rook", display_name: "rook" }],
      ]),
    );
    const html = rendered(createElement(Markdown, { text: "ask @keel", mentions: { actors: mapped ?? new Map(), myHandle: "rook" } }));
    expect(html).toContain('data-pier-mention="self" data-finger-trigger="rook"');
    expect(withoutFaces(html)).toContain(">@keel</button>");
  });

  it("highlights counted @mentions as finger card buttons for others and self while preserving written casing", () => {
    const mentioned = new Map<string, MentionedActor>([
      ["tibo", { handle: "tibo", display_name: "Tibo Reviewer" }],
      ["v50", { handle: "v50", display_name: "v50" }],
      ["marlow", { handle: "marlow", display_name: "Ann Tam" }],
    ]);
    let html = rendered(
      createElement(Markdown, {
        text: "请@tibo 和 (@V50) 看看，也提醒 @Marlow。不亮 @pick、@typo、a@tibo.com、@@tibo、@_tibo。",
        mentions: { actors: mentioned, myHandle: "marlow" },
      }),
    );
    // Each highlighted mention shows its avatar where the `@` was, and keeps the `@` as text (T-928).
    expect(html.match(/data-mention-face="true"/g)).toHaveLength(3);
    html = withoutFaces(html);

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

    const html = rendered(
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
    const plainHtml = rendered(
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
    const linkedHtml = rendered(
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

  it("autolinks sorted dm:<a>+<b>:<seq> citations for the signed-in viewer in either slot, including via PierRefsContext", () => {
    const html = rendered(
      createElement(
        PierRefsContext,
        { value: { knownChannels: new Set(["dev"]), myHandle: "carol" } },
        createElement(Markdown, {
          text: "见 dm:carol+pick:110 [2]，以及 (dm:bighead+carol:42) 和 dm:carol+v50:7。In dm:carol+pick:110: we agreed. 来源：dm:carol+ops-2:9。",
        }),
      ),
    );
    const refs = [...html.matchAll(/<a href="([^"]+)" data-pier-ref="([^"]+)" class="([^"]+)">([^<]+)<\/a>/g)].map(
      ([, href, ref, className, text]) => ({
        href,
        ref,
        className,
        text,
      }),
    );

    expect(refs).toEqual([
      { href: "#/dm/pick?m=110", ref: "dm:carol+pick:110", className: REF_STUB, text: "dm:carol+pick:110" },
      { href: "#/dm/bighead?m=42", ref: "dm:bighead+carol:42", className: REF_STUB, text: "dm:bighead+carol:42" },
      { href: "#/dm/v50?m=7", ref: "dm:carol+v50:7", className: REF_STUB, text: "dm:carol+v50:7" },
      { href: "#/dm/pick?m=110", ref: "dm:carol+pick:110", className: REF_STUB, text: "dm:carol+pick:110" },
      { href: "#/dm/ops-2?m=9", ref: "dm:carol+ops-2:9", className: REF_STUB, text: "dm:carol+ops-2:9" },
    ]);
    expect(html).toContain("</a> [2]，");
    expect(html).toContain("</a>: we agreed.");
  });

  it("leaves unsorted, self-paired, non-member, viewerless, legacy @handle:seq, and invalid-boundary dm citations plain", () => {
    const value = [
      "dm:carol+bighead:42 dm:pick+carol:110 dm:carol+carol:1 dm:pick+sam:12 @carol:110 @pick:110",
      "DM:carol+pick:110 dm:Carol+pick:110 dm:carol+Pick:110 dm:carol+pick:0 dm:carol+pick:01 dm:carol+pick:foo dm:carol+pick:1234567890123456",
      "adm:carol+pick:110 x-dm:carol+pick:110 foo/dm:carol+pick:110 @dm:carol+pick:110 :dm:carol+pick:110 ?x=dm:carol+pick:110 +dm:carol+pick:110",
      "dm:carol+pick:110a dm:carol+pick:110_1 dm:carol+pick:110-fix dm:carol+pick:110/sub dm:carol+pick:110.5 dm:carol+pick:110:2:1 dm:carol+pick:110:02 dm:carol+pick:110+x dm:carol+pick+sam:110",
    ].join(" ");
    const tree: MdastNode = {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value }] }],
    };
    pierRefs({ myHandle: "carol" })(tree);
    expect(tree.children?.[0]?.children).toEqual([{ type: "text", value }]);

    const noViewerTree: MdastNode = {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value: "dm:carol+pick:110" }] }],
    };
    pierRefs()(noViewerTree);
    expect(noViewerTree.children?.[0]?.children).toEqual([{ type: "text", value: "dm:carol+pick:110" }]);
  });

  it("skips dm:<a>+<b>:<seq> inside code, existing links, URLs, and blockquotes while keeping #channel:seq links in blockquotes", () => {
    const sample = [
      "> Quoted dm:carol+pick:110 and #dev:52",
      "lazy continuation dm:carol+pick:110",
      "",
      "Inline `dm:carol+pick:110`, [ext](https://example.com/dm:carol+pick:110), [dm:carol+pick:110](https://example.com), and https://example.com/dm:carol+pick:110.",
      "",
      "```sh",
      "echo dm:carol+pick:110",
      "```",
      "",
      "Prose dm:carol+pick:110 links normally.",
    ].join("\n");

    const html = rendered(
      createElement(Markdown, {
        text: sample,
        knownChannels: new Set(["dev"]),
        myHandle: "carol",
      }),
    );

    expect(html).toContain(
      '<blockquote>\n<p>Quoted dm:carol+pick:110 and <a href="#/c/dev%3A52" data-pier-ref="#dev:52"',
    );
    expect(html).toContain("lazy continuation dm:carol+pick:110");
    expect(html).toContain("<code>dm:carol+pick:110</code>");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">dm:carol+pick:110</a>');
    expect(html).toContain("echo dm:carol+pick:110");
    expect([...html.matchAll(/data-pier-ref="dm:carol\+pick:110"/g)]).toHaveLength(1);
    expect(html).toContain(
      `Prose <a href="#/dm/pick?m=110" data-pier-ref="dm:carol+pick:110" class="${REF_STUB}">dm:carol+pick:110</a> links normally.`,
    );
  });

  it("styles hand-written dm:<a>+<b>:<seq> links as tags only when href matches the viewer-resolved peer and seq", () => {
    const html = rendered(
      createElement(Markdown, {
        text: "Good [dm:carol+pick:110](#/dm/pick%3A110), wrong-self [dm:carol+pick:110](#/dm/carol%3A110), query [dm:carol+pick:110](#/dm/pick%3A110?details=1), unsorted [dm:carol+bighead:42](#/dm/bighead%3A42).",
        myHandle: "carol",
      }),
    );

    expect(html).toContain(
      `Good <a href="#/dm/pick%3A110" data-pier-ref="dm:carol+pick:110" class="${REF_STUB}">dm:carol+pick:110</a>`,
    );
    expect(html).toContain('wrong-self <a href="#/dm/carol%3A110">dm:carol+pick:110</a>');
    expect(html).toContain('query <a href="#/dm/pick%3A110?details=1">dm:carol+pick:110</a>');
    expect(html).toContain('unsorted <a href="#/dm/bighead%3A42">dm:carol+bighead:42</a>');
  });

  it("renders a mixed dm citation and trailing @mention with only the standalone mention highlighted", () => {
    const mentioned = new Map<string, MentionedActor>([
      ["sam", { handle: "sam", display_name: "Sam" }],
    ]);
    const html = rendered(
      createElement(Markdown, {
        text: "dm:carol+pick:110 [2] @sam",
        mentions: { actors: mentioned, myHandle: "carol" },
      }),
    );

    expect(html).toContain(
      `<a href="#/dm/pick?m=110" data-pier-ref="dm:carol+pick:110" class="${REF_STUB}">dm:carol+pick:110</a> [2] `,
    );
    const mentionMatches = [...html.matchAll(/data-pier-mention="([^"]+)" data-finger-trigger="([^"]+)"/g)].map(
      ([, kind, handle]) => ({ kind, handle }),
    );
    expect(mentionMatches).toEqual([{ kind: "other", handle: "sam" }]);
  });
});

/** The `@all` pills in rendered HTML. */
const pills = (html: string) =>
  [...html.matchAll(/<span data-pier-mention="([^"]+)" data-pier-mention-all="(\d+)" title="([^"]+)" class="([^"]+)">([^<]+)<\/span>/g)].map(
    ([, mention, count, title, className, text]) => ({ mention, count, title, self: className === INLINE_MENTION_SELF.replace("cursor-pointer", "cursor-default"), text }),
  );

describe("@all in a message (T-402)", () => {
  const mentioned = new Map([["tibo", { handle: "tibo", display_name: "Tibo" }]]);

  it("shows a person's @all as a mention of everyone it reached, opening nobody's direct conversation", () => {
    const html = rendered(
      createElement(Markdown, {
        text: "@ALL and @tibo, not `@all` nor @allison",
        mentions: { actors: mentioned, myHandle: "marlow", everyone: { count: 3, me: true } },
      }),
    );
    expect(pills(html)).toEqual([{ mention: "self", count: "3", title: "Everyone in this channel: 3 members", self: true, text: "@ALL" }]);
    expect(html).not.toContain("#/dm/all");
    expect(html).toContain('data-finger-trigger="tibo"');
    expect(html).toContain("<code>@all</code>");
  });

  it("leaves @all as text where no @all was worked out: an agent's, a direct message's, one sent before T-402", () => {
    const html = rendered(createElement(Markdown, { text: "@all and @tibo", mentions: { actors: mentioned, myHandle: "marlow" } }));
    expect(pills(html)).toEqual([]);
    expect(html).toContain("@all and");
  });

  it("reads the count and the reader from the message", () => {
    expect(everyoneMentionOf({ mentions: ["me", "you"], mentions_all: 2 }, "me")).toEqual({ count: 2, me: true });
    expect(everyoneMentionOf({ mentions: ["you"], mentions_all: 1 }, "me")).toEqual({ count: 1, me: false });
    expect(everyoneMentionOf({ mentions: ["you"] }, "me")).toBeUndefined();
  });
});

/** Rendered HTML with each mention's avatar folded back into its `@` (T-928), to compare the text people read. */
const withoutFaces = (html: string) => html.replace(/<span aria-hidden="true" data-mention-face="true"[^>]*>[\s\S]*?<span class="text-\[0px\]">@<\/span>/g, "@");
