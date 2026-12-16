/**
 * A Task made from a passage of a Doc (T-897, D-169 A1): the lines its brief starts with to say where it comes from,
 * and where the Task's reference goes when it is written back onto the passage's line. The web page and the CLI
 * write the brief; the server writes the reference back, in the transaction that makes the Task.
 */

import { docStructure, fenceAfter } from "./docOutline.ts";

/**
 * What a brief starts with: where the Task comes from and the passage, all as a `>` quote, so that nothing in a
 * heading or the passage (`@name`) calls anyone, then a blank line for what its maker writes. `start` is where the
 * passage is in `content` (the selection's own place when the text occurs more than once); left out, its first
 * occurrence. Without a passage, the Doc's title.
 */
export function docPassageSource(ref: string, content: string, quote?: string, start?: number): string {
  const structure = docStructure(content);
  if (quote === undefined || quote.trim() === "") {
    const title = structure.title?.replace(/^#\s*/, "").trim();
    return `> From ${ref}${title === undefined || title === "" ? "" : `「${title}」`}.\n\n`;
  }
  const at = start ?? content.indexOf(quote);
  const section = at < 0 ? undefined : structure.sections.findLast((candidate) => candidate.start <= at);
  const from = `From ${ref}${section === undefined ? "" : ` §${section.number}「${section.text}」`}:`;
  const lines = quote.trim().split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line.replace(/\r$/, "")}`));
  return `> ${from}\n>\n${lines.join("\n")}\n\n`;
}

/** A brief that starts with where it comes from, then what its maker wrote, if anything. */
export const briefFromPassage = (source: string, brief: string | undefined): string =>
  brief === undefined || brief.trim() === "" ? source.trimEnd() : `${source}${brief}`;

/** Each line of the text, where it starts, and whether it is part of a fenced code block. */
function* fencedLines(content: string): Generator<{ readonly line: string; readonly start: number; readonly fenced: boolean }> {
  let fence: string | undefined;
  let start = 0;
  for (const line of content.split("\n")) {
    const step = fenceAfter(fence, line);
    fence = step.fence;
    yield { line, start, fenced: step.fenced };
    start += line.length + 1;
  }
}

/** Why a Task's reference cannot go onto the line of a quote. */
export type TaskLinkRefusal = "not_found" | "ambiguous" | "multiline" | "code";

export type TaskLinkPoint =
  | { readonly ok: true; readonly at: number }
  | { readonly ok: false; readonly reason: TaskLinkRefusal; readonly occurrences: number };

/** A table row: from its first `|` to its last, which an appended reference must stay inside. */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
/** A heading's closing `#` sequence, which an appended reference must stay before. */
const CLOSING_HASHES = /^ {0,3}#{1,6}[ \t].*?([ \t]+#+)[ \t]*$/;

/**
 * Where ` (T-n)` goes for `quote`: at the end of the one line it is on, before trailing spaces, inside a table
 * row's last cell, or before a heading's closing `#`s. Refused when the quote is not in the text exactly once,
 * spans lines, or is in a fenced code block.
 */
export function taskLinkPoint(content: string, quote: string): TaskLinkPoint {
  const first = quote === "" ? -1 : content.indexOf(quote);
  const occurrences = first === -1 ? 0 : content.indexOf(quote, first + 1) === -1 ? 1 : 2;
  if (occurrences !== 1) return { ok: false, reason: occurrences === 0 ? "not_found" : "ambiguous", occurrences };
  if (quote.includes("\n")) return { ok: false, reason: "multiline", occurrences };
  for (const { line, start, fenced } of fencedLines(content)) {
    if (start + line.length < first) continue;
    if (fenced) return { ok: false, reason: "code", occurrences };
    const text = line.replace(/\r$/, "");
    let end = text.trimEnd().length;
    if (TABLE_ROW.test(text)) end = text.slice(0, text.lastIndexOf("|")).trimEnd().length;
    else {
      const closing = CLOSING_HASHES.exec(text)?.[1];
      if (closing !== undefined) end = text.trimEnd().length - closing.length;
    }
    return { ok: true, at: start + end };
  }
  return { ok: false, reason: "not_found", occurrences: 0 };
}

/** The text with ` (T-n)` at `at`. */
export const withTaskLink = (content: string, at: number, ref: string): string => `${content.slice(0, at)} (${ref})${content.slice(at)}`;
