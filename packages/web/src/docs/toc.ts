/**
 * Pure document outline, table-of-contents, scroll-spy, and comment-anchor
 * resolution for Doc reading (T-77).
 *
 * Parses Markdown with the same `remark-parse` + `remark-gfm` stack as the
 * renderer so headings inside fenced code blocks or blockquotes never enter
 * the outline, inline formatting collapses to clean readable titles, and
 * deterministic Unicode slugs stay free of `@` mentions when shared in threads.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { docStructure, type DocCommentAnchorDto } from "@pier/shared/protocol";

import type { DocBlock } from "./docBlocks.ts";
import { indexDocText, type DocText } from "./docText.ts";

const parser = unified().use(remarkParse).use(remarkGfm);

export interface MdastNode {
  readonly type: string;
  readonly depth?: number;
  readonly value?: string;
  readonly alt?: string | null;
  readonly label?: string | null;
  readonly identifier?: string;
  readonly children?: readonly MdastNode[];
  readonly position?: {
    readonly start?: { readonly offset?: number };
    readonly end?: { readonly offset?: number };
  };
}

/** Minimal structural shape of a HAST node after `rehype-sanitize`. */
export interface DocHastNode {
  readonly type: string;
  readonly tagName?: string | undefined;
  readonly value?: string | undefined;
  readonly children?: readonly DocHastNode[] | undefined;
  readonly position?: {
    readonly start?: { readonly offset?: number | undefined } | undefined;
    readonly end?: { readonly offset?: number | undefined } | undefined;
  } | undefined;
}

export interface DocHeading {
  readonly depth: 1 | 2 | 3 | 4 | 5 | 6;
  /** Clean visible heading text with Markdown formatting flattened. */
  readonly text: string;
  /** Raw trimmed ATX heading text as recorded by `comments.ts` `headingBefore`. */
  readonly rawHeading: string;
  /** Unique URL-safe Unicode slug (`?section=<slug>`). */
  readonly slug: string;
  /** Unique DOM element `id` within the workspace page (`doc-sec-<slug>`). */
  readonly domId: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface DocTocItem {
  readonly heading: DocHeading;
  readonly slug: string;
  readonly domId: string;
  readonly text: string;
  readonly depth: 1 | 2 | 3;
  /** Visual nesting level (`0`..`2`) after omitting any single leading title `h1`. */
  readonly indent: 0 | 1 | 2;
}

export interface DocOutline {
  readonly text: DocText;
  /** Every top-level `h1`–`h6` heading in reading order. */
  readonly headings: readonly DocHeading[];
  /** Filtered `h1`–`h3` entries for the Table of Contents. */
  readonly toc: readonly DocTocItem[];
  /** True when the Doc is long enough (`>= 3` ToC sections) to display the ToC chrome. */
  readonly showToc: boolean;
  /** Set when a lone leading `h1` was omitted from `toc` because it repeats the Doc header title. */
  readonly omittedLeadingH1Slug: string | null;
}

/** Builds a base Unicode slug from heading text, stripping `@` and punctuation. */
export function slugifyHeadingBase(text: string): string {
  const tokens = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return tokens === null || tokens.length === 0 ? "section" : tokens.join("-");
}

/** Allocates a slug guaranteed unique within `used`, appending `-2`, `-3`, … on collision. */
export function allocateUniqueSlug(text: string, used: Set<string>): string {
  const base = slugifyHeadingBase(text);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function headingPlainText(node: MdastNode): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
    case "html":
      return node.value ?? "";
    case "image":
    case "imageReference":
      return (node.alt ?? "").trim();
    case "break":
      return " ";
    case "footnoteReference": {
      const label = (node.label ?? node.identifier ?? "").trim();
      return label === "" ? "" : `[${label}]`;
    }
    case "definition":
      return "";
    default:
      return (node.children ?? []).map(headingPlainText).join("");
  }
}

/** Flattens inline Markdown formatting in a raw heading string (such as `anchor.heading`) to plain text. */
export function plainHeadingText(rawHeading: string): string {
  const trimmed = rawHeading.trim();
  if (trimmed === "") return "";
  const root = parser.parse(`# ${trimmed}`) as unknown as MdastNode;
  const first = root.children?.[0];
  const flattened = first === undefined ? trimmed : headingPlainText(first).replace(/\s+/g, " ").trim();
  return flattened === "" ? trimmed : flattened;
}

const ATX_HEADING_SLICE = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m;

export function parseDoc(content: string): MdastNode {
  return parser.parse(content) as unknown as MdastNode;
}

