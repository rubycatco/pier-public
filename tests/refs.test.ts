/**
 * The page links references and the server counts them as back-references (T-212). Both use the grammar in
 * `@pier/shared/protocol` refs.ts, but each walks the Markdown its own way (the page splits text nodes into
 * links, the server collects), so both answer the same cases here: what the page links is what the server counts.
 */

import { describe, expect, it } from "vitest";

import { formatRef, parseRef, refsInText } from "../packages/shared/src/protocol/refs.ts";
import { excerpt, lineReferring, messageRef } from "../packages/server/src/refs/refs.ts";
import { parseMarkdown } from "../packages/web/src/messages/mention.ts";
import { pierRefs, pierRefTag, type MdastNode } from "../packages/web/src/messages/pierRefs.ts";

/** The viewer of the page, one of the two of `dm:carol+pick`. */
const VIEWER = "carol";

const CASES: readonly { readonly name: string; readonly text: string; readonly refs: readonly string[] }[] = [
  { name: "Tasks and Docs", text: "See T-12, (T-33), 把T-40放回todo和D-2。", refs: ["T-12", "T-33", "T-40", "D-2"] },
  { name: "a message of a Task or a Doc", text: "见 T-12:5 和 D-3:7, 还有 [source: T-23:11].", refs: ["T-12:5", "D-3:7", "T-23:11"] },
  { name: "a channel's message and a reply in its thread", text: "来源 #dev:139，见 #general:12:3: 定稿", refs: ["#dev:139", "#general:12:3"] },
  { name: "a direct message and a reply under it", text: "dm:carol+pick:110 和 dm:carol+pick:110:2", refs: ["dm:carol+pick:110", "dm:carol+pick:110:2"] },
  { name: "a colon after a whole Task still ends it", text: "T-12: done, T-12:abc", refs: ["T-12", "T-12"] },
  {
    name: "no reply of a reply, no leading zeros, no fourth level",
    text: "T-12:5:3 T-12:05 #dev:12:3:4 #dev:12:03 dm:carol+pick:110:2:1 dm:carol+pick:110:02",
    refs: [],
  },
  {
    name: "longer numbers are no reference at all",
    text: "T-1234567890123456 T-12:1234567890123456 #dev:1234567890123456 dm:carol+pick:1234567890123456 #dev:1:1234567890123456",
    refs: [],
  },
  { name: "the longest numbers still are", text: "T-123456789012345:123456789012345", refs: ["T-123456789012345:123456789012345"] },
  { name: "inline code is no reference", text: "执行 `pier read T-12:5` 后看 T-13", refs: ["T-13"] },
  { name: "a code block is no reference", text: "```sh\npier read '#dev:12:3'\n```\n见 D-4", refs: ["D-4"] },
  { name: "a link is no reference", text: "[custom T-15 link](https://example.com/T-15) and [x](#/t/T-18) https://example.com/T-19", refs: [] },
  { name: "a quote keeps Tasks and channels", text: "> 来源 #dev:134 和 T-7:2", refs: ["#dev:134", "T-7:2"] },
  { name: "a quote leaves a dm citation as text", text: "> dm:carol+pick:110 说过\n\ndm:carol+pick:111", refs: ["dm:carol+pick:111"] },
  { name: "a dm citation not in alphabetical order is none", text: "dm:pick+carol:110", refs: [] },
  { name: "emphasis is still prose", text: "**T-12:5** and _D-2_", refs: ["T-12:5", "D-2"] },
  {
    name: "an escape or a character reference renders, and counts, as the character",
    text: "T\\-12 and T&#45;13:2, &num;dev:12:3 and dm&colon;carol&#x2B;pick:7",
    refs: ["T-12", "T-13:2", "#dev:12:3", "dm:carol+pick:7"],
  },
  {
    name: "text cut off a bare address at Chinese punctuation stays no reference, as the address took it",
    text: "（https://x.com/#/t/T-236）：见T-5，https://y.com/a，T-6",
    refs: [],
  },
  { name: "a reference before a bare address still is one", text: "见 T-5，https://x.com/a", refs: ["T-5"] },
  { name: "paths, versions and fragments are none", text: "pier/T-40 T-40/pier GPT-4 T-12.md https://x.dev/page#dev:1 #DEV:12", refs: [] },
];

