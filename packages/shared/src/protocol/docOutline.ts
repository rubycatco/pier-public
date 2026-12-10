/**
 * A Doc's structure for reading it a part at a time (T-203): its title, its opening, and its sections, numbered
 * in the order they appear. `pier doc show D-n --outline` prints the outline, `pier doc show D-n --section <n>`
 * one section, and a channel's guide is shown to a session as its opening and outline.
 *
 * - A heading is an ATX heading (`#` to `######`) outside a fenced code block. Setext headings (a line of `===`
 *   or `---` under the text) are not read as headings.
 * - The title is the first heading when it is a level-1 heading and the only one, as the web page's table of
 *   contents takes it (`packages/web/src/docs/toc.ts`). It gets no number.
 * - The opening is the text before the first numbered heading, without the title's line. A Doc's line of
 *   status, conclusion and next step goes there.
 * - A section runs from its heading to the next heading of the same or a higher level, its subsections included.
 *   Numbers run 1, 2, 3… over every heading but the title, so headings with the same text differ by number.
 */

export interface DocSection {
  /** 1, 2, 3… in the order the headings appear. */
  readonly number: number;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  /** The heading's line as written, trimmed, such as `## Merging`. */
  readonly heading: string;
  /** The heading's text, without the `#` marks around it. */
  readonly text: string;
  /** Where its heading's line starts in the Doc. */
  readonly start: number;
  /** Where the section ends: the start of the next heading of its level or higher, or the end of the Doc. */
  readonly end: number;
  /** How many lines it has, its heading's included and blank lines at its end left out. */
  readonly lines: number;
}

export interface DocStructure {
  /** The title's line as written, or null when the Doc has none. */
  readonly title: string | null;
  /** The text before the first section, without the title's line, trimmed of blank lines around it. */
  readonly opening: string;
  readonly sections: readonly DocSection[];
}

interface HeadingLine {
  readonly start: number;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly line: string;
  readonly text: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
/** A closing sequence of `#`, which is no part of the heading's text: `## Merging ##`. */
const CLOSING = /(?:^|[ \t]+)#+$/;

/** The headings of the text, in order. A `#` line inside a fenced code block is no heading. */
function headingLines(content: string): HeadingLine[] {
  const headings: HeadingLine[] = [];
  let fence: string | undefined;
  let offset = 0;
  for (const line of content.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (marker !== undefined && fence === undefined) fence = marker;
    else if (marker !== undefined && fence !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    else if (fence === undefined) {
      const match = HEADING.exec(line.replace(/\r$/, ""));
      if (match !== null) {
        const level = match[1]!.length as HeadingLine["level"];
        headings.push({ start: offset, level, line: line.trim(), text: (match[2] ?? "").replace(CLOSING, "").trim() });
      }
    }
    offset += line.length + 1;
  }
  return headings;
}

const lineEnd = (content: string, start: number): number => {
  const end = content.indexOf("\n", start);
  return end === -1 ? content.length : end + 1;
};

const trimBlankLines = (text: string): string => text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

export function docStructure(content: string): DocStructure {
  const headings = headingLines(content);
  const first = headings[0];
  const title = first !== undefined && first.level === 1 && headings.filter((heading) => heading.level === 1).length === 1 ? first : undefined;
  const numbered = title === undefined ? headings : headings.slice(1);

  const sections = numbered.map((heading, index): DocSection => {
    const next = numbered.slice(index + 1).find((later) => later.level <= heading.level);
    const end = next?.start ?? content.length;
    return {
      number: index + 1,
      level: heading.level,
      heading: heading.line,
      text: heading.text,
      start: heading.start,
      end,
      lines: content.slice(heading.start, end).trimEnd().split("\n").length,
    };
  });

  const openingEnd = numbered[0]?.start ?? content.length;
  const opening =
    title === undefined
      ? content.slice(0, openingEnd)
      : content.slice(0, title.start) + content.slice(lineEnd(content, title.start), openingEnd);
  return { title: title?.line ?? null, opening: trimBlankLines(opening), sections };
}

/** A section's text as it is in the Doc, so that it can be quoted to edit it. */
export const sectionText = (content: string, section: DocSection): string => content.slice(section.start, section.end).trimEnd();

/** A line of the outline: its number, its heading as written, indented under the heading it belongs to, and its size. */
export function formatSectionLine(section: DocSection, topLevel: number): string {
  return `§${section.number}  ${"  ".repeat(Math.max(0, section.level - topLevel))}${section.heading}  (${section.lines} ${section.lines === 1 ? "line" : "lines"})`;
}

/** The highest level among the sections, which the outline does not indent. */
export const topLevelOf = (sections: readonly DocSection[]): number => Math.min(6, ...sections.map((section) => section.level));

export type FoundSection =
  | { readonly found: DocSection }
  | { readonly found: null; readonly candidates: readonly DocSection[] };

const normalized = (text: string): string => text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The section a reader names: by its number (`3` or `§3`), or by its heading's text, which matches when it is the
 * same text or, failing that, part of exactly one heading. Not found, the candidates are empty; named ambiguously,
 * they are the sections it could mean.
 */
export function findSection(structure: DocStructure, name: string): FoundSection {
  const number = /^§?\s*(\d+)$/.exec(name.trim())?.[1];
  if (number !== undefined) {
    const section = structure.sections[Number(number) - 1];
    return section === undefined ? { found: null, candidates: [] } : { found: section };
  }
  const wanted = normalized(name.replace(/^#+\s*/, ""));
  if (wanted === "") return { found: null, candidates: [] };
  const same = structure.sections.filter((section) => normalized(section.text) === wanted);
  const candidates = same.length > 0 ? same : structure.sections.filter((section) => normalized(section.text).includes(wanted));
  return candidates.length === 1 ? { found: candidates[0]! } : { found: null, candidates };
}