/** Extracts top-level headings and builds the Table of Contents for a Doc's Markdown. */
export function extractDocOutline(content: string, root = parseDoc(content)): DocOutline {
  const text = indexDocText(content, root);
  const usedSlugs = new Set<string>();
  const headings: DocHeading[] = [];

  for (const child of root.children ?? []) {
    if (child.type !== "heading") continue;
    const rawDepth = child.depth;
    if (typeof rawDepth !== "number" || rawDepth < 1 || rawDepth > 6) continue;
    const depth = rawDepth as 1 | 2 | 3 | 4 | 5 | 6;
    const startOffset = child.position?.start?.offset ?? 0;
    const endOffset = child.position?.end?.offset ?? startOffset;
    const rawSlice = content.slice(startOffset, endOffset);
    const rawMatch = ATX_HEADING_SLICE.exec(rawSlice)?.[1];
    const cleanText = headingPlainText(child).replace(/\s+/g, " ").trim() || "Untitled section";
    const rawHeading = rawMatch?.trim() ?? cleanText;
    const slug = allocateUniqueSlug(cleanText, usedSlugs);
    headings.push({
      depth,
      text: cleanText,
      rawHeading,
      slug,
      domId: `doc-sec-${slug}`,
      startOffset,
      endOffset,
    });
  }

  const topH1To3 = headings.filter((h): h is DocHeading & { readonly depth: 1 | 2 | 3 } => h.depth <= 3);
  const h1Count = topH1To3.filter((h) => h.depth === 1).length;
  const omitFirstH1 = h1Count === 1 && topH1To3[0]?.depth === 1;
  const omittedLeadingH1Slug = omitFirstH1 ? (topH1To3[0]?.slug ?? null) : null;
  const filtered = omitFirstH1 ? topH1To3.slice(1) : topH1To3;

  if (filtered.length === 0) {
    return { text, headings, toc: [], showToc: false, omittedLeadingH1Slug };
  }

  const minDepth = filtered.reduce((min, h) => Math.min(min, h.depth), 3);
  const toc: DocTocItem[] = filtered.map((h) => ({
    heading: h,
    slug: h.slug,
    domId: h.domId,
    text: h.text,
    depth: h.depth,
    indent: Math.min(2, Math.max(0, h.depth - minDepth)) as 0 | 1 | 2,
  }));

  return {
    text,
    headings,
    toc,
    showToc: toc.length >= 3,
    omittedLeadingH1Slug,
  };
}

/** Resolves a `?section=` query parameter to a heading in `headings`. */
export function findHeadingForSectionParam(
  headings: readonly DocHeading[],
  section: string | undefined,
  content?: string,
): DocHeading | undefined {
  const trimmed = section?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  // Use the same numbering as "pier doc show --section". Setext headings and the title have no number.
  if (content !== undefined && /^§[1-9]\d*$/.test(trimmed)) {
    const entry = docStructure(content).sections[Number(trimmed.slice(1)) - 1];
    if (!entry) return undefined;
    // The outline records the start of the line. Markdown records the first # after any indentation.
    const marker = content.indexOf("#", entry.start);
    return headings.find((heading) => heading.startOffset === marker);
  }
  const exact = headings.find((h) => h.slug === trimmed);
  if (exact !== undefined) return exact;
  const lower = trimmed.toLowerCase();
  const byCase = headings.find((h) => h.slug.toLowerCase() === lower);
  if (byCase !== undefined) return byCase;
  const normalized = slugifyHeadingBase(trimmed);
  return headings.find((h) => h.slug === normalized);
}

export interface HeadingViewportTop {
  readonly slug: string;
  /** Heading's top edge minus the reading viewport's visible top edge, in CSS pixels. */
  readonly top: number;
}

/**
 * Picks the currently active ToC section slug from measured heading top offsets.
 * Returns `undefined` while the reader is still in the preamble above the first ToC heading.
 */
export function activeTocSlugFromTops(
  tops: readonly HeadingViewportTop[],
  options: {
    readonly thresholdPx?: number;
    readonly atBottom?: boolean;
    readonly viewportHeight?: number;
  } = {},
): string | undefined {
  if (tops.length === 0) return undefined;
  const threshold = options.thresholdPx ?? 56;
  const cutoff =
    options.atBottom === true && typeof options.viewportHeight === "number" && options.viewportHeight > 0
      ? Math.max(threshold, options.viewportHeight * 0.45)
      : threshold;

  let active: string | undefined;
  for (const item of tops) {
    if (item.top <= cutoff) active = item.slug;
  }
  return active;
}

