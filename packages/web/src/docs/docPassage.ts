import { docPassageSource } from "@pier/shared/protocol";

import { passageText, type DocBlock, type EditPoint } from "@pier/editor/docBlocks";
import type { PassageScope } from "@pier/editor/passages";

export function quoteForMessage(ref: string, content: string, block: DocBlock): string {
  return docPassageSource(ref, content, passageText(content, block), block.from);
}

export function firstVisibleBlock(prose: HTMLElement | null, scope: PassageScope): EditPoint {
  if (!prose) return { pos: 0 };
  const top = Math.max(prose.closest("article")?.getBoundingClientRect().top ?? 0, prose.closest(".doc-reader")?.getBoundingClientRect().top ?? 0);
  for (const host of prose.querySelectorAll<HTMLElement>("[data-doc-block]")) {
    const rect = host.getBoundingClientRect();
    const leaf = scope.blockById(host.dataset.docBlock);
    if (rect.height && rect.bottom > top && leaf) return { pos: leaf.start, top: Math.max(top, rect.top) };
  }
  return { pos: 0 };
}
