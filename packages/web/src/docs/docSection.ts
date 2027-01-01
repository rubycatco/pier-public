/**
 * One section of a Doc as text (T-1724): what a card over `D-2 §1` shows of it, and what stays when only that section
 * is read. A section runs to the next heading of its own level or above, so it holds its subsections. Where a
 * reference lands is `landDocSection`'s to say, here as on the page.
 */

import { docBlocks, type DocBlock, type Span } from "@pier/editor/docBlocks";
import { parseDoc, type MdastNode } from "@pier/editor/passages";
import { landDocSection, type SectionLanding } from "./sectionLanding.ts";
import { extractDocOutline, type DocHeading } from "./toc.ts";

/** Where the section under `heading` ends in a text of `length` characters. */
export function sectionEnd(headings: readonly DocHeading[], heading: DocHeading, length: number): number {
  return headings.find((next) => next.startOffset > heading.startOffset && next.depth <= heading.depth)?.startOffset ?? length;
}

/** The headings `heading` is under, outermost first, then itself. */
export function headingPath(headings: readonly DocHeading[], heading: DocHeading): DocHeading[] {
  const path: DocHeading[] = [];
  for (const each of headings) {
    if (each.startOffset > heading.startOffset) break;
    while (path.length > 0 && path.at(-1)!.depth >= each.depth) path.pop();
    path.push(each);
  }
  return path;
}

export interface FoundSection {
  readonly landing: Exclude<SectionLanding, { kind: "lost" }>;
  /** The text below the heading, without the blank lines around it. Empty when there is none. */
  readonly body: Span;
  readonly blocks: readonly DocBlock[];
  /** Each `[text][name]` in it, with the `[name]: https://…` that makes it a link, wherever in the Doc that stands. */
  readonly links: readonly { readonly at: number; readonly definition: Span }[];
}

/** The link names no section that is in the Doc now. */
interface NoSection {
  readonly landing: SectionLanding | undefined;
  readonly body?: undefined;
}

/** The section `section` and `title` name, as a link to it does. */
export function findDocSection(content: string, section: string, title?: string): FoundSection | NoSection {
  const root = parseDoc(content);
  const { headings } = extractDocOutline(content, root);
  const landing = landDocSection(headings, content, section, title);
  if (landing === undefined || landing.kind === "lost") return { landing };
  const start = landing.heading.endOffset;
  const text = content.slice(start, sectionEnd(headings, landing.heading, content.length));
  // Blank lines only: the spaces before the first words may be what makes them code.
  const from = start + (text.trim() === "" ? 0 : /^(?:[ \t]*\r?\n)*/.exec(text)![0].length);
  const body = { from, to: Math.max(from, start + text.trimEnd().length) };
  const blocks = docBlocks(content, root).filter((block) => block.from >= body.from && block.from < body.to);
  return { landing, body, blocks, links: linksByName(root).filter(({ at }) => at >= body.from && at < body.to) };
}

function linksByName(root: MdastNode): { at: number; definition: Span }[] {
  const definitions = new Map<string, Span>();
  const uses: { at: number; name: string }[] = [];
  const visit = (node: MdastNode): void => {
    const from = node.position?.start?.offset;
    const to = node.position?.end?.offset;
    const name = node.identifier;
    if (name !== undefined && from !== undefined && to !== undefined) {
      // Of two with one name, Markdown takes the first.
      if (node.type === "definition" && !definitions.has(name)) definitions.set(name, { from, to });
      if (node.type === "linkReference" || node.type === "imageReference") uses.push({ at: from, name });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return uses.flatMap(({ at, name }) => {
    const definition = definitions.get(name);
    return definition === undefined ? [] : [{ at, definition }];
  });
}

/** `text`, the section or its beginning, as Markdown to show alone: what its links need from elsewhere comes after it. */
export function sectionMarkdown(content: string, { body, links }: FoundSection, text: string): string {
  const to = body.from + text.length;
  const missing = links.filter(({ at, definition }) => at < to && (definition.from < body.from || definition.to > to));
  const lines = new Set(missing.map(({ definition }) => content.slice(definition.from, definition.to)));
  return lines.size === 0 ? text : `${text}\n\n${[...lines].join("\n")}`;
}

/** The beginning of a section, whole blocks up to about `limit` characters, at least one: a block cut short may not read as Markdown. */
export function sectionLead(content: string, { body, blocks }: FoundSection, limit: number): string {
  let to = body.from;
  for (const block of blocks) {
    if (to > body.from && block.to - body.from > limit) break;
    to = block.to;
  }
  return content.slice(body.from, to);
}