export type ResolvedCommentAnchor =
  | {
      /** Live quote still present in the current Doc at `[start, end)`. */
      readonly kind: "quote";
      readonly start: number;
      readonly end: number;
      readonly sectionLabel: string | null;
    }
  | {
      /** The quote changed, and its section uniquely survives in the current Doc. */
      readonly kind: "section";
      readonly headingSlug: string;
      readonly sectionLabel: string;
    }
  | {
      /** The quote changed, and its section was deleted/renamed or is ambiguous (`>= 2` same-named headings). */
      readonly kind: "stale";
      readonly sectionLabel: string | null;
    };

/**
 * Resolves a comment's anchor against the current Doc outline:
 * - Live quotes (`start !== null`) jump to their exact block.
 * - Stale quotes (`changed_in_version !== null`) always keep their version notice and only offer
 *   a section jump when `anchor.heading` maps to a single unambiguous heading in the current Doc.
 */
export function resolveCommentAnchor(anchor: DocCommentAnchorDto, outline: DocOutline): ResolvedCommentAnchor {
  if (anchor.start !== null) {
    let currentHeading: DocHeading | undefined;
    for (const heading of outline.headings) {
      if (heading.startOffset <= anchor.start) currentHeading = heading;
      else break;
    }
    const sectionLabel =
      currentHeading !== undefined && currentHeading.slug !== outline.omittedLeadingH1Slug
        ? currentHeading.text
        : null;
    return {
      kind: "quote",
      start: anchor.start,
      end: anchor.end,
      sectionLabel,
    };
  }

  const raw = anchor.heading?.trim() ?? "";
  if (raw === "") {
    return { kind: "stale", sectionLabel: null };
  }

  const plainLabel = plainHeadingText(raw);
  const exactRawMatches = outline.headings.filter((h) => h.rawHeading === raw);
  const candidates =
    exactRawMatches.length > 0 ? exactRawMatches : outline.headings.filter((h) => h.text === plainLabel);

  if (candidates.length === 1) {
    const target = candidates[0]!;
    return {
      kind: "section",
      headingSlug: target.slug,
      sectionLabel: target.text,
    };
  }

  return {
    kind: "stale",
    sectionLabel: plainLabel,
  };
}

export interface OpenAnchoredComment {
  readonly number: number;
  readonly start: number;
  readonly end: number;
}

export interface IndexedDocBlock {
  readonly blockId: string;
  readonly tagName: string;
  readonly start: number;
  readonly end: number;
  readonly depth: number;
  readonly canHostBadge: boolean;
  readonly commentNumbers: readonly number[];
}

export interface IndexedDocHast {
  readonly headingsByNode: WeakMap<object, DocHeading>;
  readonly blocksByNode: WeakMap<object, IndexedDocBlock>;
  readonly blocks: readonly IndexedDocBlock[];
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const BLOCK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "td", "th", "pre", "blockquote"]);
const INLINE_BADGE_HOST_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "td", "th", "pre"]);

function hasChildElementTag(node: DocHastNode, tagName: string): boolean {
  for (const child of node.children ?? []) {
    if (child.type === "element" && child.tagName === tagName) return true;
  }
  return false;
}

function hasDescendantBadgeHost(node: DocHastNode): boolean {
  for (const child of node.children ?? []) {
    if (child.type === "element") {
      const tag = child.tagName ?? "";
      if (INLINE_BADGE_HOST_TAGS.has(tag)) return true;
      if (tag === "li" && !hasChildElementTag(child, "p")) return true;
      if (hasDescendantBadgeHost(child)) return true;
    }
  }
  return false;
}

function pickBestBlock<T extends { readonly start: number; readonly end: number; readonly depth: number }>(
  candidates: readonly T[],
  start: number,
  end: number,
): T | undefined {
  const overlapping = candidates.filter((block) => block.start < end && start < block.end);
  if (overlapping.length === 0) return undefined;
  const containingStart = overlapping.filter((block) => block.start <= start && start < block.end);
  const pool = containingStart.length > 0 ? containingStart : overlapping;
  return pool.toSorted((left, right) => {
    const spanDiff = left.end - left.start - (right.end - right.start);
    if (spanDiff !== 0) return spanDiff;
    return right.depth - left.depth;
  })[0];
}

/** Picks the most specific rendered block ID overlapping `[start, end)`. */
export function findBestBlockIdForSpan(
  blocks: readonly IndexedDocBlock[],
  start: number,
  end: number,
): string | undefined {
  return pickBestBlock(blocks, start, end)?.blockId;
}

