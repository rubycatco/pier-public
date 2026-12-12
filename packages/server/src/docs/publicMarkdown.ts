/**
 * Safe, standalone HTML and plain-text RFC-memo rendering for Doc public previews (T-68, T-173).
 *
 * Parses Markdown with the same `remark-parse` + `remark-gfm` stack the server
 * already uses for Doc blocks, then serializes the AST directly to static HTML or plain text:
 * - Zero scripts, iframes, forms, or remote resources.
 * - Raw HTML in Markdown is always escaped in HTML and emitted literally in `text/plain`.
 * - v1 degrades all user links and images in the Markdown body to reviewed plain text:
 *   no user `<a>`, no user `href`, no `<img>`, no `src`, and reference definitions never appear in output.
 * - Long documents (`>= 3` top-level `h1`–`h3` sections) receive a zero-script Table of Contents
 *   generated solely from the approved Markdown AST (`href="#sec-<slug>"` -> unique `id="sec-<slug>"` in HTML).
 * - Used identically for the visitor routes (`/p/:token`, `/p/:token.txt`) and the owner/reviewer
 *   preview shown before approval.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { DegradedMarkdownTargetDto } from "@pier/shared/protocol";

const parser = unified().use(remarkParse).use(remarkGfm);

/** Minimal structural shape of mdast nodes produced by remark-parse + remark-gfm. */
interface MdastNode {
  readonly type: string;
  readonly value?: string;
  readonly url?: string;
  readonly alt?: string | null;
  readonly title?: string | null;
  readonly depth?: number;
  readonly ordered?: boolean | null;
  readonly start?: number | null;
  readonly checked?: boolean | null;
  readonly align?: readonly ("left" | "right" | "center" | null)[] | null;
  readonly identifier?: string;
  readonly label?: string | null;
  readonly children?: readonly MdastNode[];
  readonly position?: { readonly start?: { readonly line?: number } };
}

export interface RenderedTextBlock {
  readonly text: string;
  readonly line: number | null;
}

export interface InspectedMarkdown {
  readonly links: readonly (DegradedMarkdownTargetDto & { readonly title: string | null })[];
  readonly images: readonly (DegradedMarkdownTargetDto & { readonly title: string | null })[];
  readonly definitions: readonly { readonly identifier: string; readonly target: string; readonly title: string | null; readonly line: number | null }[];
  readonly codeBlockLines: ReadonlySet<number>;
  /**
   * Decoded, visitor-visible text blocks derived from the same mdast tree that
   * `renderPublicMarkdownBody` serializes (HTML entities decoded, backslash
   * escapes resolved, inline formatting flattened across phrasing nodes).
   */
  readonly renderedBlocks: readonly RenderedTextBlock[];
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function nodeLine(node: MdastNode): number | null {
  const line = node.position?.start?.line;
  return typeof line === "number" && line >= 1 ? line : null;
}

/** Plain text content inside a phrasing subtree, used for link labels in preflight summaries. */
function plainTextOf(node: MdastNode): string {
  if (typeof node.value === "string") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break") return " ";
  return (node.children ?? []).map(plainTextOf).join("");
}

/**
 * Visible text a visitor actually reads from a node, matching `renderPublicMarkdownBody`:
 * HTML entities and Markdown escapes are already decoded by remark-parse, inline formatting
 * (`strong`, `emphasis`, `delete`, `inlineCode`, `link`) collapses to contiguous text, images
 * become their alt text (or `[image]`), and reference definitions emit nothing.
 */
function visitorTextOf(node: MdastNode): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
    case "html":
      return node.value ?? "";
    case "image":
    case "imageReference": {
      const alt = (node.alt ?? "").trim();
      return alt === "" ? "[image]" : alt;
    }
    case "definition":
      return "";
    case "break":
      return "\n";
    case "footnoteReference": {
      const label = (node.label ?? node.identifier ?? "").trim();
      return label === "" ? "" : `[${label}]`;
    }
    default:
      return (node.children ?? []).map(visitorTextOf).join("");
  }
}

/**
 * Extracts link targets, image targets/alt text, reference definitions and code block
 * line numbers from Markdown so preflight scans every destination, including hidden definitions.
 */
