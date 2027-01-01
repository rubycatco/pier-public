import { docStructure } from "@pier/shared/protocol";

import { paneRoute } from "../paneRoute.ts";
import { placeFromHash } from "../routes.ts";
import { passageText, type DocBlock } from "@pier/editor/docBlocks";

export function quotedBlock(content: string, blocks: readonly DocBlock[], section: number | undefined, source: string) {
  const body = source.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (!/^> From D-\d+(?: §\d+「.*」)?:$/.test(body[0]!) || body[1] !== ">" || body.length < 3) return;
  const quote = body.slice(2).map((line) => line.replace(/^> ?/, "")).join("\n");
  const { sections } = docStructure(content);
  const from = section === undefined ? 0 : sections[section - 1]?.start;
  if (from === undefined) return;
  const to = sections[section ?? 0]?.start ?? content.length;
  const matches = blocks.filter((b) => b.from >= from && b.from < to &&
    passageText(content, b).trim().replace(/\r\n/g, "\n").replace(/^[ \t]+$/gm, "") === quote);
  return matches.length === 1 ? matches[0] : undefined;
}

interface Passage {
  readonly source: string;
  readonly href: string;
}

let pending: Passage | undefined;
const listeners = new Set<() => void>();

export function subscribePassage(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const pendingPassage = () => pending;

export function clearPassage() {
  window.removeEventListener("popstate", clearPassage);
  window.removeEventListener("hashchange", clearPassage);
  pending = undefined;
  for (const notify of listeners) notify();
}

/** Let the reference link choose its normal destination, including a pane or an already open Doc. */
export function followPassage(source: string, href: string) {
  const doc = placeFromHash(href);
  if (doc?.kind !== "doc") return;
  const route = paneRoute(location.hash);
  const target = route.detail ?? placeFromHash(route.base);
  if (target?.kind !== "doc" || target.ref !== doc.ref || target.section !== doc.section || target.heading !== doc.heading) return;
  pending = { source, href };
  window.addEventListener("popstate", clearPassage);
  window.addEventListener("hashchange", clearPassage);
  for (const notify of listeners) notify();
}
