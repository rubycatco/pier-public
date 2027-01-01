/** Two stored versions of a Doc compared: on its page (T-1270), and where an agent says it changed the Doc (T-1723). */

import type { DocContentResponse } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import { hashForDoc } from "../routeHash.ts";
import type { DocBlock } from "@pier/editor/docBlocks";
import { quoteForMessage } from "./docPassage.ts";
import type { DocOutline } from "./toc.ts";
import { diffVersions, versionBlocks, type VersionDiff } from "./versionDiff.ts";

/** A version's text never changes: kept for the visit apart from the Doc's own queries, which events refresh. */
export const docVersionQuery = (api: Pick<Api, "docVersion">, ref: string, version: number) => ({
  queryKey: ["doc-version", ref, version],
  queryFn: () => api.docVersion(ref, version),
  staleTime: Infinity,
  retry: false,
});

export type VersionText = Pick<DocContentResponse, "content" | "blocks">;
export type VersionOutline = Pick<DocOutline, "headings" | "omittedLeadingH1Slug">;

type Headings = Pick<VersionOutline, "headings">;

export function diffDocVersions(before: VersionText, beforeOutline: Headings, after: VersionText, afterOutline: Headings): VersionDiff {
  const cut = ({ content, blocks }: VersionText, { headings }: Headings) =>
    versionBlocks(content, blocks, headings.map((heading) => heading.startOffset));
  return diffVersions(cut(before, beforeOutline), cut(after, afterOutline));
}

/**
 * Where to show a change in the Doc as it is now, which may be a later version than `content`: the block of that version at
 * `at`, quoted as a message quotes it. The page looks for the same words, then for the section by its heading, then by its
 * number, and says so when it had to (`passageLink.ts`, `sectionLanding.ts`).
 */
export function linkIntoText(ref: string, content: string, blocks: readonly DocBlock[], at: number): { readonly href: string; readonly source: string | undefined } {
  const block = blocks.find((each) => each.to > at);
  if (block === undefined) return { href: hashForDoc(ref), source: undefined };
  const source = quoteForMessage(ref, content, block);
  const [, number, heading] = /^> From \S+ §(\d+)「(.*)」:$/m.exec(source.slice(0, source.indexOf("\n"))) ?? [];
  return { href: hashForDoc(ref, number === undefined ? undefined : `§${number}`, heading), source };
}
