/** Splits plain UI text, such as an event line, around the `@handle`s it names, so each can be drawn with its avatar. */

import { MENTION_PATTERN_SOURCE } from "./mention.ts";

export type HandlePart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "handle"; readonly handle: string };

/** Only handles `isKnown` accepts become parts of their own; anything else, `@all` or an e-mail address included, stays text. */
export function splitHandles(text: string, isKnown: (handle: string) => boolean): HandlePart[] {
  const parts: HandlePart[] = [];
  let start = 0;
  for (const match of text.matchAll(new RegExp(MENTION_PATTERN_SOURCE, "g"))) {
    const handle = match[1]!;
    if (!isKnown(handle)) continue;
    if (match.index > start) parts.push({ kind: "text", text: text.slice(start, match.index) });
    parts.push({ kind: "handle", handle });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ kind: "text", text: text.slice(start) });
  return parts;
}
