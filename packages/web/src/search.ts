/**
 * How the search page (`#/search`) shows what `GET /api/search` found: a message cut to a short excerpt around
 * the first word it holds, and the words marked where they appear. The server matches each word as a substring,
 * whatever its case, so the page does too.
 */

/** The words of a search, as the server splits them. */
export const searchWords = (q: string): readonly string[] => q.trim().split(/\s+/).filter((word) => word !== "");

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
