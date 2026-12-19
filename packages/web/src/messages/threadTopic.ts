/**
 * A thread's topic as a list or a thread's foot shows it (T-1213). On its own, with nothing imported, so the channel
 * page and the Threads page share it without one loading the other.
 */

const URL_PATTERN = /\bhttps?:\/\/(?:www\.)?([^\s<>()]+)/gi;

/**
 * `text` on one line with each web address shortened to its host and path (`example.com/blog/post`), so a message
 * that starts with a link reads as where it points rather than as `https://…`.
 */
export function oneLineTopic(text: string | undefined): string | undefined {
  const line = text
    ?.replace(/\s+/g, " ")
    .replace(URL_PATTERN, (_whole, rest: string) => rest.replace(/[/?#]+$/, ""))
    .trim();
  return line === undefined || line === "" ? undefined : line;
}
