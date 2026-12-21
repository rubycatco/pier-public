/**
 * Only the numbered link in a daily thread comes from Pier (server tasks/repoPulls.ts). Everything that follows
 * it, including any Markdown or @handles in the GitHub title, is plain text.
 */
export function repoPullLine(content: string) {
  const prefix = /^(Merged|Closed) \[#([1-9]\d*)\]\((https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\2)\)(?=[ ,])/.exec(content);
  if (!prefix) return undefined;
  return { action: prefix[1], number: prefix[2], url: prefix[3], rest: content.slice(prefix[0].length) };
}
