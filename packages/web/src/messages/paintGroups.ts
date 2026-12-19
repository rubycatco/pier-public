import { createContext } from "react";

/**
 * Whether message bodies here wrap their blocks for painting (T-1211): in a thread on a touch screen, where
 * `keepLongRepliesPainted` gives long replies layers of their own while the screen is narrow. Wide or narrow, the
 * blocks stay wrapped, so turning the phone never remounts them.
 */
export const PaintGroupsContext = createContext(false);

interface HastNode {
  readonly type: string;
  readonly tagName?: string | undefined;
  readonly value?: string | undefined;
  children?: HastNode[] | undefined;
}

/** Fewer blocks than this cover themselves well enough. */
const MIN_BLOCKS = 3;

/** About one line of text in a reply on a phone, counting a CJK character as 2: what each block, row or line adds. */
const LINE = 50;
const LINES = new Set(["p", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr"]);
/** A picture in a reply is shown a few lines tall. */
const PICTURE = 5 * LINE;

/** Roughly how tall a block is drawn, from its text alone: the trees are made before anything is laid out. */
export function blockWeight(node: HastNode): number {
  if (node.type === "text") {
    let weight = 0;
    for (const char of node.value ?? "") weight += char === "\n" ? LINE : char.codePointAt(0)! >= 0x2e80 ? 2 : 1;
    return weight;
  }
  if (node.tagName === "img") return PICTURE;
  const inner = (node.children ?? []).reduce((sum, child) => sum + blockWeight(child), 0);
  return LINES.has(node.tagName ?? "") ? inner + LINE : inner;
}

/** Where to split blocks so the two sides are about equally tall: the index of the first block of the second. */
function middle(weights: readonly number[]): number {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let best = 1;
  let before = weights[0]!;
  let gap = Math.abs(2 * before - total);
  for (let index = 2; index < weights.length; index++) {
    before += weights[index - 1]!;
    const next = Math.abs(2 * before - total);
    if (next < gap) [best, gap] = [index, next];
  }
  return best;
}

/**
 * Splits blocks in two about equally tall halves, then each half again, down to single blocks, so that any run of
 * them is covered by a few wrappers as tall as can be. A single block stays as it is. `className` is what a wrapper
 * is besides a paint group.
 */
export function paintTree(blocks: readonly HastNode[], className: readonly string[]): HastNode[] {
  return split(blocks, blocks.map(blockWeight), className);
}

function split(blocks: readonly HastNode[], weights: readonly number[], className: readonly string[]): HastNode[] {
  if (blocks.length <= 1) return [...blocks];
  const at = middle(weights);
  return [group(blocks.slice(0, at), weights.slice(0, at), className), group(blocks.slice(at), weights.slice(at), className)];
}

function group(blocks: readonly HastNode[], weights: readonly number[], className: readonly string[]): HastNode {
  if (blocks.length === 1) return blocks[0]!;
  return {
    type: "element",
    tagName: "div",
    properties: { className: [...className], dataPaintGroup: true },
    children: split(blocks, weights, className),
  } as HastNode;
}

const meaningful = (nodes: readonly HastNode[]): HastNode[] =>
  nodes.filter((node) => node.type !== "text" || node.value?.trim() !== "");

/**
 * A rehype plugin: wraps a message's top-level blocks, and the items of each long list among them, in balanced trees
 * of `div[data-paint-group]`. iOS WebKit paints a layer taller than 1,024 px in tiles, and only those around what is in
 * view, so a long reply gets layers on the largest wrappers short enough to be painted whole instead (T-1211).
 * Top-level wrappers are Markdown too, so their blocks keep the spacing between them; list items have none to keep.
 * The trees depend only on the text, so they are there from the first render and React never moves a block.
 */
export function paintGroups() {
  return (tree: { children: HastNode[] }): void => {
    const blocks = meaningful(tree.children);
    for (const block of blocks) {
      if (block.type !== "element" || (block.tagName !== "ul" && block.tagName !== "ol")) continue;
      const items = meaningful(block.children ?? []);
      if (items.length >= MIN_BLOCKS) block.children = paintTree(items, []);
    }
    if (blocks.length >= MIN_BLOCKS) tree.children = paintTree(blocks, ["markdown"]);
  };
}
