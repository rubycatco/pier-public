/**
 * A message's conclusion, for reading it where only that fits (T-1666): the line after its `TL;DR:`, or the sentences
 * its first paragraph opens with. It stays Markdown, so it is never cut inside code, a link or bold.
 */

import { summarizeThreadTopic, textWidth, tldrLine, withoutTldrLabel } from "@pier/shared/protocol";

/** What is read of a message from the database to find its conclusion. */
export const CONCLUSION_SOURCE_CHARS = 2_000;
/** As many whole sentences as fit in this width (`textWidth`): about three lines of a wide pane. */
const SENTENCES_WIDTH = 300;
/** A `TL;DR:` line is one its writer meant to be read, so it is kept in full, but for one longer than any should be. */
const TLDR_WIDTH = 1_000;
/** A first sentence longer than that is kept whole up to this width, then cut between words with `…`. */
const MAX_WIDTH = 600;
/** Of a message with no words to open with, such as a picture, code or a table: as much as any one-line preview. */
const PLAIN_CHARS = 120;

const PICTURES = /!\[[^\]]*\]\([^)]*\)/g;
/** Someone else's words, quoted before the answer to them. */
const LEADING_QUOTE = /^(?:[ \t]*>[^\n]*(?:\n|$)|[ \t]*\n)+/;
const FIRST_LINE_MARK = /^(?:#{1,6}|[-*+]|\d+[.)])\s+/;
/** Where the first paragraph ends: a blank line, or a list, quote, table, heading or code block right under it. */
const PARAGRAPH_END = /\n\s*\n|\n(?=\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[>|]|```|~~~))/;
/** A paragraph that is nothing, a rule, a code block or a table. */
const NO_WORDS = /^(?:[-*_\s]*$|```|~~~|\|)/;

export interface Conclusion {
  /** Markdown on one paragraph; empty only when the message holds nothing to show. */
  readonly line: string;
  /** Whether that is all the message says. */
  readonly whole: boolean;
}

/** `more`: the message goes on after `content`, which is only what was read of it. */
export function conclusionLine(content: string, more = false): Conclusion {
  const text = content.replaceAll("\r\n", "\n").trim();
  const answer = text.replaceAll(PICTURES, "").replace(LEADING_QUOTE, "").trim();
  const labelled = tldrLine(answer) !== undefined;
  // `**TL;DR: It is ready.**`: the marks that open it go with the label, so those that close it go too.
  const body = (labelled ? withoutTldrLabel(answer).replace(/^([^*\n]*)\*\*(?=\n|$)/, "$1") : answer.replace(FIRST_LINE_MARK, "")).trim();
  const paragraph = (labelled ? body.split("\n", 1) : body.split(PARAGRAPH_END, 1))[0]!.trim();
  const line = NO_WORDS.test(paragraph) ? undefined : openingOf(paragraph, labelled ? TLDR_WIDTH : SENTENCES_WIDTH);
  if (line === undefined) return { line: summarizeThreadTopic(text, PLAIN_CHARS) ?? "", whole: false };
  // A picture or a quote taken out is left out: it has to be opened to be seen.
  return { line, whole: !more && line === body && answer === text };
}

/** What is kept or left as one piece: code, a link, bold, struck or emphasized text, and what is in brackets. */
const SPANS =
  /(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)|\[[^[\]]*\]\((?:[^()]|\([^()]*\))*\)|(\*\*|__|~~)(?=\S)[^]*?\S\2|(?<![\w*])([*_])(?=[^\s*_])[^]*?[^\s*_]\3(?![\w*])|\([^()]*\)|（[^（）]*）|「[^「」]*」|《[^《》]*》/g;

/** `text` as its `SPANS` and, between them, its characters. A mark with no partner is a character, as Markdown has it. */
function* piecesOf(text: string): Generator<string> {
  let from = 0;
  for (const span of text.matchAll(SPANS)) {
    yield* text.slice(from, span.index);
    yield span[0];
    from = span.index + span[0].length;
  }
  yield* text.slice(from);
}

/** The sentences `text` opens with that fit in `fits`; undefined when it has no place to cut it between two pieces. */
function openingOf(text: string, fits: number): string | undefined {
  let [width, at, sentenceEnd, wordEnd] = [0, 0, 0, 0];
  for (const piece of piecesOf(text)) {
    at += piece.length;
    width += textWidth(piece);
    if (width > fits && sentenceEnd > 0) return text.slice(0, sentenceEnd);
    if (width > Math.max(fits, MAX_WIDTH)) return wordEnd === 0 ? undefined : `${text.slice(0, wordEnd)}…`;
    const breaks = at === text.length || /\s/.test(text.charAt(at));
    // A sentence all in bold ends with the marks that close it.
    const last = piece.length > 1 ? piece.replace(/[*_~]+$/, "").slice(-1) : piece;
    if (/[。！？；]/.test(last) || (/[.!?;]/.test(last) && breaks)) sentenceEnd = at;
    if (piece.trim() !== "" && (breaks || textWidth(piece.slice(-1)) === 2)) wordEnd = at;
  }
  return text;
}
