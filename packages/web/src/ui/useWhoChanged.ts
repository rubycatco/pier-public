import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";

import { renderedBlock } from "@pier/editor/docBlocks";
import type { DocReadingScope } from "../docs/toc.ts";
import { whoChanged } from "../docs/whoChanged.ts";
import "./whoChanged.css";

const NOBODY: ReadonlyMap<number, string> = new Map();
/** Between the text and a name, and between the name and what is beside the text. */
const GAPS = 12 + 8;

/** How wide a name is as `whoChanged.css` sets it. */
function nameWidth(name: string, root: HTMLElement): number {
  const canvas = document.createElement("canvas").getContext("2d");
  if (canvas === null) return Infinity;
  canvas.font = `400 11px ${getComputedStyle(root).getPropertyValue("--font-sans")}`;
  return canvas.measureText(name).width;
}

/**
 * Marks what others changed since the reader opened the Doc, with who did, until they press one of those blocks.
 * `latest` is the Doc once it was read from the server on this visit: what a cache still had is no beginning.
 */
export function useWhoChanged(prose: RefObject<HTMLElement | null>, latest: DocContentResponse | undefined, content: string, scope: DocReadingScope, me: string): void {
  const [since, setSince] = useState<number>();
  const version = latest?.doc.version;
  useEffect(() => {
    if (version !== undefined) setSince((now) => now ?? version);
  }, [version]);
  const names = useMemo(
    () => (latest === undefined || since === undefined || latest.doc.version <= since ? NOBODY : whoChanged(latest, since, me, content, scope.blocks)),
    [latest, since, me, content, scope],
  );
  useLayoutEffect(() => {
    const root = prose.current;
    if (root === null || names.size === 0) return;
    const byBlock = new Map([...names].map(([index, author]) => [scope.blocks[index], author]));
    const marked = new Set<HTMLElement>();
    for (const leaf of root.querySelectorAll<HTMLElement>("[data-doc-block]")) {
      const found = renderedBlock(leaf, scope);
      const author = found && byBlock.get(found.block);
      if (found === undefined || author === undefined) continue;
      found.element.dataset.changedBy = author;
      found.element.title = `${author} changed this`;
      marked.add(found.element);
    }
    // The names that fit beside the text. A row has none: beside its cells is the rest of the table's width.
    const widths = new Map([...new Set(names.values())].map((name) => [name, nameWidth(name, root)]));
    const beside = root.closest("article") ?? root;
    const place = () => {
      const room = beside.getBoundingClientRect().right - root.getBoundingClientRect().right - GAPS;
      for (const element of marked) {
        const name = element.dataset.changedBy ?? "";
        if (element.tagName !== "TR" && (widths.get(name) ?? Infinity) <= room) element.dataset.changedName = name;
        else delete element.dataset.changedName;
      }
    };
    place();
    const resized = new ResizeObserver(place);
    resized.observe(beside);
    const pressed = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-changed-by]")) setSince(version);
    };
    root.addEventListener("click", pressed);
    return () => {
      resized.disconnect();
      root.removeEventListener("click", pressed);
      for (const element of marked) {
        delete element.dataset.changedBy;
        delete element.dataset.changedName;
        element.removeAttribute("title");
      }
    };
  }, [prose, names, scope, version]);
}
