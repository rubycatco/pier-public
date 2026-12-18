/**
 * Where the passage a comment quotes is, among the places its text occurs in its block. The page marks the same
 * occurrence in the rendered text, so a comment on the second of two equal phrases marks the second one.
 */

/** Where `needle` occurs in `text` for the `nth` time (from 0), counting overlapping occurrences; -1 when it does not. */
export function nthIndexOf(text: string, needle: string, nth: number): number {
  if (needle === "" || nth < 0) return -1;
  let at = text.indexOf(needle);
  for (let seen = 0; at !== -1 && seen < nth; seen += 1) at = text.indexOf(needle, at + 1);
  return at;
}

/** How many times the quote at `start` already occurs in `content` from `blockStart` on: 0 for the first. */
export function quoteOccurrence(content: string, blockStart: number, start: number, end: number): number {
  const quote = content.slice(start, end);
  if (quote === "" || start < blockStart) return 0;
  let count = 0;
  for (let at = content.indexOf(quote, blockStart); at !== -1 && at < start; at = content.indexOf(quote, at + 1)) count += 1;
  return count;
}
