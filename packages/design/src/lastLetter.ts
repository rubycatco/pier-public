/** Where the last letter or mark of a question starts. An emoji, or a letter with an accent of its own, is not cut in two. */
export function lastLetterAt(text: string): number {
  return text.length - (/[\p{L}\p{N}\p{P}]$/u.exec(text)?.[0].length ?? 0);
}