export function inspectPublicMarkdown(content: string): InspectedMarkdown {
  const root = parser.parse(content) as unknown as MdastNode;
  const definitions: { readonly identifier: string; readonly target: string; readonly title: string | null; readonly line: number | null }[] = [];
  const defById = new Map<string, { readonly target: string; readonly title: string | null }>();

  const collectDefinitions = (node: MdastNode): void => {
    if (node.type === "definition" && typeof node.identifier === "string") {
      const id = node.identifier.toLowerCase();
      const target = node.url ?? "";
      const title = node.title ?? null;
      definitions.push({ identifier: id, target, title, line: nodeLine(node) });
      if (!defById.has(id)) defById.set(id, { target, title });
    }
    for (const child of node.children ?? []) collectDefinitions(child);
  };
  collectDefinitions(root);

  const links: (DegradedMarkdownTargetDto & { readonly title: string | null })[] = [];
  const images: (DegradedMarkdownTargetDto & { readonly title: string | null })[] = [];
  const codeBlockLines = new Set<number>();
  const renderedBlocks: RenderedTextBlock[] = [];

  // Track which line numbers sit inside fenced/indented code blocks so findings carry `code_block`.
  const lines = content.split("\n");
  const markCodeLines = (node: MdastNode): void => {
    const startLine = node.position?.start?.line;
    if (typeof startLine !== "number") return;
    const rawValueLines = (node.value ?? "").split("\n").length;
    // Fenced blocks have opening and closing fence lines around `value`.
    const endLine = Math.min(lines.length, startLine + rawValueLines + 2);
    for (let line = startLine; line <= endLine; line += 1) codeBlockLines.add(line);
  };

  const walk = (node: MdastNode): void => {
    if (node.type === "heading" || node.type === "paragraph" || node.type === "tableCell") {
      const text = visitorTextOf(node);
      if (text.trim() !== "") renderedBlocks.push({ text, line: nodeLine(node) });
    } else if (node.type === "code") {
      markCodeLines(node);
      const text = node.value ?? "";
      if (text.trim() !== "") renderedBlocks.push({ text, line: nodeLine(node) });
    } else if (node.type === "html") {
      // Standalone block HTML is rendered verbatim as escaped visible text.
      const text = node.value ?? "";
      if (text.trim() !== "") renderedBlocks.push({ text, line: nodeLine(node) });
    } else if (node.type === "link") {
      links.push({
        label: plainTextOf(node).trim(),
        target: node.url ?? "",
        title: node.title ?? null,
        line: nodeLine(node),
      });
    } else if (node.type === "linkReference") {
      const def = typeof node.identifier === "string" ? defById.get(node.identifier.toLowerCase()) : undefined;
      if (def !== undefined) {
        links.push({
          label: plainTextOf(node).trim(),
          target: def.target,
          title: def.title,
          line: nodeLine(node),
        });
      }
    } else if (node.type === "image") {
      images.push({
        label: (node.alt ?? "").trim(),
        target: node.url ?? "",
        title: node.title ?? null,
        line: nodeLine(node),
      });
    } else if (node.type === "imageReference") {
      const def = typeof node.identifier === "string" ? defById.get(node.identifier.toLowerCase()) : undefined;
      images.push({
        label: (node.alt ?? "").trim(),
        target: def?.target ?? "",
        title: def?.title ?? null,
        line: nodeLine(node),
      });
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);

  return { links, images, definitions, codeBlockLines, renderedBlocks };
}

/** Renders approved Markdown to static HTML with links and images degraded to plain text. */
export function renderPublicMarkdownBody(content: string): string {
  const root = parser.parse(content) as unknown as MdastNode;
  return serializePublicMarkdownAst(root);
}

interface PublicTocItem {
  readonly node: MdastNode;
  readonly depth: 1 | 2 | 3;
  readonly indent: 0 | 1 | 2;
  readonly slug: string;
  readonly text: string;
}

function slugifyPublicHeadingBase(text: string): string {
  const tokens = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return tokens === null || tokens.length === 0 ? "section" : tokens.join("-");
}

function allocatePublicSlug(text: string, used: Set<string>): string {
  const base = slugifyPublicHeadingBase(text);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function extractPublicToc(root: MdastNode): {
  readonly headingIds: ReadonlyMap<MdastNode, string>;
  readonly toc: readonly PublicTocItem[];
} {
  const usedSlugs = new Set<string>();
  const topH1To3: { readonly node: MdastNode; readonly depth: 1 | 2 | 3; readonly slug: string; readonly text: string }[] = [];

  for (const child of root.children ?? []) {
    if (child.type !== "heading") continue;
    const rawDepth = child.depth;
    if (typeof rawDepth !== "number" || rawDepth < 1 || rawDepth > 3) continue;
    const text = visitorTextOf(child).replace(/\s+/g, " ").trim() || "Untitled section";
    const slug = allocatePublicSlug(text, usedSlugs);
    topH1To3.push({ node: child, depth: rawDepth as 1 | 2 | 3, slug, text });
  }

  const h1Count = topH1To3.filter((item) => item.depth === 1).length;
  const filtered = h1Count === 1 && topH1To3[0]?.depth === 1 ? topH1To3.slice(1) : topH1To3;
  if (filtered.length < 3) {
    return { headingIds: new Map(), toc: [] };
  }

  const minDepth = filtered.reduce((min, item) => Math.min(min, item.depth), 3);
  const headingIds = new Map<MdastNode, string>();
  for (const item of topH1To3) {
    headingIds.set(item.node, `sec-${item.slug}`);
  }
  const toc: PublicTocItem[] = filtered.map((item) => ({
    ...item,
    indent: Math.min(2, Math.max(0, item.depth - minDepth)) as 0 | 1 | 2,
  }));
  return { headingIds, toc };
}

function serializePublicMarkdownAst(
  root: MdastNode,
  headingIds: ReadonlyMap<MdastNode, string> = new Map(),
): string {
  const footnotes: { readonly label: string; readonly html: string }[] = [];

  const renderChildren = (node: MdastNode): string => (node.children ?? []).map(renderNode).join("");

  const renderTable = (node: MdastNode): string => {
    const rows = node.children ?? [];
    if (rows.length === 0) return "";
    const align = node.align ?? [];
    const alignClass = (index: number): string => {
      const cellAlign = align[index];
      if (cellAlign === "center") return ' class="pub-align-center"';
      if (cellAlign === "right") return ' class="pub-align-right"';
      if (cellAlign === "left") return ' class="pub-align-left"';
      return "";
    };
    const renderRow = (row: MdastNode, tag: "th" | "td"): string => {
      const cells = (row.children ?? [])
        .map((cell, index) => `<${tag}${alignClass(index)}>${renderChildren(cell)}</${tag}>`)
        .join("");
      return `<tr>${cells}</tr>`;
    };
    const [head, ...body] = rows;
    const thead = head === undefined ? "" : `<thead>${renderRow(head, "th")}</thead>`;
    const tbody = body.length === 0 ? "" : `<tbody>${body.map((row) => renderRow(row, "td")).join("")}</tbody>`;
    return `<div class="pub-table-wrap"><table>${thead}${tbody}</table></div>`;
  };

  const renderNode = (node: MdastNode): string => {
    switch (node.type) {
      case "root":
        return renderChildren(node);
      case "heading": {
        const depth = typeof node.depth === "number" && node.depth >= 1 && node.depth <= 6 ? node.depth : 2;
        const id = headingIds.get(node);
        const idAttr = id === undefined ? "" : ` id="${escapeHtml(id)}"`;
        return `<h${depth}${idAttr}>${renderChildren(node)}</h${depth}>`;
      }
      case "paragraph":
        return `<p>${renderChildren(node)}</p>`;
      case "blockquote":
        return `<blockquote>${renderChildren(node)}</blockquote>`;
      case "list": {
        const items = node.children ?? [];
        const hasTasks = items.some((item) => item.checked === true || item.checked === false);
        if (node.ordered === true) {
          const start = typeof node.start === "number" && node.start !== 1 ? ` start="${node.start}"` : "";
          return `<ol${start}>${items.map(renderNode).join("")}</ol>`;
        }
        return `<ul${hasTasks ? ' class="pub-task-list"' : ""}>${items.map(renderNode).join("")}</ul>`;
      }
      case "listItem": {
        const marker =
          node.checked === true
            ? '<span class="pub-check pub-check-done" aria-label="checked">[x]</span> '
            : node.checked === false
              ? '<span class="pub-check" aria-label="unchecked">[ ]</span> '
              : "";
        return `<li>${marker}${renderChildren(node)}</li>`;
      }
      case "code":
        return `<pre><code>${escapeHtml(node.value ?? "")}</code></pre>`;
      case "inlineCode":
        return `<code>${escapeHtml(node.value ?? "")}</code>`;
      case "thematicBreak":
        return "<hr>";
      case "table":
        return renderTable(node);
      case "strong":
        return `<strong>${renderChildren(node)}</strong>`;
      case "emphasis":
        return `<em>${renderChildren(node)}</em>`;
      case "delete":
        return `<del>${renderChildren(node)}</del>`;
      case "break":
        return "<br>";
      case "text":
        return escapeHtml(node.value ?? "");
      case "html":
        // Raw HTML is never executed or interpreted: show it verbatim as escaped text.
        return escapeHtml(node.value ?? "");
      case "link":
      case "linkReference": {
        // v1 public previews degrade links to their reviewed visible text with no `<a>` or `href`.
        const inner = renderChildren(node);
        return inner === "" ? "" : `<span class="pub-link">${inner}</span>`;
      }
      case "image":
      case "imageReference": {
        // v1 public previews degrade images to reviewed alt text with no `<img>` or remote request.
        const alt = (node.alt ?? "").trim();
        return `<span class="pub-image">${escapeHtml(alt === "" ? "[image]" : alt)}</span>`;
      }
      case "definition":
        // Reference definitions are never emitted to visitor HTML.
        return "";
      case "footnoteReference": {
        const label = (node.label ?? node.identifier ?? "").trim();
        return label === "" ? "" : `<sup class="pub-fn">[${escapeHtml(label)}]</sup>`;
      }
      case "footnoteDefinition": {
        const label = (node.label ?? node.identifier ?? "").trim();
        footnotes.push({ label, html: renderChildren(node) });
        return "";
      }
      default:
        return renderChildren(node);
    }
  };

  const mainHtml = renderNode(root);
  if (footnotes.length === 0) return mainHtml;
  const footnoteItems = footnotes
    .map((note) => `<li><span class="pub-fn-label">[${escapeHtml(note.label)}]</span> ${note.html}</li>`)
    .join("");
  return `${mainHtml}<section class="pub-footnotes" aria-label="Footnotes"><hr><ol>${footnoteItems}</ol></section>`;
}

/** Self-contained CSS matching Pier's paper-and-ink reading aesthetic without any remote assets. */
const PUBLIC_PREVIEW_CSS = `
:root {
  color-scheme: light dark;
  --bg: #faf8f5;
  --surface: #f4f1ec;
  --border: #e4dfd6;
  --ink: #1e2430;
  --muted: #5d6472;
  --accent: #d96426;
  --accent-soft: #fbf1ea;
  --font-reading: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
  --font-code: ui-monospace, "SF Mono", Menlo, Consolas, "PingFang SC", "Noto Sans CJK SC", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #171a21;
    --surface: #11141a;
    --border: #2c3240;
    --ink: #ebeef5;
    --muted: #9aa3b4;
    --accent: #e57a42;
    --accent-soft: #261d18;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-reading);
  font-size: 17px;
  line-height: 1.8;
  -webkit-font-smoothing: antialiased;
}
.pub-page {
  /* About 40 Han characters to a line (40em at 17px; Chinese mixed with English, T-240), plus the page's padding. */
  max-width: calc(40em + 3rem);
  margin: 0 auto;
  padding: 3rem 1.5rem 4.5rem;
}
.pub-toc-side { display: none; }
.pub-toc-mobile {
  margin: 0 0 1.75rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif;
}
.pub-toc-mobile summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  min-height: 44px;
  padding: 0.55rem 0.9rem;
  cursor: pointer;
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--ink);
  user-select: none;
}
.pub-toc-count {
  font-weight: 400;
  font-size: 0.78rem;
  color: var(--muted);
}
.pub-toc-mobile nav {
  border-top: 1px solid var(--border);
  padding: 0.45rem 0.5rem 0.55rem;
  background: var(--bg);
  border-radius: 0 0 5px 5px;
}
.pub-toc-heading {
  margin: 0 0 0.55rem;
  padding: 0 0.5rem;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.pub-toc-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.pub-toc-list li + li { margin-top: 0.12rem; }
.pub-toc-link {
  display: block;
  padding: 0.35rem 0.5rem;
  border-left: 2px solid transparent;
  border-radius: 0 4px 4px 0;
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif;
  font-size: 0.82rem;
  line-height: 1.4;
  color: var(--muted);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.pub-toc-link:hover, .pub-toc-link:focus-visible {
  color: var(--ink);
  background: var(--surface);
  border-left-color: var(--accent);
}
.pub-toc-indent-1 { padding-left: 1.15rem; font-size: 0.79rem; }
.pub-toc-indent-2 { padding-left: 1.8rem; font-size: 0.76rem; }
@media (min-width: 68rem) {
  .pub-page-with-toc {
    max-width: calc(14rem + 3rem + 40em + 3rem);
    display: grid;
    grid-template-columns: 14rem minmax(0, 40em);
    gap: 3rem;
    align-items: start;
    justify-content: center;
  }
  .pub-toc-mobile { display: none; }
  .pub-toc-side {
    display: block;
    position: sticky;
    top: 2.5rem;
    max-height: calc(100vh - 5rem);
    overflow-y: auto;
    padding-right: 0.5rem;
    border-right: 1px solid var(--border);
  }
}
.pub-header {
  margin-bottom: 2rem;
  padding-bottom: 1.25rem;
  border-bottom: 1px solid var(--border);
}
.pub-title {
  margin: 0;
  font-size: 2rem;
  line-height: 1.3;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.pub-byline {
  margin: 0.6rem 0 0;
  font-family: ui-sans-serif, system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif;
  font-size: 0.875rem;
  color: var(--muted);
}
.pub-body { overflow-wrap: anywhere; text-autospace: normal; }
.pub-body > * + * { margin-top: 1em; }
.pub-body > :first-child { margin-top: 0; }
.pub-body h1, .pub-body h2, .pub-body h3, .pub-body h4, .pub-body h5, .pub-body h6 {
  margin-top: 1.9rem;
  margin-bottom: 0.5rem;
  line-height: 1.4;
  font-weight: 600;
  scroll-margin-top: 1.25rem;
}
.pub-body h1 { font-size: 1.65rem; }
.pub-body h2 { font-size: 1.32rem; }
.pub-body h3 { font-size: 1.12rem; }
.pub-body p { margin: 0; }
.pub-body ul, .pub-body ol { margin: 0; padding-left: 1.6rem; }
.pub-body li + li { margin-top: 0.3em; }
.pub-body ul.pub-task-list { list-style: none; padding-left: 0.25rem; }
.pub-check {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.85em;
  color: var(--muted);
}
.pub-check-done { color: var(--accent); }
.pub-body blockquote {
  margin: 0;
  padding-left: 1rem;
  border-left: 2px solid var(--border);
  color: var(--muted);
}
.pub-body > blockquote:first-child,
.pub-body > h1:first-child + blockquote {
  padding: 0.65rem 0.9rem;
  border-left: 3px solid var(--accent);
  border-radius: 0 6px 6px 0;
  background: var(--accent-soft);
  color: var(--ink);
  font-family: var(--font-reading);
  font-size: 0.94rem;
  line-height: 1.75;
}
.pub-body code { font-family: var(--font-code); font-size: 0.86em; background: var(--surface); padding: 0.12em 0.35em; border-radius: 4px; }
.pub-body pre {
  margin: 0;
  padding: 0.9rem 1rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow-x: auto;
  overflow-wrap: normal;
  font-size: 0.84rem;
  line-height: 1.55;
}
.pub-body pre code { background: transparent; padding: 0; font-size: inherit; }
.pub-body code, .pub-body pre { text-autospace: no-autospace; }
/* After the margin resets above, which used to cancel the space between blocks; then less space under a heading. */
.pub-body > * + :is(p, ul, ol, blockquote, pre) { margin-top: 1em; }
.pub-body > :is(h1, h2, h3, h4, h5, h6) + * { margin-top: 0.5em; }
.pub-table-wrap { overflow-x: auto; max-width: 100%; }
.pub-body table {
  border-collapse: collapse;
  width: 100%;
  font-family: var(--font-reading);
  font-size: 0.9rem;
  line-height: 1.65;
}
.pub-body th, .pub-body td {
  border: 1px solid var(--border);
  padding: 0.45rem 0.65rem;
  text-align: left;
  vertical-align: top;
  min-width: 5.5rem;
}
.pub-body table:has(th:nth-child(4)) th, .pub-body table:has(th:nth-child(4)) td {
  min-width: 8.5rem;
}
.pub-body th { background: var(--surface); font-weight: 600; }
.pub-align-center { text-align: center; }
.pub-align-right { text-align: right; }
.pub-body hr { border: 0; border-top: 1px solid var(--border); margin: 1.75rem 0; }
.pub-link {
  text-decoration: underline;
  text-decoration-color: var(--border);
  text-underline-offset: 3px;
}
.pub-image {
  display: inline-block;
  padding: 0.05em 0.4em;
  border-radius: 4px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  font-size: 0.85em;
  color: var(--muted);
}
.pub-fn { font-size: 0.78em; color: var(--muted); }
.pub-footnotes { font-size: 0.9rem; color: var(--muted); }
.pub-footnotes ol { list-style: none; padding-left: 0; }
.pub-fn-label {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  margin-right: 0.35rem;
}
.pub-empty { color: var(--muted); font-style: italic; }
.pub-colophon {
  margin-top: 3rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--muted);
}
.pub-colophon code {
  font-family: inherit;
  font-size: 0.95em;
  background: var(--surface);
  padding: 0.08em 0.3em;
  border-radius: 3px;
}
.pub-colophon-print { display: none; }
@media print {
  @page { margin: 18mm 16mm; }
  :root {
    color-scheme: light;
    --bg: #ffffff;
    --surface: #f8fafc;
    --border: #cbd5e1;
    --ink: #111111;
    --muted: #475569;
    --accent: #111111;
    --accent-soft: #f8fafc;
  }
  html, body {
    background: #ffffff !important;
    color: #111111 !important;
    font-size: 11pt;
    line-height: 1.75;
  }
  .pub-page, .pub-page-with-toc {
    display: block !important;
    max-width: none !important;
    margin: 0 !important;
    padding: 0 !important;
  }
  .pub-toc-side, .pub-toc-mobile, .pub-colophon-screen { display: none !important; }
  .pub-colophon-print { display: inline; }
  .pub-header {
    margin-bottom: 1.5rem;
    padding-bottom: 0.85rem;
    border-bottom: 1px solid #94a3b8;
    break-after: avoid;
    page-break-after: avoid;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-body h1, .pub-body h2, .pub-body h3, .pub-body h4, .pub-body h5, .pub-body h6 {
    color: #111111 !important;
    break-after: avoid;
    page-break-after: avoid;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-body p, .pub-body li {
    orphans: 3;
    widows: 3;
  }
  .pub-body pre {
    white-space: pre-wrap;
    word-break: break-word;
    overflow: visible !important;
    border: 1px solid #cbd5e1;
    background: #f8fafc !important;
    color: #111111 !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-table-wrap {
    overflow: visible !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-body table {
    display: table !important;
    width: 100%;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-body thead { display: table-header-group; }
  .pub-body tr, .pub-body blockquote {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .pub-body th, .pub-body td {
    min-width: 0 !important;
    border-color: #94a3b8 !important;
    color: #111111 !important;
    background: transparent !important;
  }
  .pub-body th {
    background: #f1f5f9 !important;
  }
  .pub-colophon {
    margin-top: 2.25rem;
    padding-top: 0.75rem;
    border-top: 1px solid #94a3b8;
    font-size: 9.5pt;
    color: #475569 !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }
}
`.trim();

/**
 * View-Source harbour beacon comment placed at the top of public preview HTML documents.
 * Uses pure ASCII without `--`, `<`, or `>` inside the comment body so HTML5 parsers stay strict.
 */
const PUBLIC_PREVIEW_LIGHTHOUSE_COMMENT = [
  "<!--",
  "              .  *  .",
  "            .  \\ | /  .",
  "          *  .. (o) ..  *",
  "               /___\\",
  "               |[_]|",
  "               |   |",
  "              /|   |\\",
  "             /_|___|_\\",
  "         ====|=======|====",
  "             |  | |  |",
  "      ~~~~~~~^~~^~^~~^~~~~~~~",
  "      Pier public memo · append .txt for plain text",
  "-->",
].join("\n");

/** Complete static HTML document for an approved public preview artifact. */
export function renderPublicPreviewDocument(artifact: {
  readonly title: string;
  readonly content: string;
  readonly byline: string | null;
}): string {
  const safeTitle = escapeHtml(artifact.title);
  const trimmedByline = artifact.byline !== null && artifact.byline.trim() !== "" ? artifact.byline.trim() : null;
  const bylineHtml = trimmedByline !== null ? `<p class="pub-byline">${escapeHtml(trimmedByline)}</p>` : "";

  let bodyHtml: string;
  let tocItems: readonly PublicTocItem[] = [];
  if (artifact.content.trim() === "") {
    bodyHtml = '<p class="pub-empty">This preview has no body text.</p>';
  } else {
    const root = parser.parse(artifact.content) as unknown as MdastNode;
    const extracted = extractPublicToc(root);
    tocItems = extracted.toc;
    bodyHtml = serializePublicMarkdownAst(root, extracted.headingIds);
  }

  const headerHtml = `<header class="pub-header">
<h1 class="pub-title">${safeTitle}</h1>${bylineHtml}
</header>`;

  const printColophonMeta =
    trimmedByline === null ? ` · ${safeTitle}` : ` · ${safeTitle} · ${escapeHtml(trimmedByline)}`;
  const colophonHtml = `<footer class="pub-colophon"><span>Pier public memo</span><span class="pub-colophon-screen"> · Plain-text twin: append <code>.txt</code> to this URL</span><span class="pub-colophon-print">${printColophonMeta}</span></footer>`;

  let mainInnerHtml: string;
  let mainClass = "pub-page";
  if (tocItems.length >= 3) {
    mainClass = "pub-page pub-page-with-toc";
    const listHtml = tocItems
      .map(
        (item) =>
          `<li><a class="pub-toc-link pub-toc-indent-${item.indent}" href="#sec-${escapeHtml(item.slug)}">${escapeHtml(item.text)}</a></li>`,
      )
      .join("");
    const mobileTocHtml = `<details class="pub-toc-mobile"><summary>Contents <span class="pub-toc-count">${tocItems.length} sections</span></summary><nav aria-label="Table of contents"><ol class="pub-toc-list">${listHtml}</ol></nav></details>`;
    const sideTocHtml = `<aside class="pub-toc-side"><nav aria-label="Table of contents"><p class="pub-toc-heading">Contents</p><ol class="pub-toc-list">${listHtml}</ol></nav></aside>`;
    mainInnerHtml = `${sideTocHtml}
<div class="pub-main-col">
${headerHtml}
${mobileTocHtml}
<article class="pub-body">${bodyHtml}</article>
${colophonHtml}
</div>`;
  } else {
    mainInnerHtml = `${headerHtml}
<article class="pub-body">${bodyHtml}</article>
${colophonHtml}`;
  }

  return `<!doctype html>
${PUBLIC_PREVIEW_LIGHTHOUSE_COMMENT}
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${safeTitle}</title>
<style>${PUBLIC_PREVIEW_CSS}</style>
</head>
<body>
<main class="${mainClass}">
${mainInnerHtml}
</main>
</body>
</html>`;
}

/** Uniform static HTML 404 page for invalid, malformed, or revoked public links. */
export function renderPublicPreviewNotFound(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Not found</title>
<style>${PUBLIC_PREVIEW_CSS}</style>
</head>
<body>
<main class="pub-page">
<header class="pub-header">
<h1 class="pub-title">Not found</h1>
</header>
<p class="pub-empty">This page is not available.</p>
</main>
</body>
</html>`;
}

/** Uniform static HTML 500 page if a public preview request fails unexpectedly. */
export function renderPublicPreviewError(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Unavailable</title>
<style>${PUBLIC_PREVIEW_CSS}</style>
</head>
<body>
<main class="pub-page">
<header class="pub-header">
<h1 class="pub-title">Unavailable</h1>
</header>
<p class="pub-empty">This page could not be loaded right now.</p>
</main>
</body>
</html>`;
}

const MEMO_RULE_DOUBLE = "=".repeat(72);
const MEMO_RULE_SINGLE = "-".repeat(72);
/** Caps per-column and per-row alignment padding so crafted wide cells cannot quadratically amplify `.txt` responses. */
const MAX_PLAIN_TABLE_COLUMN_WIDTH = 48;
const MAX_PLAIN_TABLE_ROW_PADDING = 160;
const MAX_PLAIN_FOOTNOTE_INDENT = 12;
/** Caps nested quote/list prefix growth so deep lazy-continuation chains stay linear in size and CPU. */
const MAX_PLAIN_NESTING_DEPTH = 8;
const MAX_PLAIN_PREFIX_CHARS = 32;

function isEastAsianWideCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

/** Terminal column width of a single-line string, counting CJK and fullwidth glyphs as 2 columns. */
function displayColumnWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    width += isEastAsianWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

function normalizeHeaderField(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function formatInlineCodeText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, " ");
  if (!normalized.includes("`")) return `\`${normalized}\``;
  return `\`\` ${normalized} \`\``;
}

interface PlainBlockPrefix {
  readonly first: string;
  readonly cont: string;
  readonly depth: number;
}

interface PlainLineSink {
  readonly lines: string[];
  pendingBlank: string | undefined;
}

function extendPlainBlockPrefix(base: PlainBlockPrefix, addFirst: string, addCont: string): PlainBlockPrefix {
  if (base.depth >= MAX_PLAIN_NESTING_DEPTH || base.cont.length + addCont.length > MAX_PLAIN_PREFIX_CHARS) {
    return { first: base.first, cont: base.cont, depth: base.depth + 1 };
  }
  return {
    first: `${base.first}${addFirst}`,
    cont: `${base.cont}${addCont}`,
    depth: base.depth + 1,
  };
}

function emitLeafLines(sink: PlainLineSink, prefix: PlainBlockPrefix, rawLines: readonly string[]): boolean {
  if (rawLines.length === 0) return false;
  if (sink.pendingBlank !== undefined) {
    sink.lines.push(sink.pendingBlank);
    sink.pendingBlank = undefined;
  }
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    const activePrefix = i === 0 ? prefix.first : prefix.cont;
    sink.lines.push(line === "" ? activePrefix.trimEnd() : `${activePrefix}${line}`);
  }
  return true;
}

