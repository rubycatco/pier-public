/**
 * Fenced blocks that Markdown shows as something other than code, wherever it is shown (T-1177): a `mermaid` block
 * as a diagram, a `pier-view` block as a live view of Tasks (T-705, a trial), and, in a Doc's text and a question's
 * detail on its card only, an `html` block as a page (T-692, T-1268; DESIGN.md §4.3). A place that lists many texts
 * in little room (a Board card, an Activity row) shows each as a button that draws it where it is: never as its source.
 */

import { TASK_VIEW_LANGUAGE } from "@pier/shared/protocol";

import { blockSource, diagramSource, type MarkdownNode } from "./diagram.ts";

export type RichBlockKind = "diagram" | "task-view" | "html";

export interface RichBlock {
  readonly kind: RichBlockKind;
  readonly source: string;
}

/** What the button that stands for a block says, where blocks are not drawn until asked. */
export const RICH_BLOCK_LABEL: Readonly<Record<RichBlockKind, string>> = {
  diagram: "Show diagram",
  "task-view": "Show Task view",
  html: "Show page",
};

/**
 * The block a `pre` element holds, when it is one of these, or undefined for code. `htmlBlocks` says the text is one
 * whose `html` blocks are pages: a Doc's, or a question's detail. Only a fence at the first column of its line makes
 * a view: one in a quote or a list item is code, as `pier doc show` reads it (`taskViewBlocks`).
 */
export function richBlockOf(pre: MarkdownNode | undefined, { htmlBlocks }: { readonly htmlBlocks: boolean }): RichBlock | undefined {
  const diagram = diagramSource(pre);
  if (diagram !== undefined) return { kind: "diagram", source: diagram };
  const { position } = (pre ?? {}) as { readonly position?: { readonly start?: { readonly column?: number } } };
  const view = position?.start?.column === 1 ? blockSource(pre, TASK_VIEW_LANGUAGE) : undefined;
  if (view !== undefined) return { kind: "task-view", source: view };
  const html = htmlBlocks ? blockSource(pre, "html") : undefined;
  return html === undefined ? undefined : { kind: "html", source: html };
}