/**
 * Indexes a sanitized HAST tree for Doc reading:
 * - Maps top-level `h1`–`h6` nodes to `outline.headings`
 * - Assigns deterministic `blockId`s to jumpable prose blocks
 * - Attaches each open anchored comment to at most one valid HTML host block
 */
export function indexDocHastTree(
  root: DocHastNode,
  outline: DocOutline,
  openComments: readonly OpenAnchoredComment[],
): IndexedDocHast {
  const headingsByNode = new WeakMap<object, DocHeading>();
  const blocksByNode = new WeakMap<object, IndexedDocBlock>();
  const headingByOffset = new Map<number, DocHeading>();
  for (const heading of outline.headings) headingByOffset.set(heading.startOffset, heading);

  let topHeadingCursor = 0;
  for (const child of root.children ?? []) {
    if (child.type !== "element" || !HEADING_TAGS.has(child.tagName ?? "")) continue;
    const startOffset = child.position?.start?.offset;
    const matched =
      (startOffset !== undefined ? headingByOffset.get(startOffset) : undefined) ??
      outline.headings[topHeadingCursor];
    topHeadingCursor += 1;
    if (matched !== undefined) headingsByNode.set(child, matched);
  }

  const mutableBlocks: {
    readonly node: DocHastNode;
    readonly blockId: string;
    readonly tagName: string;
    readonly start: number;
    readonly end: number;
    readonly depth: number;
    readonly canHostBadge: boolean;
    readonly commentNumbers: number[];
  }[] = [];

  const walk = (node: DocHastNode, depth: number): void => {
    if (node.type === "element") {
      const tag = node.tagName ?? "";
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (BLOCK_TAGS.has(tag) && typeof start === "number" && typeof end === "number" && end >= start) {
        const canHostBadge =
          INLINE_BADGE_HOST_TAGS.has(tag) ||
          (tag === "li" && !hasChildElementTag(node, "p")) ||
          (tag === "blockquote" && !hasDescendantBadgeHost(node));
        mutableBlocks.push({
          node,
          blockId: `doc-b-${mutableBlocks.length}`,
          tagName: tag,
          start,
          end,
          depth,
          canHostBadge,
          commentNumbers: [],
        });
      }
    }
    for (const child of node.children ?? []) walk(child, depth + 1);
  };
  walk(root, 0);

  const badgeHosts = mutableBlocks.filter((block) => block.canHostBadge);
  for (const comment of openComments) {
    const target = pickBestBlock(badgeHosts, comment.start, comment.end);
    if (target !== undefined && !target.commentNumbers.includes(comment.number)) {
      target.commentNumbers.push(comment.number);
    }
  }

  const blocks: IndexedDocBlock[] = mutableBlocks.map(({ node, ...block }) => {
    const frozen: IndexedDocBlock = block;
    blocksByNode.set(node, frozen);
    return frozen;
  });

  return { headingsByNode, blocksByNode, blocks };
}

export interface DocReadingScope {
  readonly blocks: readonly DocBlock[];
  readonly text: DocText;
  blockById(id: string | undefined): IndexedDocBlock | undefined;
  readonly plugin: () => (tree: DocHastNode) => void;
  headingFor(node: object | undefined): DocHeading | undefined;
  blockFor(node: object | undefined): IndexedDocBlock | undefined;
  findBlockId(start: number, end: number): string | undefined;
}

/** Connects `<Markdown>`'s rehype pass to Doc heading anchors, block IDs, and inline comment badges. */
export function createDocReadingScope(
  outline: DocOutline,
  openComments: readonly OpenAnchoredComment[],
  blocks: readonly DocBlock[] = [],
): DocReadingScope {
  let latest: IndexedDocHast = {
    headingsByNode: new WeakMap(),
    blocksByNode: new WeakMap(),
    blocks: [],
  };
  return {
    blocks,
    text: outline.text,
    blockById: (id) => id === undefined ? undefined : latest.blocks.find((block) => block.blockId === id),
    plugin: () => (tree: DocHastNode) => {
      latest = indexDocHastTree(tree, outline, openComments);
    },
    headingFor: (node) => (node === undefined ? undefined : latest.headingsByNode.get(node)),
    blockFor: (node) => (node === undefined ? undefined : latest.blocksByNode.get(node)),
    findBlockId: (start, end) => findBestBlockIdForSpan(latest.blocks, start, end),
  };
}