function padCellWithSpaces(
  text: string,
  pad: number,
  align: "left" | "right" | "center" | null | undefined,
): string {
  if (pad <= 0) return text;
  if (align === "right") return `${" ".repeat(pad)}${text}`;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return `${" ".repeat(left)}${text}${" ".repeat(pad - left)}`;
  }
  return `${text}${" ".repeat(pad)}`;
}

function formatTableRuleCell(width: number, align: "left" | "right" | "center" | null | undefined): string {
  if (width <= 1) return "-";
  if (align === "right") return `${"-".repeat(width - 1)}:`;
  if (align === "center") return width === 2 ? "::" : `:${"-".repeat(width - 2)}:`;
  return "-".repeat(width);
}

function serializePublicMarkdownTextAst(root: MdastNode): string {
  const footnotes: { readonly label: string; readonly text: string }[] = [];

  const renderInline = (node: MdastNode, options: { readonly singleLine?: boolean } = {}): string => {
    const renderInlineChildren = (parent: MdastNode): string =>
      (parent.children ?? []).map((child) => renderInline(child, options)).join("");

    switch (node.type) {
      case "text":
      case "html": {
        const value = (node.value ?? "").replace(/\r\n?/g, "\n");
        return options.singleLine === true ? value.replace(/\n+/g, " ") : value;
      }
      case "inlineCode":
        return formatInlineCodeText(options.singleLine === true ? (node.value ?? "").replace(/\r\n?/g, " ") : (node.value ?? ""));
      case "break":
        return options.singleLine === true ? " " : "\n";
      case "strong":
      case "emphasis":
      case "delete":
      case "link":
      case "linkReference":
        // Links degrade strictly to reviewed visible text with zero URLs emitted.
        return renderInlineChildren(node);
      case "image":
      case "imageReference": {
        // Images degrade strictly to reviewed alt text with zero image URLs emitted.
        const alt = normalizeHeaderField(node.alt ?? "");
        return alt === "" ? "[image]" : `[${alt}]`;
      }
      case "definition":
        return "";
      case "footnoteReference": {
        const label = normalizeHeaderField(node.label ?? node.identifier ?? "");
        return label === "" ? "" : `[${label}]`;
      }
      default:
        return renderInlineChildren(node);
    }
  };

  const renderTableLines = (node: MdastNode): readonly string[] => {
    const rows = node.children ?? [];
    if (rows.length === 0) return [];
    const align = node.align ?? [];
    const matrix = rows.map((row) =>
      (row.children ?? []).map((cell) => renderInline(cell, { singleLine: true }).trim()),
    );
    const colCount = matrix.reduce((max, row) => Math.max(max, row.length), 0);
    if (colCount === 0) return [];

    const widths = Array.from({ length: colCount }, (_, col) =>
      Math.min(
        MAX_PLAIN_TABLE_COLUMN_WIDTH,
        matrix.reduce((max, row) => Math.max(max, displayColumnWidth(row[col] ?? "")), 3),
      ),
    );

    const formatRow = (cells: readonly string[]): string => {
      let remainingPad = MAX_PLAIN_TABLE_ROW_PADDING;
      const padded = widths.map((width, col) => {
        const cell = cells[col] ?? "";
        const desiredPad = Math.max(0, width - displayColumnWidth(cell));
        const grantedPad = Math.min(desiredPad, remainingPad);
        remainingPad -= grantedPad;
        return padCellWithSpaces(cell, grantedPad, align[col]);
      });
      return `| ${padded.join(" | ")} |`;
    };

    const [head, ...body] = matrix;
    if (head === undefined) return [];
    const separator = `| ${widths.map((width, col) => formatTableRuleCell(width, align[col])).join(" | ")} |`;
    return [formatRow(head), separator, ...body.map(formatRow)];
  };

  const emitSequence = (
    sink: PlainLineSink,
    nodes: readonly MdastNode[],
    prefix: PlainBlockPrefix,
    separateWithBlankLine: boolean,
  ): boolean => {
    let emittedAny = false;
    for (const child of nodes) {
      if (emittedAny && separateWithBlankLine) {
        sink.pendingBlank = prefix.cont.trimEnd();
      }
      const childPrefix: PlainBlockPrefix = emittedAny
        ? { first: prefix.cont, cont: prefix.cont, depth: prefix.depth }
        : prefix;
      if (emitBlock(sink, child, childPrefix)) {
        emittedAny = true;
      }
    }
    if (emittedAny && separateWithBlankLine) {
      sink.pendingBlank = undefined;
    }
    return emittedAny;
  };

  const emitList = (sink: PlainLineSink, node: MdastNode, prefix: PlainBlockPrefix): boolean => {
    const items = node.children ?? [];
    const ordered = node.ordered === true;
    const start = typeof node.start === "number" ? node.start : 1;
    let emittedAny = false;

    items.forEach((item, index) => {
      const checkPrefix = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
      const marker = ordered ? `${start + index}. ${checkPrefix}` : `- ${checkPrefix}`;
      const continuation = " ".repeat(marker.length);
      const basePrefix: PlainBlockPrefix = emittedAny
        ? { first: prefix.cont, cont: prefix.cont, depth: prefix.depth }
        : prefix;
      const itemPrefix = extendPlainBlockPrefix(basePrefix, marker, continuation);
      if (!emitSequence(sink, item.children ?? [], itemPrefix, true)) {
        emitLeafLines(sink, itemPrefix, [""]);
      }
      emittedAny = true;
    });

    return emittedAny;
  };

  const emitBlock = (sink: PlainLineSink, node: MdastNode, prefix: PlainBlockPrefix): boolean => {
    switch (node.type) {
      case "root":
        return emitSequence(sink, node.children ?? [], prefix, true);
      case "heading": {
        const depth = typeof node.depth === "number" && node.depth >= 1 && node.depth <= 6 ? node.depth : 2;
        const headingText = renderInline(node, { singleLine: true }).trim();
        if (headingText === "") return false;
        if (depth === 1 || depth === 2) {
          const ruleChar = depth === 1 ? "=" : "-";
          const ruleLen = Math.min(72, Math.max(4, displayColumnWidth(headingText)));
          return emitLeafLines(sink, prefix, [headingText, ruleChar.repeat(ruleLen)]);
        }
        return emitLeafLines(sink, prefix, [`${"#".repeat(depth)} ${headingText}`]);
      }
      case "paragraph": {
        const text = renderInline(node).trim();
        return text === "" ? false : emitLeafLines(sink, prefix, text.split("\n"));
      }
      case "blockquote": {
        const quotePrefix = extendPlainBlockPrefix(prefix, "> ", "> ");
        if (!emitSequence(sink, node.children ?? [], quotePrefix, true)) {
          return emitLeafLines(sink, quotePrefix, [""]);
        }
        return true;
      }
      case "list":
        return emitList(sink, node, prefix);
      case "code": {
        const value = (node.value ?? "").replace(/\r\n?/g, "\n");
        const codeLines = value.split("\n").map((line) => (line === "" ? "" : `    ${line}`));
        return emitLeafLines(sink, prefix, codeLines);
      }
      case "thematicBreak":
        return emitLeafLines(sink, prefix, [MEMO_RULE_SINGLE]);
      case "table":
        return emitLeafLines(sink, prefix, renderTableLines(node));
      case "html": {
        const htmlText = (node.value ?? "").replace(/\r\n?/g, "\n").trim();
        return htmlText === "" ? false : emitLeafLines(sink, prefix, htmlText.split("\n"));
      }
      case "definition":
        return false;
      case "footnoteDefinition": {
        const label = normalizeHeaderField(node.label ?? node.identifier ?? "");
        const firstPrefix = `  [${label}] `;
        const contPrefix = " ".repeat(Math.min(MAX_PLAIN_FOOTNOTE_INDENT, firstPrefix.length));
        const noteSink: PlainLineSink = { lines: [], pendingBlank: undefined };
        const notePrefix: PlainBlockPrefix = {
          first: firstPrefix,
          cont: contPrefix,
          depth: Math.max(1, prefix.depth),
        };
        if (!emitSequence(noteSink, node.children ?? [], notePrefix, true)) {
          emitLeafLines(noteSink, notePrefix, [""]);
        }
        footnotes.push({ label, text: noteSink.lines.join("\n") });
        return false;
      }
      default: {
        if (node.children !== undefined) {
          return emitSequence(sink, node.children, prefix, true);
        }
        const fallback = renderInline(node).trim();
        return fallback === "" ? false : emitLeafLines(sink, prefix, fallback.split("\n"));
      }
    }
  };

  const mainSink: PlainLineSink = { lines: [], pendingBlank: undefined };
  emitBlock(mainSink, root, { first: "", cont: "", depth: 0 });
  const mainText = mainSink.lines.join("\n");
  if (footnotes.length === 0) return mainText;
  const renderedNotes = footnotes.map((note) => note.text).join("\n");
  return [mainText, MEMO_RULE_SINGLE, `Notes\n\n${renderedNotes}`].filter((part) => part !== "").join("\n\n");
}

