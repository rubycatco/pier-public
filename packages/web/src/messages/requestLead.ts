import { lastLetterAt } from "@pier/design/lastLetter";

import type { HastNode } from "./imagePreview.ts";
import { media } from "./messageAttachments.ts";
import type { MdastNode } from "./pierRefs.ts";

const MAX_LEAD_LENGTH = 88;

/** Letters in links and marks count towards the limit, but punctuation inside them cannot end the lead. */
function lengthOf(node: MdastNode): number {
  if (node.type === "image" || node.type === "imageReference" || node.type === "break") return Infinity;
  return node.value?.length ?? node.children?.reduce((n, child) => n + lengthOf(child), 0) ?? 0;
}

/**
 * Set a short opening sentence in the title face on a request without a separate question.
 * Keep one Markdown tree so references, code and emphasis are never split between two renders.
 * Leave a long opening or a block of material in the ordinary reading face.
 */
export function highlightRequest() {
  return (tree: MdastNode): void => {
    const block = tree.children?.[0];
    if (block?.type !== "paragraph" || !block.children?.length) return;
    const items = block.children;
    let count = 0;
    let end = 0;
    for (const node of items) {
      if (node.type === "break") break;
      const text = node.type === "text" ? node.value : undefined;
      const stop = text && /[？！。]|[?!.](?=\s|$)/u.exec(text);
      if (text && stop) {
        const offset = stop.index + 1;
        count += offset;
        if (count > MAX_LEAD_LENGTH) return;
        if (offset < text.length) {
          items.splice(end, 1, { type: "text", value: text.slice(0, offset) }, { type: "text", value: text.slice(offset) });
        }
        end++;
        break;
      }
      count += lengthOf(node);
      if (count > MAX_LEAD_LENGTH) return;
      end++;
    }
    if (end === 0) return;
    const lead = items.splice(0, end);
    items.unshift({ type: "strong", data: { hName: "b" }, children: lead });
  };
}

/** Where the last line of words ends among `nodes`: lines of only pictures or files are left whole for their row. */
function endOfWords(nodes: readonly HastNode[]): number {
  let end = 0;
  let words = false;
  nodes.forEach((node, at) => {
    if (node.tagName === "br") words = false;
    else if (node.type !== "text" || node.value?.trim()) {
      words ||= node.tagName !== "img" && !media(node);
      if (words) end = at + 1;
    }
  });
  return end;
}

/** The block that asks: the first paragraph with words, or without one the first heading, or the end of a list or quote. */
function askingBlock(blocks: readonly HastNode[] = []): HastNode | undefined {
  const first = (name: RegExp) => blocks.find(({ tagName = "", children = [] }) => name.test(tagName) && endOfWords(children));
  const own = first(/^p$/) ?? first(/^h\d$/);
  if (own) return own;
  const group = first(/^([uo]l|blockquote)$/);
  if (group?.tagName === "blockquote") return askingBlock(group.children);
  const item = group?.children?.findLast((node) => node.tagName === "li");
  return item && (askingBlock(item.children) ?? item);
}

/**
 * End the opening sentence of a request in the red dot, or its first words where no sentence is set apart.
 * It runs on sanitized HTML, before attachments are grouped.
 */
export function endInYouDot() {
  return (tree: HastNode): void => {
    const block = askingBlock(tree.children);
    const lead = block?.children?.[0];
    const asked: { children?: readonly HastNode[] | undefined } | undefined = lead?.tagName === "b" ? lead : block;
    const nodes = asked?.children ?? [];
    const at = endOfWords(nodes);
    const last = nodes[at - 1];
    if (!asked || !last) return;
    // After a link or code the dot stands on its own.
    const { value = "" } = last;
    const cut = lastLetterAt(value);
    asked.children = [
      ...nodes.slice(0, at - 1),
      value ? { ...last, value: value.slice(0, cut) } : last,
      { type: "element", tagName: "span", properties: { className: "asked-end", dataYouDot: "" }, children: [{ type: "text", value: value.slice(cut) }] },
      ...nodes.slice(at),
    ];
  };
}
