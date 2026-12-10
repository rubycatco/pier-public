/**
 * The blocks that show a session the guide of the channel it works in: the Doc an owner bound to the channel
 * (docs/SESSION_MEMORY_CACHE.md, constraint 3).
 *
 * `<channel-guide>`: the Doc, once per session, after `<memory-index>` and before what woke the agent. When it is
 * longer than the allowance, it is cut where a heading begins, and the headings left out are listed.
 *
 * `<channel-guide-update>`: what changed in the Doc since the version the session was shown, as a diff.
 *
 * Both state facts and ask for nothing. Their whole text, escaping and the list of headings included, keeps to
 * one allowance in estimated tokens, the measure every limit on what an agent is shown uses.
 */

import { structuredPatch } from "diff";

import { escapePierTags, estimateTokens, lengthWithinTokens, type ChannelGuideSnapshot } from "@pier/shared/protocol";

/** How much of a guide, or of a change to it, a session is shown: as much as of MEMORY.md. */
export const GUIDE_TOKEN_LIMIT = 4_000;

/** A cut that would lose more than this share of the allowance to reach a line end is made mid-line instead. */
const LINE_BOUNDARY_FLOOR = 0.8;
/** A cut at a heading that would show less than this share of the allowance is made at a line end instead. */
const HEADING_BOUNDARY_FLOOR = 0.5;
/** At most this share of the allowance goes to listing the headings left out. */
const INDEX_SHARE = 0.25;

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

interface Heading {
  /** Where its line starts in the text. */
  readonly offset: number;
  readonly line: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;

/** The Markdown headings of the text, in order. A `#` line inside a fenced code block is no heading. */
export function headingsOf(text: string): Heading[] {
  const headings: Heading[] = [];
  let fence: string | undefined;
  let offset = 0;
  for (const line of text.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (marker !== undefined && fence === undefined) fence = marker;
    else if (marker !== undefined && fence !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    else if (fence === undefined && HEADING.test(line)) headings.push({ offset, line: line.trim() });
    offset += line.length + 1;
  }
  return headings;
}

const INDEX_TITLE = "[not shown here, by heading]";
const more = (count: number): string => `[and ${count} more ${count === 1 ? "heading" : "headings"}]`;

/** The headings left out, as many as fit in the allowance, and how many more there are. */
function indexWithin(headings: readonly Heading[], tokenLimit: number): string {
  if (headings.length === 0) return "";
  const reserve = estimateTokens(more(headings.length)) + 1;
  const lines = [INDEX_TITLE];
  let spent = estimateTokens(INDEX_TITLE) + 1;
  for (const heading of headings) {
    const line = escapePierTags(heading.line);
    const cost = estimateTokens(line) + 1;
    // The last one needs no room for saying how many more there are.
    const room = lines.length === headings.length ? tokenLimit : tokenLimit - reserve;
    if (spent + cost > room) break;
    lines.push(line);
    spent += cost;
  }
  const left = headings.length - (lines.length - 1);
  return left === 0 ? lines.join("\n") : [...lines, more(left)].join("\n");
}

/** The `<channel-guide>` block for the guide as it stands. */
export function channelGuideBlock(guide: ChannelGuideSnapshot, tokenLimit: number = GUIDE_TOKEN_LIMIT): string {
  const content = guide.content.trimEnd();
  const opening = (facts: string): string => `<channel-guide channel="${guide.channel}" doc="${guide.doc}" version="${guide.version}" bytes="${utf8Bytes(content)}" ${facts}>`;
  if (shownTokens(content) <= tokenLimit) {
    return `${opening('complete="true"')}\n${escapePierTags(content)}\n</channel-guide>`;
  }

  const headings = headingsOf(content);
  const reserve = Math.min(estimateTokens(indexWithin(headings, Number.MAX_SAFE_INTEGER)), Math.floor(tokenLimit * INDEX_SHARE));
  // A blank line between the text and the list of headings.
  const textLimit = tokenLimit - reserve - 1;
  let cut = prefixWithin(content, textLimit).length;
  const lastHeading = headings.filter((heading) => heading.offset > 0 && heading.offset <= cut).at(-1);
  if (lastHeading !== undefined && shownTokens(content.slice(0, lastHeading.offset)) >= textLimit * HEADING_BOUNDARY_FLOOR) {
    cut = lastHeading.offset;
  }
  const shown = content.slice(0, cut).trimEnd();
  const escaped = escapePierTags(shown);
  const index = indexWithin(
    headings.filter((heading) => heading.offset >= cut),
    tokenLimit - estimateTokens(escaped) - 1,
  );
  const body = [escaped, index].filter((part) => part !== "").join("\n\n");
  return `${opening(`complete="false" shown_bytes="${utf8Bytes(shown)}" rest="pier doc show ${guide.doc}"`)}\n${body}\n</channel-guide>`;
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
