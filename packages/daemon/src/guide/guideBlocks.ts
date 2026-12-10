/**
 * The blocks that show a session the guide of the channel it works in: the Doc an owner bound to the channel
 * (docs/SESSION_MEMORY_CACHE.md, constraint 3).
 *
 * `<channel-guide>`: the Doc, once per session, after `<memory-index>` and before what woke the agent. A Doc with
 * sections is shown as its opening and its numbered outline, and the session reads a section when it needs it
 * (`pier doc show D-n --section <n>`, T-203). A Doc without sections is shown whole, cut at the allowance.
 *
 * `<channel-guide-update>`: what changed in the Doc since the version the session was shown, as a diff.
 *
 * Both state facts and ask for nothing. Their whole text, escaping and the outline included, keeps to one
 * allowance in estimated tokens, the measure every limit on what an agent is shown uses.
 */

import { structuredPatch } from "diff";

import {
  docStructure,
  escapePierTags,
  estimateTokens,
  formatSectionLine,
  lengthWithinTokens,
  topLevelOf,
  type ChannelGuideSnapshot,
  type DocSection,
} from "@pier/shared/protocol";

/** How much of a guide, or of a change to it, a session is shown: as much as of MEMORY.md. */
export const GUIDE_TOKEN_LIMIT = 4_000;

/** A cut that would lose more than this share of the allowance to reach a line end is made mid-line instead. */
const LINE_BOUNDARY_FLOOR = 0.8;

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/** What text costs as it is shown: escaped. */
const shownTokens = (text: string): number => estimateTokens(escapePierTags(text));

/** The longest prefix of the text that costs no more than the allowance once escaped, ending at a line end when one is near. */
function prefixWithin(text: string, tokenLimit: number): string {
  let allowance = tokenLimit;
  let end = lengthWithinTokens(text, allowance);
  // Escaping makes text longer: give up what it adds until the escaped prefix fits.
  for (let over = shownTokens(text.slice(0, end)) - tokenLimit; over > 0 && end > 0; over = shownTokens(text.slice(0, end)) - tokenLimit) {
    allowance = Math.max(0, allowance - over);
    end = lengthWithinTokens(text, allowance);
  }
  if (end === text.length) return text;
  const lineEnd = text.lastIndexOf("\n", end);
  return text.slice(0, lineEnd >= end * LINE_BOUNDARY_FLOOR ? lineEnd : end);
}

/** At most this share of the allowance goes to a guide's title. */
const TITLE_SHARE = 0.1;
/** At most this share of the allowance is kept for the outline before the opening takes the rest. */
const OUTLINE_SHARE = 0.25;

/** What the session is told about reading the sections, and the whole outline, in the block. */
const sectionsLine = (doc: string): string => `[Sections, one at a time: pier doc show ${doc} --section <n>]`;
const outlineLine = (doc: string): string => `[Not all headings are listed: pier doc show ${doc} --outline lists them]`;
const openingGoesOn = (doc: string): string => `[The opening goes on: pier doc show ${doc}]`;

/** What lines cost as shown, each with its line end. */
const costOfLines = (lines: readonly string[]): number => lines.reduce((sum, line) => sum + estimateTokens(line) + 1, 0);

const closeGuide = (body: string): string => `${body}\n</channel-guide>`;

/**
 * The outline within the allowance: every heading when they fit; else those down to the deepest level that fits
 * whole; else as many top-level headings as fit. Numbers are those of the whole outline.
 */
function outlineWithin(sections: readonly DocSection[], tokenLimit: number): { readonly text: string; readonly complete: boolean } {
  const top = topLevelOf(sections);
  const linesOf = (chosen: readonly DocSection[]): string[] => chosen.map((section) => escapePierTags(formatSectionLine(section, top)));
  for (let level = 6; level >= top; level -= 1) {
    const lines = linesOf(sections.filter((section) => section.level <= level));
    if (costOfLines(lines) <= tokenLimit) return { text: lines.join("\n"), complete: lines.length === sections.length };
  }
  const lines: string[] = [];
  let spent = 0;
  for (const line of linesOf(sections.filter((section) => section.level === top))) {
    spent += estimateTokens(line) + 1;
    if (spent > tokenLimit) break;
    lines.push(line);
  }
  return { text: lines.join("\n"), complete: false };
}