function linkedRefs(node: MdastNode, out: string[] = []): string[] {
  if (node.type === "link") {
    const label = node.children?.map((child) => child.value ?? "").join("") ?? "";
    if (pierRefTag(node.url, label, { myHandle: VIEWER }) !== undefined) out.push(label);
    return out;
  }
  for (const child of node.children ?? []) linkedRefs(child, out);
  return out;
}

describe("references: the page links what the server counts", () => {
  for (const { name, text, refs } of CASES) {
    it(name, () => {
      // As the page renders it: remark-gfm and `autolinkEnd` (both in `parseMarkdown`), then `pierRefs`.
      const tree = parseMarkdown(text) as MdastNode;
      pierRefs({ myHandle: VIEWER })(tree);
      expect(linkedRefs(tree)).toEqual(refs);
      for (const ref of new Set(refs)) {
        expect(lineReferring(text, new Set([ref])), ref).toBeDefined();
      }
      // What the page leaves as text the server does not count either.
      for (const each of refsInText(text)) {
        const written = formatRef(each.ref);
        if (!refs.includes(written)) expect(lineReferring(text, new Set([written])), written).toBeUndefined();
      }
    });
  }

  it("counts T-42 only for T-42, not for T-420 or T-4", () => {
    expect(lineReferring("见 T-420 和 T-4", new Set(["T-42"]))).toBeUndefined();
    expect(lineReferring("第一行\n见 T-420 和 T-42 吧", new Set(["T-42"]))).toBe("见 T-420 和 T-42 吧");
  });
});

describe("parseRef and formatRef", () => {
  it("read a whole reference in either case and write it back the one way", () => {
    expect(parseRef("t-42")).toEqual({ kind: "task", number: 42 });
    expect(parseRef("D-12:5")).toEqual({ kind: "doc", number: 12, seq: 5 });
    expect(parseRef("#General:12:3")).toEqual({ kind: "channel", name: "general", seq: 12, reply: 3 });
    expect(parseRef("dm:alice+bob:7:2")).toEqual({ kind: "dm", first: "alice", second: "bob", seq: 7, reply: 2 });
    for (const text of ["T-42", "D-12:5", "#general", "#general:12", "#general:12:3", "dm:alice+bob:7", "dm:alice+bob:7:2"]) {
      expect(formatRef(parseRef(text)!)).toBe(text);
    }
    for (const text of ["T-42 x", "@bob:7", "dm:bob+alice:7", "#123", "T-0", "general:12"]) {
      expect(parseRef(text), text).toBeUndefined();
    }
  });
});

describe("how the server names a source", () => {
  it("writes a direct conversation's message the same for both of its two, anything else by its target", () => {
    expect(messageRef("@bob", 7, "alice")).toBe("dm:alice+bob:7");
    expect(messageRef("@alice", 7, "bob")).toBe("dm:alice+bob:7");
    expect(messageRef("@bob:7", 2, "alice")).toBe("dm:alice+bob:7:2");
    expect(messageRef("T-50", 4, "alice")).toBe("T-50:4");
    expect(messageRef("#general:12", 3, "alice")).toBe("#general:12:3");
    expect(messageRef("0b6f6a4e-0000-4000-8000-000000000001", 3, "alice")).toBe("0b6f6a4e-0000-4000-8000-000000000001:3");
  });

  it("shortens a long line around the reference", () => {
    const line = `${"a".repeat(300)} T-42 ${"b".repeat(300)}`;
    const short = excerpt(line, "T-42");
    expect(short).toContain("T-42");
    expect(short.startsWith("…") && short.endsWith("…")).toBe(true);
    expect(excerpt("short T-42", "T-42")).toBe("short T-42");
  });
});