/** Renders approved Markdown body to clean plain text with links and images degraded to reviewed text. */
export function renderPublicMarkdownTextBody(content: string): string {
  const root = parser.parse(content) as unknown as MdastNode;
  return serializePublicMarkdownTextAst(root);
}

/** Complete RFC/memo-style UTF-8 plain-text document for an approved public preview artifact. */
export function renderPublicPreviewText(artifact: {
  readonly title: string;
  readonly content: string;
  readonly byline: string | null;
}): string {
  const cleanTitle = normalizeHeaderField(artifact.title) || "Untitled";
  const cleanByline = artifact.byline !== null ? normalizeHeaderField(artifact.byline) : "";
  const headerLines = [
    "PIER PUBLIC MEMO",
    MEMO_RULE_DOUBLE,
    `Title:   ${cleanTitle}`,
    ...(cleanByline !== "" ? [`Author:  ${cleanByline}`] : []),
    MEMO_RULE_DOUBLE,
  ];

  const sections: string[] = [headerLines.join("\n")];

  if (artifact.content.trim() === "") {
    sections.push("(This preview has no body text.)");
  } else {
    const root = parser.parse(artifact.content) as unknown as MdastNode;
    const { toc } = extractPublicToc(root);
    if (toc.length >= 3) {
      const tocLines = toc.map((item) => `${"  ".repeat(item.indent + 1)}- ${item.text}`);
      sections.push(`Contents\n\n${tocLines.join("\n")}\n\n${MEMO_RULE_SINGLE}`);
    }
    const bodyText = serializePublicMarkdownTextAst(root);
    sections.push(bodyText === "" ? "(This preview has no body text.)" : bodyText);
  }

  sections.push(`${MEMO_RULE_DOUBLE}\nEnd of Pier public memo`);
  return `${sections.join("\n\n")}\n`;
}

/** Uniform plain-text 404 response for invalid, malformed, or revoked `.txt` / `Accept: text/plain` public links. */
export function renderPublicPreviewNotFoundText(): string {
  return [
    "PIER PUBLIC MEMO",
    MEMO_RULE_DOUBLE,
    "Status:  404 Not Found",
    MEMO_RULE_DOUBLE,
    "",
    "This page is not available.",
    "",
  ].join("\n");
}

/** Uniform plain-text 500 response if a plain-text public preview request fails unexpectedly. */
export function renderPublicPreviewErrorText(): string {
  return [
    "PIER PUBLIC MEMO",
    MEMO_RULE_DOUBLE,
    "Status:  500 Unavailable",
    MEMO_RULE_DOUBLE,
    "",
    "This page could not be loaded right now.",
    "",
  ].join("\n");
}