/**
 * The `<channel-guide>` block for the guide as it stands. A guide with sections is shown as its title, its opening
 * and its outline, whatever its length: what every session must know goes in the opening, and the sections are read
 * when needed. A guide without sections is shown whole, cut at the allowance.
 */
export function channelGuideBlock(guide: ChannelGuideSnapshot, tokenLimit: number = GUIDE_TOKEN_LIMIT): string {
  const content = guide.content.trimEnd();
  const opening = (facts: string): string => `<channel-guide channel="${guide.channel}" doc="${guide.doc}" version="${guide.version}" bytes="${utf8Bytes(content)}" ${facts}>`;
  const { title, opening: lead, sections } = docStructure(content);

  if (sections.length === 0) {
    if (shownTokens(content) <= tokenLimit) return closeGuide(`${opening('complete="true"')}\n${escapePierTags(content)}`);
    const shown = prefixWithin(content, tokenLimit).trimEnd();
    return closeGuide(`${opening(`complete="false" shown_bytes="${utf8Bytes(shown)}" rest="pier doc show ${guide.doc}"`)}\n${escapePierTags(shown)}`);
  }

  // A title is a line, however long it is written: it gets no more than a share of the allowance.
  const shownTitle = title === null ? "" : prefixWithin(title, Math.floor(tokenLimit * TITLE_SHARE));
  // The lines always shown: the title, how to read a section, and how to list every heading should some be left out.
  const fixed = [shownTitle, sectionsLine(guide.doc), outlineLine(guide.doc), openingGoesOn(guide.doc)];
  // Each part is set off by a blank line: two line ends.
  const available = tokenLimit - fixed.reduce((sum, line) => sum + shownTokens(line) + 2, 0);
  const full = outlineWithin(sections, Number.MAX_SAFE_INTEGER);
  const outlineReserve = Math.min(estimateTokens(full.text), Math.floor(available * OUTLINE_SHARE));
  const shownLead = lead === "" ? "" : prefixWithin(lead, Math.max(0, available - outlineReserve)).trimEnd();
  const escapedLead = escapePierTags(shownLead);
  const outline = outlineWithin(sections, available - estimateTokens(escapedLead));

  const body = [
    escapePierTags(shownTitle),
    escapedLead,
    shownLead.length < lead.length ? openingGoesOn(guide.doc) : "",
    [sectionsLine(guide.doc), outline.text].filter((part) => part !== "").join("\n"),
    outline.complete ? "" : outlineLine(guide.doc),
  ].filter((part) => part !== "");
  return closeGuide(`${opening(`complete="false" shown="opening and outline" sections="${sections.length}"`)}\n${body.join("\n\n")}`);
}

/**
 * The `<channel-guide-update>` block for what changed from the version the session was shown to the guide as it
 * stands, or an empty string when no line did. Measured against the whole of that version, whatever part of it
 * the session was shown: the session knows which version it had, and may have read the rest.
 */
export function channelGuideUpdateBlock(
  seen: { readonly version: number; readonly content: string },
  guide: ChannelGuideSnapshot,
  tokenLimit: number = GUIDE_TOKEN_LIMIT,
): string {
  const { hunks } = structuredPatch("", "", seen.content, guide.content, "", "", { context: 3 });
  if (hunks.length === 0) return "";
  const diff = hunks
    .map((hunk) =>
      [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines.filter((line) => !line.startsWith("\\"))].join("\n"),
    )
    .join("\n");

  const shown = prefixWithin(diff, tokenLimit).trimEnd();
  const facts =
    shown.length === diff.length
      ? `bytes="${utf8Bytes(diff)}" complete="true"`
      : `bytes="${utf8Bytes(diff)}" complete="false" shown_bytes="${utf8Bytes(shown)}" rest="pier doc show ${guide.doc}"`;
  return `<channel-guide-update channel="${guide.channel}" doc="${guide.doc}" from_version="${seen.version}" version="${guide.version}" format="diff" ${facts}>\n${escapePierTags(shown)}\n</channel-guide-update>`;
}
