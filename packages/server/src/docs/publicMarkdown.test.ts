import { describe, expect, it } from "vitest";

import {
  inspectPublicMarkdown,
  renderPublicMarkdownBody,
  renderPublicMarkdownTextBody,
  renderPublicPreviewDocument,
  renderPublicPreviewErrorText,
  renderPublicPreviewNotFound,
  renderPublicPreviewNotFoundText,
  renderPublicPreviewText,
} from "./publicMarkdown.ts";

describe("publicMarkdown renderer", () => {
  it("escapes raw HTML and script tags verbatim in title, byline, and body", () => {
    const html = renderPublicPreviewDocument({
      title: 'Design <script>alert("t")</script>',
      byline: '<img src=x onerror="alert(1)"> Team',
      content: 'Paragraph with <script>alert(1)</script> and <iframe src="https://evil.example"></iframe>.',
    });

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; Team");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("degrades links, reference links, and images to reviewed text without emitting URLs or tags", () => {
    const markdown = [
      "Read [our architecture note](https://secret.internal/hidden-path) and [ref link][r1].",
      "",
      "![System overview](https://cdn.internal/private-diagram.png)",
      "![](https://cdn.internal/unnamed.png)",
      "",
      "[r1]: https://secret.internal/ref-only",
      "[unused]: /api/attachments/abc/file.pdf",
    ].join("\n");

    const body = renderPublicMarkdownBody(markdown);
    expect(body).toContain("our architecture note");
    expect(body).toContain("ref link");
    expect(body).toContain("System overview");
    expect(body).toContain("[image]");
    expect(body).not.toMatch(/<a[\s>]|<img[\s>]|href=|src=/i);
    expect(body).not.toContain("secret.internal");
    expect(body).not.toContain("cdn.internal");
    expect(body).not.toContain("private-diagram.png");
    expect(body).not.toContain("/api/attachments/");
  });

  it("renders GFM tables, lists, task lists, code blocks, and footnotes safely without forms or anchors", () => {
    const markdown = [
      "## Summary",
      "",
      "- [x] Shipped",
      "- [ ] Next",
      "",
      "| Col A | Col B |",
      "| :--- | ---: |",
      "| one | 2 |",
      "",
      "```ts",
      "const x = 1 < 2 && 3 > 2;",
      "```",
      "",
      "Note[^1].",
      "",
      "[^1]: Footnote body.",
    ].join("\n");

    const body = renderPublicMarkdownBody(markdown);
    expect(body).toContain("<h2>Summary</h2>");
    expect(body).toContain("[x]");
    expect(body).toContain("[ ]");
    expect(body).toContain("<table>");
    expect(body).toContain('class="pub-align-right"');
    expect(body).toContain("<pre><code>const x = 1 &lt; 2 &amp;&amp; 3 &gt; 2;</code></pre>");
    expect(body).toContain("Footnote body.");
    expect(body).not.toMatch(/<input|<form|<a[\s>]|<script/i);
  });

  it("emits noindex and no-referrer meta tags, omits empty byline, and loads no remote assets", () => {
    const html = renderPublicPreviewDocument({ title: "Public Note", content: "Hello world.", byline: null });
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).not.toContain('class="pub-byline"');
    expect(html).not.toMatch(/<link|<script|<iframe|<img|<a[\s>]/i);

    const notFound = renderPublicPreviewNotFound();
    expect(notFound).toContain('<meta name="robots" content="noindex">');
    expect(notFound).toContain("This page is not available.");
  });

  it("inspects links, images, hidden reference definitions, and fenced code block lines for preflight", () => {
    const markdown = [
      "Intro [click](https://example.internal/a) and ![pic](/api/attachments/1/a.png).",
      "",
      "```sh",
      "echo secret",
      "```",
      "",
      "[hidden]: https://hidden.fly.dev/secret",
    ].join("\n");

    const inspected = inspectPublicMarkdown(markdown);
    expect(inspected.links).toEqual([{ label: "click", target: "https://example.internal/a", title: null, line: 1 }]);
    expect(inspected.images).toEqual([{ label: "pic", target: "/api/attachments/1/a.png", title: null, line: 1 }]);
    expect(inspected.definitions).toEqual([{ identifier: "hidden", target: "https://hidden.fly.dev/secret", title: null, line: 7 }]);
    expect(inspected.codeBlockLines.has(4)).toBe(true);
    expect(inspected.codeBlockLines.has(1)).toBe(false);
  });

  it("emits a static in-page ToC for >= 3 sections where every anchor points to a unique heading while still degrading user links", () => {
    const markdown = [
      "# 对外长文标题",
      "",
      "> 摘要导言段落",
      "> ## 引用里的标题不进目录",
      "",
      "## 一、缘起（[内部参考](https://secret.internal/notes)）",
      "",
      "正文里的 [外部链接](https://secret.internal/body) 依然降级为纯文字。",
      "",
      "```md",
      "## 代码块里的伪标题",
      "```",
      "",
      "## 二、设计取舍",
      "### 共识",
      "第一处共识。",
      "### 共识",
      "第二处同名小节。",
    ].join("\n");

    const html = renderPublicPreviewDocument({
      title: "对外长文标题",
      content: markdown,
      byline: "Pier Team",
    });

    // User links remain degraded to reviewed plain text with zero leaked URLs.
    expect(html).not.toContain("secret.internal");
    expect(html).toContain('<span class="pub-link">外部链接</span>');
    expect(html).not.toContain("代码块里的伪标题</a>");
    expect(html).not.toContain("引用里的标题不进目录</a>");
    expect(html).not.toMatch(/<script|<iframe|<img[\s>]|<form/i);

    // Every <a> in the entire document must be an in-page #sec-... ToC link pointing to a unique heading id in .pub-body.
    const anchorHrefs = Array.from(html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi), (match) => match[1] ?? "");
    expect(anchorHrefs.length).toBe(8); // 4 sections * 2 navs (mobile <details> + desktop <aside>)
    for (const href of anchorHrefs) {
      expect(href).toMatch(/^#sec-[\p{L}\p{N}-]+$/u);
    }

    const bodyHtml = html.split('<article class="pub-body">')[1]?.split("</article>")[0] ?? "";
    expect(bodyHtml).not.toMatch(/<a[\s>]/i);

    const uniqueTargets = [...new Set(anchorHrefs.map((href) => href.slice(1)))];
    expect(uniqueTargets).toEqual([
      "sec-一-缘起-内部参考",
      "sec-二-设计取舍",
      "sec-共识",
      "sec-共识-2",
    ]);
    for (const targetId of uniqueTargets) {
      const escaped = targetId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const idMatches = bodyHtml.match(new RegExp(`\\bid="${escaped}"`, "g")) ?? [];
      expect(idMatches, `heading id="${targetId}" must occur exactly once in .pub-body`).toHaveLength(1);
    }
  });

  it("includes a valid HTML5 View-Source harbour lighthouse comment and zero-anchor print/screen colophon", () => {
    const html = renderPublicPreviewDocument({
      title: "Harbour Memo",
      content: "Clear water ahead.",
      byline: "Pier Crew",
    });

    expect(html.startsWith("<!doctype html>\n<!--\n")).toBe(true);
    const commentBody = html.split("<!--")[1]?.split("-->")[0] ?? "";
    expect(commentBody).toContain("Pier public memo · append .txt for plain text");
    expect(commentBody).toContain("====|=======|====");
    // HTML5 comments must not contain `--`, `<`, or `>` inside the comment body.
    expect(commentBody).not.toContain("--");
    expect(commentBody).not.toMatch(/[<>]/);

    expect(html).toContain('class="pub-colophon"');
    expect(html).toContain("Plain-text twin: append <code>.txt</code> to this URL");
    expect(html).toContain("@media print");
    expect(html).not.toMatch(/<a[\s>]/i);
  });

  it("renders RFC/memo plain-text twins from the same sanitized AST with degraded links/images, CJK tables, ToC, code, and footnotes", () => {
    const markdown = [
      "# 对外长文标题",
      "",
      "> 摘要导言 [内部文档](https://secret.internal/summary)",
      "",
      "## 一、缘起（[内部参考](https://secret.internal/notes)）",
      "",
      "Read [our architecture note](https://secret.internal/hidden-path) and [ref link][r1][^1].",
      "",
      "![System overview](https://cdn.internal/private-diagram.png)",
      "![](https://cdn.internal/unnamed.png)",
      "",
      "- [x] Shipped `v1`",
      "- [ ] Next step",
      "",
      "| 项目 | Count |",
      "| :--- | ---: |",
      "| 节点 [A](https://secret.internal/cell) | 42 |",
      "",
      "```ts",
      "const ok = 1 < 2 && 3 > 2;",
      "```",
      "",
      "## 二、设计取舍",
      "### 共识",
      "保持极简。",
      "",
      "[r1]: https://secret.internal/ref-only",
      "[unused]: /api/attachments/abc/file.pdf",
      "[^1]: Footnote with [hidden target](https://secret.internal/fn).",
    ].join("\n");

    const txt = renderPublicPreviewText({
      title: "对外长文标题",
      content: markdown,
      byline: "Pier Team",
    });

    expect(txt.startsWith("PIER PUBLIC MEMO\n========================================================================\n")).toBe(
      true,
    );
    expect(txt.endsWith("\n")).toBe(true);
    expect(txt).toContain("Title:   对外长文标题\nAuthor:  Pier Team");
    expect(txt).toContain("Contents\n\n  - 一、缘起（内部参考）\n  - 二、设计取舍\n    - 共识");
    expect(txt).toContain("对外长文标题\n============");
    expect(txt).toContain("> 摘要导言 内部文档");
    expect(txt).toContain("Read our architecture note and ref link[1].");
    expect(txt).toContain("[System overview]");
    expect(txt).toContain("[image]");
    expect(txt).toContain("- [x] Shipped `v1`\n- [ ] Next step");
    expect(txt).toContain("| 项目   | Count |");
    expect(txt).toContain("| 节点 A |    42 |");
    expect(txt).toContain("    const ok = 1 < 2 && 3 > 2;");
    expect(txt).toContain("Notes\n\n  [1] Footnote with hidden target.");
    expect(txt).toContain("End of Pier public memo\n");

    // Zero URLs, attachment paths, or reference definitions may leak into plain text.
    expect(txt).not.toContain("secret.internal");
    expect(txt).not.toContain("cdn.internal");
    expect(txt).not.toContain("private-diagram.png");
    expect(txt).not.toContain("/api/attachments/");
    expect(txt).not.toContain("&lt;");

    // Empty body and omitted byline render cleanly.
    const minimal = renderPublicPreviewText({ title: "Minimal Note", content: "   ", byline: "   " });
    expect(minimal).toContain("Title:   Minimal Note");
    expect(minimal).not.toContain("Author:");
    expect(minimal).toContain("(This preview has no body text.)");

    expect(renderPublicMarkdownTextBody("Simple **bold** text.")).toBe("Simple bold text.");
    expect(renderPublicPreviewNotFoundText()).toContain("Status:  404 Not Found");
    expect(renderPublicPreviewErrorText()).toContain("Status:  500 Unavailable");
  });

  it("caps plain-text table column/row padding and footnote hanging indents so wide headers cannot quadratically amplify output", () => {
    const hugeHeader = "H".repeat(88_000);
    const rows = Array.from({ length: 1_998 }, () => "| x |");
    const craftedTable = [`| ${hugeHeader} |`, "| --- |", ...rows].join("\n");

    const txt = renderPublicPreviewText({
      title: "Bounded Table Padding",
      content: craftedTable,
      byline: null,
    });

    // Without padding caps, 88,000 * 1,998 would expand a ~100 KB input to ~176 MB.
    expect(txt.length).toBeLessThan(250_000);
    expect(txt).toContain(hugeHeader);

    const longFnLabel = "fn".repeat(4_000);
    const multiParagraphFootnote = [
      `Ref[^${longFnLabel}].`,
      "",
      `[^${longFnLabel}]: First line.`,
      "",
      ...Array.from({ length: 200 }, (_, i) => `    Continuation paragraph ${i}.`),
    ].join("\n");
    const fnTxt = renderPublicPreviewText({
      title: "Bounded Footnote Indent",
      content: multiParagraphFootnote,
      byline: null,
    });
    expect(fnTxt.length).toBeLessThan(50_000);

    // 500 nested `>` blockquote markers + 2,000 lazy-continuation lines (~4.5 KB input)
    // and 200 nested `- ` list markers + 2,000 lazy-continuation lines render in a single pass.
    const lazyLines = Array.from({ length: 2_000 }, (_, i) => `l${i}`).join("\n");
    const deepQuotes = `${">".repeat(500)} start\n${lazyLines}`;
    const quoteStarted = performance.now();
    const quoteTxt = renderPublicPreviewText({
      title: "Bounded Deep Blockquotes",
      content: deepQuotes,
      byline: null,
    });
    const quoteElapsedMs = performance.now() - quoteStarted;
    expect(quoteTxt.length).toBeLessThan(60_000);
    expect(quoteElapsedMs).toBeLessThan(250);
    expect(quoteTxt).toContain("> > > > > > > > start");

    const deepLists = `${"- ".repeat(200)}item\n${lazyLines}`;
    const listStarted = performance.now();
    const listTxt = renderPublicPreviewText({
      title: "Bounded Deep Lists",
      content: deepLists,
      byline: null,
    });
    const listElapsedMs = performance.now() - listStarted;
    expect(listTxt.length).toBeLessThan(60_000);
    expect(listElapsedMs).toBeLessThan(250);
  });
});
