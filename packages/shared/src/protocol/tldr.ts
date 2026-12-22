/**
 * The server requires a TL;DR on long agent messages (T-241). The page recognizes the same label
 * and uses separate limits to decide when to fold a message (T-493).
 *
 * Measured on the text as written, not as rendered, so that an agent can check its own message before sending.
 */

/** Wider than this is long: about 400 CJK characters, or about 800 other characters (≈ 130 English words). */
export const LONG_MESSAGE_WIDTH = 800;
/** More non-blank lines than this is long. */
export const LONG_MESSAGE_LINES = 12;

/** East Asian wide and fullwidth characters (Unicode East Asian Width W/F), which take two columns. */
const WIDE =
  /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;

/** Columns a text takes, line breaks aside: a CJK character counts 2, any other character 1. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (char === "\n" || char === "\r") continue;
    width += WIDE.test(char) ? 2 : 1;
  }
  return width;
}

/** How long a message is: its width and its non-blank lines. */
export interface MessageSize {
  readonly width: number;
  readonly lines: number;
}

export function messageSize(text: string): MessageSize {
  return { width: textWidth(text), lines: text.split("\n").filter((line) => line.trim() !== "").length };
}

export function isLongMessage(size: MessageSize): boolean {
  return size.width > LONG_MESSAGE_WIDTH || size.lines > LONG_MESSAGE_LINES;
}

/**
 * `TL;DR:` or `TLDR：` (any case) at the start of a line, after any heading, list or emphasis marks, and something
 * said after it. Emphasis may close before or after the colon: `**TL;DR**:`, `**TL;DR:**`. Not in a `>` quote: a
 * TL;DR quoted from someone else is not this message's.
 */
const TLDR_LABEL = /^[\s#*_+-]*tl;?dr[*_]*\s*[:：]/iu;

/** The first non-blank line, when it is a TL;DR line; else undefined. */
export function tldrLine(text: string): string | undefined {
  const first = text.split("\n").find((line) => line.trim() !== "");
  const label = first === undefined ? null : TLDR_LABEL.exec(first);
  if (first === undefined || label === null) return undefined;
  // Something is said after the label, not just the emphasis that closes it.
  return /[^\s*_]/u.test(first.slice(label[0].length)) ? first.trim() : undefined;
}

/** `text` without the `TL;DR:` it opens with, for a one-line preview, where the label says nothing the reader needs. */
export function withoutTldrLabel(text: string): string {
  return tldrLine(text) === undefined ? text : text.replace(TLDR_LABEL, "").replace(/^[\s*_]+/u, "");
}

/** The size of a long message without a TL;DR line, which an agent may not send; else undefined. */
export function missingTldr(text: string): MessageSize | undefined {
  const size = messageSize(text);
  return isLongMessage(size) && tldrLine(text) === undefined ? size : undefined;
}

/** Half the width, rounded up: about the count of CJK characters a text amounts to, as people count length. */
export const asCharacters = (width: number): number => Math.ceil(width / 2);

/** Why the server refuses a message, and how to fix it: written for the agent that sent it. */
export function tldrRefusal(size: MessageSize): string {
  return (
    `This message is long: about ${asCharacters(size.width)} characters (a CJK character counts as one, any other as half) ` +
    `and ${size.lines} lines, and a message with more than ${asCharacters(LONG_MESSAGE_WIDTH)} characters or ` +
    `${LONG_MESSAGE_LINES} lines must start with a TL;DR line. Make its first line "TL;DR: " and one sentence: the conclusion, ` +
    `and what the reader should do, such as "TL;DR: the deploy failed on a missing migration; please approve PR #81". ` +
    `Then send it again; or put the detail in a Doc (pier manual docs) and send only the conclusion.`
  );
}
