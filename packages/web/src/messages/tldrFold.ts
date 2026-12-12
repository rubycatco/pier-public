import { isLongMessage, messageSize, tldrLine } from "@pier/shared/protocol";

import { parseMarkdown } from "./mention.ts";

interface Node {
  readonly type: string;
  readonly children?: readonly Node[];
  readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } };
}

/**
 * The message's link reference definitions (`[pr]: https://…`) as written, in order: what makes `[text][pr]` a link.
 * Taken from the parsed Markdown, so that a definition shown inside a code block is not one.
 */
function linkDefinitions(text: string): string[] {
  const found: string[] = [];
  const visit = (node: Node): void => {
    const { start, end } = node.position ?? { start: {}, end: {} };
    if (node.type === "definition" && start.offset !== undefined && end.offset !== undefined) {
      found.push(text.slice(start.offset, end.offset));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(parseMarkdown(text));
  return found;
}

/**
 * What a long message is folded to (T-241): its TL;DR line, by the same rule by which the server asks agents for one,
 * with the message's link definitions so that a reference link in that line still works. Undefined for a short
 * message, or one that does not start with a TL;DR line.
 */
export function foldedTldr(text: string): string | undefined {
  const tldr = isLongMessage(messageSize(text)) ? tldrLine(text) : undefined;
  if (tldr === undefined) return undefined;
  const definitions = linkDefinitions(text);
  return definitions.length === 0 ? tldr : `${tldr}\n\n${definitions.join("\n")}`;
}
