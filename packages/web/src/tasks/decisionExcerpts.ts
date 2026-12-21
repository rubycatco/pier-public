/** A passage the asker put in the request, paired with a source the reader can check (T-1388). */
import { parseMarkdown } from "../messages/mention.ts";
import { CITED_LIMIT, citedItems, type CitedItem } from "./decisionContext.ts";

type PassageSource = Extract<CitedItem, { kind: "message" | "doc" }>;

export interface DecisionExcerpt {
  readonly source: PassageSource;
  readonly text: string;
  readonly key: string;
}

interface Node {
  readonly type: string;
  readonly value?: string;
  readonly children?: readonly Node[];
}

const INLINE_CONTENT = new Set(["paragraph", "heading", "strong", "emphasis", "delete", "link", "linkReference", "tableCell"]);
const PROSE = new Set(["root", "paragraph", "text", "break", "strong", "emphasis", "inlineCode", "link"]);

function proseOnly(node: Node): boolean {
  return PROSE.has(node.type) && (node.children ?? []).every(proseOnly);
}

/** Match visible words, including link labels and inline code, never a link destination. Keep block boundaries. */
function words(node: Node): string {
  if (node.value !== undefined) return node.value;
  if (!node.children) return " ";
  return node.children.map(words).join(INLINE_CONTENT.has(node.type) ? "" : " ");
}

function plainText(tree: Node): string {
  return words(tree).replace(/\s+/gu, " ").trim();
}

// Use the same word boundaries across viewer locales, including for Chinese text without spaces.
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** No fuzzy matching. Each ellipsis may omit some text, but cannot reorder or reuse words. */
export function matchesExcerpt(text: string, markdown: string): boolean {
  const source = plainText(parseMarkdown(markdown));
  const segments = segmenter.segment(source);
  const boundary = (index: number) => index === source.length || segments.containing(index)?.index === index;
  const parts = text.split("…").map((part) => part.trim()).filter(Boolean);
  let start = 0;
  for (const part of parts) {
    let at = source.indexOf(part, start);
    // "allow" inside "disallow" cannot verify the quote. A later occurrence can.
    while (at !== -1 && (!boundary(at) || !boundary(at + part.length))) {
      at = source.indexOf(part, at + 1);
    }
    if (at === -1) return false;
    start = at + part.length;
  }
  return parts.length > 0;
}

function sourceOf(label: string, own: string, viewer: string): PassageSource | undefined {
  const [item] = citedItems(label, own, viewer);
  if (!item || (item.kind !== "message" && !(item.kind === "doc" && item.section))) return undefined;
  if (label === item.label) return item;
  if (item.kind === "doc" && item.heading && label === item.label + "「" + item.heading + "」") return item;
  return undefined;
}

/**
 * Only lift complete top-level block quotes out of the displayed request. A source on its own line inside
 * the quote, or directly above it as in a discussion draft, introduces a passage. Leave examples in fences,
 * lazy continuations, non-text material and anything beyond the budget in the request as written.
 */
export function decisionExcerpts(note: string, own: string, viewer: string) {
  const excerpts: DecisionExcerpt[] = [];
  if (!note.includes(">")) return { note, excerpts };
  const blocks = parseMarkdown(note).children ?? [];
  let rest = "";
  let cursor = 0;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== "blockquote") continue;
    let start = block.position?.start.offset;
    const end = block.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const lines = note.slice(start, end).split(/\r?\n/);
    if (!lines.every((line) => /^ {0,3}>/.test(line))) continue;
    const quoted = lines.map((line) => line.replace(/^ {0,3}> ?/, ""));
    let source = sourceOf(quoted[0]!.trim(), own, viewer);
    if (source) {
      quoted.shift();
    } else {
      const previous = blocks[index - 1];
      const before = previous?.position?.start.offset;
      if (previous?.type !== "paragraph" || before === undefined) continue;
      const line = note.slice(before, start).trimEnd();
      if (line.includes("\n") || !/^\r?\n {0,3}$/.test(note.slice(before + line.length, start))) continue;
      source = sourceOf(line, own, viewer);
      if (!source) continue;
      start = before;
    }
    const passage = quoted.join("\n").trim();
    if (!passage || !/[^…\s]/u.test(passage)) continue;
    const tree = parseMarkdown(passage);
    if (!proseOnly(tree)) continue;
    // Display exactly the text we compare. In particular a matching link label cannot vouch for a URL.
    const text = plainText(tree);
    if (!text) continue;
    excerpts.push({ source, text, key: source.key + ":" + start });
    rest += note.slice(cursor, start);
    cursor = end;
    if (excerpts.length === CITED_LIMIT) break;
  }
  return { note: cursor ? (rest + note.slice(cursor)).trim() : note, excerpts };
}

/** Each passage takes one slot, even when two passages come from the same message. */
export function otherCitations(items: readonly CitedItem[], excerpts: readonly DecisionExcerpt[]): CitedItem[] {
  const quoted = new Set(excerpts.map(({ source }) => source.key));
  return items.filter((item) => !quoted.has(item.key)).slice(0, CITED_LIMIT - excerpts.length);
}
