/**
 * How the search page (`#/search`) shows what `GET /api/search` found: a message as its reader sees it, not as its
 * Markdown source, cut to a short excerpt around the first word it holds, with the words marked where they appear
 * and its pictures beside it. The server matches each word as a substring of the source, whatever its case, so the
 * page does too.
 */

import { ATTACHMENTS_PATH } from "@pier/shared/protocol";

import { attachmentFilename, isAttachmentPath } from "./messages/imagePreview.ts";
import { plainText, withoutBlockMarks, type LinkText } from "./messages/refExcerpt.ts";

/** The words of a search, as the server splits them. */
export const searchWords = (q: string): readonly string[] => q.trim().split(/\s+/).filter((word) => word !== "");

/** A picture attached to a found message. */
export interface FoundImage {
  readonly path: string;
  readonly name: string;
}

const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/;
/** The row of dashes under a table's head. */
const TABLE_RULE = /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*(?::?-+:?\s*)?$/;
const HORIZONTAL_RULE = /^\s*(?:[-*_]\s*){3,}$/;

const holds = (text: string, word: string): boolean => text.toLowerCase().includes(word.toLowerCase());

/**
 * The lines of `content` as read: code as written, a table's cells between dots, no line that only draws. A line
 * that would lose one of `words` with its marks is shown as written, so the match stays to be seen: `__init__` in
 * code that only its indent tells, or in a Doc's line that comes without its fence. An attachment's address is not.
 */
function plainLines(content: string, words: readonly string[], linkText: LinkText): string[] {
  const lines = content.split(/\r?\n/);
  const shown: string[] = [];
  let fence: string | undefined;
  let inTable = false;
  for (const [at, line] of lines.entries()) {
    const mark = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (mark?.startsWith(fence) === true && line.trim() === mark) fence = undefined;
      else shown.push(line);
      continue;
    }
    fence = mark;
    if (line.trim() === "") inTable = false;
    else if (TABLE_RULE.test(line)) inTable = true;
    else if (mark === undefined && !HORIZONTAL_RULE.test(line)) {
      const isRow = inTable || line.trimStart().startsWith("|") || TABLE_RULE.test(lines[at + 1] ?? "");
      const read = isRow
        ? line
            .split(/(?<!\\)\|/)
            .map((cell) => plainText(cell, linkText).trim())
            .filter((cell) => cell !== "")
            .join(" · ")
        : plainText(withoutBlockMarks(line), linkText);
      const loses = !line.includes(`${ATTACHMENTS_PATH}/`) && words.some((word) => holds(line, word) && !holds(read, word));
      shown.push(loses ? line.trim() : read);
    }
  }
  return shown.filter((line) => line.trim() !== "");
}

/**
 * What stands for a link or a picture: its label, and when one of `words` is only in where it points, that too, so
 * the reader sees why it was found. An attachment points at its file name; its address is never shown.
 */
function linkTextFor(words: readonly string[]): (label: string, target: string) => string {
  return (label, target) => {
    const place = isAttachmentPath(target) ? attachmentFilename(target) : target;
    if (label.trim() === "") return place;
    const said = label.replace(/\\(.)/g, "$1");
    return words.some((word) => holds(place, word) && !holds(said, word)) ? `${label} (${place})` : label;
  };
}

/**
 * A found message as its reader sees it: its text, and the pictures attached to it, those named by one of `words`
 * first. A picture is left out of the text unless its name holds one of them.
 */
export function searchContent(content: string, words: readonly string[]): { readonly text: string; readonly images: readonly FoundImage[] } {
  const linkText = linkTextFor(words);
  const named: FoundImage[] = [];
  const others: FoundImage[] = [];
  const lines = plainLines(content, words, (label, target, image) => {
    const text = linkText(label, target);
    if (!image || !isAttachmentPath(target)) return text;
    const found = words.some((word) => holds(text, word));
    (found ? named : others).push({ path: target, name: label.trim() === "" ? attachmentFilename(target) : label.replace(/\\(.)/g, "$1") });
    return found ? text : "";
  });
  return { text: lines.join(" ").replace(/\s+/g, " ").trim(), images: [...named, ...others] };
}

/** A found line of a Doc as its reader sees it. The server cuts a long line, at times inside a link. */
export function searchDocLine(line: string, words: readonly string[]): string {
  const closed = line.replace(/!?\[((?:\\.|[^\]\\])*)\]\([^)\s]*…$/, "$1…");
  return plainLines(closed, words, linkTextFor(words)).join(" ");
}

/** How many characters an excerpt shows before the first word it holds. */
const LEAD = 40;

/**
 * `content` on one line, at most about `max` characters long, starting a little before the first of `words` it
 * holds; `…` marks where it was cut.
 */
export function searchExcerpt(content: string, words: readonly string[], max = 180): string {
  const text = content.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  const first = Math.min(
    ...words.map((word) => lower.indexOf(word.toLowerCase())).filter((at) => at >= 0),
    Number.POSITIVE_INFINITY,
  );
  let start = first === Number.POSITIVE_INFINITY ? 0 : Math.max(0, first - LEAD);
  start = Math.min(start, text.length - max);
  // Start at a word's beginning when one is close.
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space !== -1 && space - start < 15) start = space + 1;
  }
  const end = Math.min(text.length, start + max);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** `text` in pieces, each either one of `words` as it appears there (`hit`) or what lies between them. */
export function searchHighlights(text: string, words: readonly string[]): readonly { readonly text: string; readonly hit: boolean }[] {
  const wanted = words.filter((word) => word !== "").map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (wanted.length === 0) return text === "" ? [] : [{ text, hit: false }];
  // Longer words first, so a word inside another does not split it.
  const pattern = new RegExp(`(${wanted.toSorted((a, b) => b.length - a.length).join("|")})`, "iu");
  // With the words in a capturing group, every second piece is a word found.
  return text
    .split(pattern)
    .map((piece, at) => ({ text: piece, hit: at % 2 === 1 }))
    .filter((piece) => piece.text !== "");
}
