/**
 * A rehype plugin: HTML written in a message becomes the text it was written
 * as. Without it the sanitizer that runs next would drop it, and with it
 * whatever the writer meant to say about a tag.
 */

interface TreeNode {
  type: string;
  value?: string;
  children?: TreeNode[];
}

function rewrite(node: TreeNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "raw") child.type = "text";
    else rewrite(child);
  }
}

export const htmlAsText = (): ((tree: TreeNode) => void) => rewrite;
