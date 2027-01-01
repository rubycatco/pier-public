import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";

import type { DocHastNode } from "@pier/editor/passages";

import {
  activeTocSlugFromTops,
  allocateUniqueSlug,
  createDocReadingScope,
  extractDocOutline,
  findHeadingForSectionParam,
  resolveCommentAnchor,
  slugifyHeadingBase,
} from "./toc.ts";

describe("Doc outline, ToC slugs, scroll-spy, and comment anchor resolution", () => {
  it("follows the manual's outline numbers while preserving numeric slugs and duplicate headings", () => {
    const content = "# Title\n\n## 2\n\nSubtitle\n---\n\n```\n## Example\n```\n\n  ### Scope\n\n### Scope";
    const { headings } = extractDocOutline(content);
    const jump = (section: string) => findHeadingForSectionParam(headings, section, content)?.slug;
    expect(jump("2")).toBe("2");
    expect(jump("§1")).toBe("2");
    expect(jump("§2")).toBe("scope");
    expect(jump("§3")).toBe("scope-2");
    expect(jump("§4")).toBeUndefined();
  });

  it("builds clean Unicode slugs without @-mentions and deduplicates collisions", () => {
    expect(slugifyHeadingBase("需要 @marlow 拍板")).toBe("需要-marlow-拍板");
    expect(slugifyHeadingBase("@max")).toBe("max");
    expect(slugifyHeadingBase("现状（main，2026-12-07）")).toBe("现状-main-2026-12-07");
    expect(slugifyHeadingBase("S2.1 同一个 agent 的会话")).toBe("s2-1-同一个-agent-的会话");
    expect(slugifyHeadingBase("??? --- !!!")).toBe("section");

    const used = new Set<string>();
    expect(allocateUniqueSlug("共识", used)).toBe("共识");
    expect(allocateUniqueSlug("共识 2", used)).toBe("共识-2");
    expect(allocateUniqueSlug("共识", used)).toBe("共识-3");
  });

  it("extracts top-level headings from Markdown AST while ignoring code fences and blockquotes, and omits a lone leading H1", () => {
    const markdown = [
      "# 外部观察员：观测与反馈闭环",
      "",
      "> **暂停**：恢复时从「需要 @marlow 拍板」继续。",
      "> ## 引用里的标题不入目录",
      "",
      "## 现状（`main`，2026-12-07）",
      "",
      "```md",
      "## 代码块里的示例标题不入目录",
      "### 也不入目录",
      "```",
      "",
      "## 汇总（[链接](https://example.com)）",
      "### 共识",
      "### 需要 @marlow 拍板",
      "#### 细节四级标题",
    ].join("\n");

    const outline = extractDocOutline(markdown);
    expect(outline.showToc).toBe(true);
    expect(outline.omittedLeadingH1Slug).toBe("外部观察员-观测与反馈闭环");
    expect(outline.headings.map((h) => [h.depth, h.text, h.slug])).toEqual([
      [1, "外部观察员：观测与反馈闭环", "外部观察员-观测与反馈闭环"],
      [2, "现状（main，2026-12-07）", "现状-main-2026-12-07"],
      [2, "汇总（链接）", "汇总-链接"],
      [3, "共识", "共识"],
      [3, "需要 @marlow 拍板", "需要-marlow-拍板"],
      [4, "细节四级标题", "细节四级标题"],
    ]);

    expect(outline.toc.map((item) => [item.depth, item.indent, item.text, item.slug])).toEqual([
      [2, 0, "现状（main，2026-12-07）", "现状-main-2026-12-07"],
      [2, 0, "汇总（链接）", "汇总-链接"],
      [3, 1, "共识", "共识"],
      [3, 1, "需要 @marlow 拍板", "需要-marlow-拍板"],
    ]);

    expect(findHeadingForSectionParam(outline.headings, "需要-marlow-拍板")?.text).toBe("需要 @marlow 拍板");
    expect(findHeadingForSectionParam(outline.headings, "需要 @marlow 拍板")?.slug).toBe("需要-marlow-拍板");
  });

  it("hides ToC chrome on short Docs (< 3 sections) while keeping multiple H1s when used as sections", () => {
    const shortDoc = "# 速查卡\n\n## 角色\n内容\n\n## 术语\n内容";
    const shortOutline = extractDocOutline(shortDoc);
    expect(shortOutline.toc).toHaveLength(2);
    expect(shortOutline.showToc).toBe(false);

    const multiH1 = "# 第一章\n\n# 第二章\n\n# 第三章";
    const multiH1Outline = extractDocOutline(multiH1);
    expect(multiH1Outline.omittedLeadingH1Slug).toBeNull();
    expect(multiH1Outline.showToc).toBe(true);
    expect(multiH1Outline.toc.map((item) => [item.text, item.indent])).toEqual([
      ["第一章", 0],
      ["第二章", 0],
      ["第三章", 0],
    ]);
  });

  it("picks the active section during scroll-spy, including preamble and bottom-of-page short sections", () => {
    const tops = [
      { slug: "s1", top: 120 },
      { slug: "s2", top: 420 },
      { slug: "s3", top: 700 },
    ];
    expect(activeTocSlugFromTops(tops, { thresholdPx: 56 })).toBeUndefined();

    expect(
      activeTocSlugFromTops(
        [
          { slug: "s1", top: -240 },
          { slug: "s2", top: 24 },
          { slug: "s3", top: 310 },
        ],
        { thresholdPx: 56 },
      ),
    ).toBe("s2");

    // When scrolled all the way to the bottom, a short final section visible in the upper viewport becomes active.
    expect(
      activeTocSlugFromTops(
        [
          { slug: "s1", top: -500 },
          { slug: "s2", top: -40 },
          { slug: "s3", top: 260 },
        ],
        { thresholdPx: 56, atBottom: true, viewportHeight: 800 },
      ),
    ).toBe("s3");
  });

  it("resolves live comment quotes, unique surviving sections on edited text, and disables jumping for deleted or duplicate-named sections", () => {
    const markdown = [
      "# D-7 标题",
      "",
      "> 状态说明段落",
      "",
      "## 方案 A",
      "### 共识",
      "第一段内容。",
      "",
      "## 方案 B",
      "### 共识",
      "第二段内容。",
      "",
      "## 需要 `marlow` 拍板",
      "拍板清单。",
    ].join("\n");

    const outline = extractDocOutline(markdown);

    // 1. Live quote inside "## 需要 `marlow` 拍板": jumps to exact quote block with section label.
    const quoteText = "拍板清单。";
    const start = markdown.indexOf(quoteText);
    const live = resolveCommentAnchor(
      { quote: quoteText, heading: "需要 `marlow` 拍板", start, end: start + quoteText.length, changed_in_version: null },
      outline,
    );
    expect(live).toEqual({
      kind: "quote",
      start,
      end: start + quoteText.length,
      sectionLabel: "需要 marlow 拍板",
    });

    // 2. Edited quote (`changed_in_version: 8`) whose section uniquely survives: offers section jump + keeps version notice.
    const uniqueSurviving = resolveCommentAnchor(
      { quote: "旧的拍板文字", heading: "需要 `marlow` 拍板", start: null, end: null, changed_in_version: 8 },
      outline,
    );
    expect(uniqueSurviving).toEqual({
      kind: "section",
      headingSlug: "需要-marlow-拍板",
      sectionLabel: "需要 marlow 拍板",
    });

    // 3. Edited quote whose section was deleted/renamed: keeps version notice + section name, no jump.
    const deletedSection = resolveCommentAnchor(
      { quote: "已删小节里的旧句子", heading: "已删除的小节（`v3`）", start: null, end: null, changed_in_version: 9 },
      outline,
    );
    expect(deletedSection).toEqual({
      kind: "stale",
      sectionLabel: "已删除的小节（v3）",
    });

    // 4. Edited quote under a duplicate-named heading ("共识" appears twice): keeps version notice, no ambiguous jump.
    const duplicateHeading = resolveCommentAnchor(
      { quote: "某个共识里的旧句子", heading: "共识", start: null, end: null, changed_in_version: 10 },
      outline,
    );
    expect(duplicateHeading).toEqual({
      kind: "stale",
      sectionLabel: "共识",
    });
  });

  it("attaches each open comment badge to a single valid HTML host element in the sanitized HAST tree", () => {
    const markdown = [
      "# Title",
      "",
      "> Summary quote block",
      "",
      "## Section One",
      "",
      "- tight item alpha",
      "- tight item beta",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| cell alpha | cell beta |",
    ].join("\n");

    const outline = extractDocOutline(markdown);
    const quoteOf = (needle: string, number: number) => {
      const start = markdown.indexOf(needle);
      return { number, start, end: start + needle.length };
    };
    const scope = createDocReadingScope(outline, [
      quoteOf("Summary quote block", 3),
      quoteOf("tight item beta", 5),
      quoteOf("cell beta", 7),
    ]);

    const badgeAssignments: [string, readonly number[]][] = [];
    const headingIds: string[] = [];

    renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm],
          rehypePlugins: [rehypeSanitize, scope.plugin as () => (tree: unknown) => void],
          components: {
            h1: ({ node, children }) => {
              const h = scope.headingFor(node as DocHastNode | undefined);
              if (h !== undefined) headingIds.push(h.domId);
              return React.createElement("h1", { id: h?.domId }, children);
            },
            h2: ({ node, children }) => {
              const h = scope.headingFor(node as DocHastNode | undefined);
              if (h !== undefined) headingIds.push(h.domId);
              return React.createElement("h2", { id: h?.domId }, children);
            },
            blockquote: ({ node, children }) => {
              const b = scope.blockFor(node as DocHastNode | undefined);
              if (b !== undefined && b.commentNumbers.length > 0) badgeAssignments.push(["blockquote", b.commentNumbers]);
              return React.createElement("blockquote", null, children);
            },
            p: ({ node, children }) => {
              const b = scope.blockFor(node as DocHastNode | undefined);
              if (b !== undefined && b.commentNumbers.length > 0) badgeAssignments.push(["p", b.commentNumbers]);
              return React.createElement("p", null, children);
            },
            li: ({ node, children }) => {
              const b = scope.blockFor(node as DocHastNode | undefined);
              if (b !== undefined && b.commentNumbers.length > 0) badgeAssignments.push(["li", b.commentNumbers]);
              return React.createElement("li", null, children);
            },
            td: ({ node, children }) => {
              const b = scope.blockFor(node as DocHastNode | undefined);
              if (b !== undefined && b.commentNumbers.length > 0) badgeAssignments.push(["td", b.commentNumbers]);
              return React.createElement("td", null, children);
            },
          },
        },
        markdown,
      ),
    );

    expect(headingIds).toEqual(["doc-sec-title", "doc-sec-section-one"]);
    // Each comment lands on exactly one valid inline host (`p`, `li`, `td`) — never duplicated onto parent `blockquote` or `tr`.
    expect(badgeAssignments).toEqual([
      ["p", [3]],
      ["li", [5]],
      ["td", [7]],
    ]);
  });
});
