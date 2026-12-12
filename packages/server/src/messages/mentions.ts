/**
 * Which handles a text mentions (T-79): `@handle` in its prose, never inside
 * code or a quote. Messages, Task briefs and notes, and Doc comments all count
 * mentions here, so whom they notify, wake and put in a channel agrees.
 *
 * The text is parsed with the Markdown stack the page renders it with
 * (remark-parse + remark-gfm), and what renders as inline code, a code block or
 * a `>` quote is blanked out before the `MENTION` pattern runs over the text as
 * written. So only those three change: the pattern's boundaries stay as they
 * were. The page's copy (packages/web/src/messages/mention.ts) must agree;
 * tests/mentions.test.ts holds both to the same cases.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);

// `@handle` that does not continue a word, an address or another handle.
const MENTION = /(?<![A-Za-z0-9_.@-])@([A-Za-z0-9][A-Za-z0-9_-]{0,31})(?![A-Za-z0-9_-])/g;

/** Markdown that shows a handle without calling its owner: inline code, a code block, a quote. */
const NOT_PROSE = new Set(["inlineCode", "code", "blockquote"]);

/**
 * A line that opens hundreds of lists or quotes in a row, such as `- - - …`: the parser takes time that grows
 * with the square of the depth, and a few thousand levels overflow its stack. No message nests that deep, so
 * such a text is matched as written, as it was before code and quotes were left out.
 */
const TOO_DEEP = /^[ \t>*+\-0-9.)]{256}/m;

export interface MdastNode {
  readonly type: string;
  readonly value?: string;
  readonly children?: readonly MdastNode[];
  readonly position?: {
    readonly start: { readonly line: number; readonly offset?: number };
    readonly end: { readonly line: number; readonly offset?: number };
  };
}

/**
 * The text's Markdown syntax tree, as the page parses it. A text the parser cannot take, or takes too long over
 * (`TOO_DEEP`), is one paragraph of plain text, so that nothing in it is lost.
 */
export function parseMarkdown(content: string): MdastNode {
  const plain: MdastNode = { type: "root", children: [{ type: "text", value: content, position: { start: { line: 1, offset: 0 }, end: { line: 1, offset: content.length } } }] };
  if (TOO_DEEP.test(content)) return plain;
  try {
    return parser.parse(content) as MdastNode;
  } catch {
    return plain;
  }
}

/** The text with everything inside code or a quote replaced by spaces, so that offsets stay where they were. */
function proseOnly(content: string): string {
  if (TOO_DEEP.test(content)) return content;
  const spans: [number, number][] = [];
  const visit = (node: MdastNode): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (NOT_PROSE.has(node.type) && start !== undefined && end !== undefined) {
      spans.push([start, end]);
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  try {
    visit(parser.parse(content) as MdastNode);
  } catch {
    // Text the parser cannot take is matched as written: a mention is never lost to it.
    return content;
  }
  if (spans.length === 0) return content;

  let prose = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    prose += content.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  }
  return prose + content.slice(cursor);
}

/** Handles written as `@handle` in the text's prose, lower-cased, each once in mention order. */
export function mentionedHandles(content: string): string[] {
  if (!content.includes("@")) return [];
  return [...new Set(Array.from(proseOnly(content).matchAll(MENTION), (match) => (match[1] ?? "").toLowerCase()))];
}
