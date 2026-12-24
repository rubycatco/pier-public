/**
 * A rehype plugin, after the sanitizer: a line may break before a reference that follows an arrow, a dash or a slash.
 * No browser breaks there by itself, so `T-1→T-2→T-3` was one word that pushed a table or a narrow page wide (T-1755).
 */

interface TreeNode {
  type: string;
  tagName?: string;
  properties?: { href?: unknown };
  value?: string;
  children?: TreeNode[];
}

const JOINER = /[→←↔–—~～/+=&|·]$/;

function visit(node: TreeNode): void {
  if (node.children === undefined) return;
  node.children = node.children.flatMap((child, at, all) => {
    visit(child);
    const joined = child.tagName === "a" && String(child.properties?.href).startsWith("#/") && JOINER.test(all[at - 1]?.value ?? "");
    return joined ? [{ type: "element", tagName: "wbr", properties: {}, children: [] }, child] : [child];
  });
}

export const breakBeforeRefs = (): ((tree: TreeNode) => void) => visit;
