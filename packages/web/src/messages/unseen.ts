// Alone in its file: the buttons of a request use it, and the first page they load has no need of the rest (asWritten.ts).

/** Characters that take no room, turn the text around them, or look like a space that is not one. */
const NO_SHAPE = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Co}\p{Zl}\p{Zp}\u2800]/gu;

/** Whether the character at `at` only joins or styles the emoji around it. One that stands there for nothing is written out. */
function partOfEmoji(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 3), at);
  const after = text.slice(at + 1, at + 3);
  if (text[at] === "\ufe0f") return /\p{Extended_Pictographic}$/u.test(before) || (/[\d#*]$/.test(before) && after.startsWith("\u20e3"));
  return text[at] === "\u200d" && /(?:\p{Extended_Pictographic}\ufe0f?|\p{Emoji_Modifier})$/u.test(before) && /^\p{Extended_Pictographic}/u.test(after);
}

/** The text with each character nobody would see written out by its number. Line breaks and tabs stay. */
export function showUnseen(text: string): string {
  // The places the search gives are those of this text, so it is the one looked at, not the one with its old line ends.
  const lines = text.replaceAll("\r\n", "\n");
  return lines.replace(NO_SHAPE, (found: string, at: number) =>
    found === "\n" || found === "\t" || partOfEmoji(lines, at) ? found : `[U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);
}
