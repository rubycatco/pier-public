/**
 * Ends a bare web address at Chinese punctuation (T-237). GFM's autolink literal runs to the next whitespace
 * and trims only ASCII punctuation at its end, so in `（https://x.com/a）：` or `见https://x.com/a，然后` the
 * link took `）：` or `，然后` along, in its text and in its address. Chinese prose puts no space around an
 * address, so here the separators below end it.
 *
 * Only addresses GFM found in bare text are cut: not `<https://…>` (write an address that really holds such a
 * character that way), and not `[text](url)`. The link's text, each separator made a space, is parsed again by
 * the same remark-parse + remark-gfm: so the address ends where GFM ends it at a space (its own rules for
 * trailing `.` or `)`, hosts such as `localhost` or `例子.测试`), and an address further on is found too.
 * `mention.ts` parses with this as well, so the page and what counts mentions see the same links.
 *
 * The plugin runs before `pierRefs`, which links in the cut text only counted `@handle` mentions: the server
 * counts mentions in the text as written, links or not, but finds references (`T-5`) with GFM's links as they
 * were, so a reference there stays plain text on the page as it stays uncounted on the server.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * Chinese and full-width separators that end a bare address; letters such as `々` and `〇` are not among them.
 * All are single UTF-16 units, so replacing one with a space keeps every offset.
 */
export const SEPARATOR = /[\u3000、。〈〉《》「」『』【】〔〕〖〗〘〙〚〛〝〞〟！＂＇（），．：；＜＞？［］｛｝｟｠｡｢｣､“”‘’…—﹐﹑﹒﹔﹕﹖﹗]/g;

interface Point {
  readonly line: number;
  readonly column: number;
  readonly offset?: number | undefined;
}

interface Position {
  readonly start: Point;
  readonly end: Point;
}

interface Node {
  type: string;
  data?: Record<string, unknown>;
  value?: string;
  url?: string;
  title?: string | null;
  children?: Node[];
  position?: Position | undefined;
}

const TAIL = "pierAutolinkTail";

/** True for text that GFM had taken into a bare address and `autolinkEnd` cut off it. */
export function isAutolinkTail(node: { readonly data?: unknown }): boolean {
  return typeof node.data === "object" && node.data !== null && (node.data as Record<string, unknown>)[TAIL] === true;
}

const parser = unified().use(remarkParse).use(remarkGfm);

/** The text of a link GFM found in bare text, or undefined when the link is any other kind. */
function literalText(node: Node): string | undefined {
  if (node.type !== "link" || node.children?.length !== 1) return undefined;
  const [child] = node.children;
  if (child?.type !== "text" || typeof child.value !== "string" || typeof node.url !== "string") return undefined;
  const text = child.value;
  if (!/^(?:https?:\/\/|www\.)/i.test(text)) return undefined;
  if (node.url !== text && node.url !== `http://${text}`) return undefined;
  // `<https://…>` starts at its `<`, one before its text; a literal starts with its text.
  const linkStart = node.position?.start.offset;
  const textStart = child.position?.start.offset;
  if (linkStart !== undefined && textStart !== undefined && linkStart !== textStart) return undefined;
  return text;
}

function shifted(point: Point, by: number): Point {
  return { line: point.line, column: point.column + by, offset: point.offset === undefined ? undefined : point.offset + by };
}

/** The bare addresses in `node`, wherever GFM put them (emphasis included), with their offsets in its source. */
function literalLinks(node: Node, out: { from: number; to: number; url: string }[] = []): { from: number; to: number; url: string }[] {
  for (const child of node.children ?? []) {
    const from = child.position?.start.offset;
    const to = child.position?.end.offset;
    if (literalText(child) !== undefined && from !== undefined && to !== undefined && child.url !== undefined) {
      out.push({ from, to, url: child.url });
    } else {
      literalLinks(child, out);
    }
  }
  return out;
}

/** The nodes a literal link's text becomes once Chinese separators end its addresses; undefined when it stays. */
function split(text: string, position: Position | undefined): Node[] | undefined {
  if (text.search(SEPARATOR) === -1) return undefined;
  const at = (from: number, to: number): Position | undefined =>
    position === undefined ? undefined : { start: shifted(position.start, from), end: shifted(position.start, to) };
  const plain = (from: number, to: number): Node => ({ type: "text", value: text.slice(from, to), position: at(from, to), data: { [TAIL]: true } });

  // The text starts with `https://` or `www.` and holds no line break: the parse is one paragraph, and between
  // the addresses the original text is kept as it was written, whatever Markdown the parse saw in it.
  const nodes: Node[] = [];
  let index = 0;
  for (const found of literalLinks(parser.parse(text.replaceAll(SEPARATOR, " ")) as Node)) {
    if (found.from < index) continue;
    if (found.from > index) nodes.push(plain(index, found.from));
    nodes.push({
      type: "link",
      title: null,
      url: found.url,
      children: [{ type: "text", value: text.slice(found.from, found.to), position: at(found.from, found.to) }],
      position: at(found.from, found.to),
    });
    index = found.to;
  }
  if (index < text.length) nodes.push(plain(index, text.length));
  return nodes;
}

/** Ends the bare addresses in a tree remark-parse + remark-gfm made at Chinese separators, in place. */
export function endBareAddresses(tree: object): void {
  endIn(tree as Node);
}

function endIn(node: Node): void {
  const children = node.children;
  if (children === undefined) return;
  let next: Node[] | undefined;
  children.forEach((child, i) => {
    const text = literalText(child);
    const replaced = text === undefined ? undefined : split(text, child.position);
    if (replaced === undefined) {
      next?.push(child);
      if (text === undefined) endIn(child);
      return;
    }
    next ??= children.slice(0, i);
    next.push(...replaced);
  });
  if (next !== undefined) node.children = next;
}

/** Remark plugin that ends bare web addresses at Chinese punctuation; put it right after `remarkGfm`, before `pierRefs`. */
export function autolinkEnd(): (tree: object) => void {
  return endBareAddresses;
}
