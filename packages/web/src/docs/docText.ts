import { decodeString } from "micromark-util-decode-string";

import { rowCells } from "./liveLine.ts";
import type { IndexedDocBlock, MdastNode } from "./toc.ts";

interface Run {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly before: string;
  readonly preformatted: boolean;
}

export interface DocText {
  /** The Markdown boundary of the last non-space character in a rendered block prefix. */
  offset(block: Pick<IndexedDocBlock, "start" | "end">, prefix: string, edge: "start" | "end"): number | undefined;
  /** Show the quoted part of the original tree. Its Markdown can start or end inside a link or emphasis. */
  excerpt(start: number, quote: string): string;
  /** Where one goes on writing in the table cell that begins at `start`: after its words, or between its bars when it has none. */
  cellEnd(start: number): number;
}

// Each run is either one-to-one with the source or a single decoded escape or character reference.
// The parser already knows which characters are text, including literal punctuation inside code.
function leafRuns(node: MdastNode, content: string, add: (start: number, end: number, text: string) => void): void {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  const value = node.value;
  if (start === undefined || end === undefined || !value) return;
  const source = content.slice(start, end);
  if (source === value) {
    add(start, end, value);
    return;
  }

  // Skip the opening delimiter before looking for code. Its language can occur in the code too.
  let cursor = 0;
  if (node.type === "inlineCode") cursor = /^`+/.exec(source)?.[0].length ?? 0;
  if (node.type === "code" && /^(?:`{3,}|~{3,})/.test(source)) cursor = source.indexOf("\n") + 1;
  const direct = source.indexOf(value, cursor);
  if (direct !== -1 && node.type !== "text") {
    add(start + direct, start + direct + value.length, value);
    return;
  }

  // Text nodes can straddle continuation prefixes (e.g. "> " in a quote) and contain decoded entities.
  let from = 0;
  let pos = 0;
  const flush = () => {
    if (pos > from) add(start + cursor - (pos - from), start + cursor, value.slice(from, pos));
    from = pos;
  };
  const escape = /\\[!-~]|&(?:#\d{1,7}|#x[\da-f]{1,6}|[\da-z]{1,31});/iy;
  while (pos < value.length && cursor < source.length) {
    if (node.type === "text" || node.type === "inlineCode") {
      escape.lastIndex = cursor;
      const token = escape.exec(source)?.[0];
      if (token && (node.type === "text" || token === "\\|")) {
        const decoded = decodeString(token);
        if (decoded !== token && value.startsWith(decoded, pos)) {
          flush();
          add(start + cursor, start + cursor + token.length, decoded);
          cursor += token.length;
          pos += decoded.length;
          from = pos;
          continue;
        }
      }
    }
    if (source[cursor] === value[pos]) pos++;
    else flush();
    cursor++;
  }
  flush();
}

/** Index the same Markdown tree as the outline once per version, independent of badges and syntax colouring. */
export function indexDocText(content: string, root: MdastNode): DocText {
  const runs: Run[] = [];
  let before = "";
  const visit = (node: MdastNode) => {
    switch (node.type) {
      case "heading":
      case "paragraph":
      case "code":
      case "tableRow":
      case "break":
        before = "\n";
        break;
      case "tableCell":
        if (!before) before = "\t";
        break;
    }
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code" || node.type === "html") {
      leafRuns(node, content, (start, end, text) => {
        runs.push({ start, end, text, before, preformatted: node.type === "code" });
        before = "";
      });
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);

  function* overlapping(start: number, end: number) {
    let lo = 0;
    let hi = runs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (runs[mid]!.end <= start) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < runs.length && runs[i]!.start < end; i++) yield runs[i]!;
  }

  return {
    offset(block, prefix, edge) {
      // Ignore layout whitespace, including the extra space before a task list and line breaks around <br>.
      const needle = prefix.replace(/\s/g, "");
      let matched = 0;
      for (const run of overlapping(block.start, block.end)) {
        for (let i = 0; i < run.text.length; i++) {
          const char = run.text[i]!;
          if (/\s/.test(char)) continue;
          if (needle[matched++] !== char) return undefined;
          if (matched === needle.length) {
            if (run.end - run.start !== run.text.length) return edge === "start" ? run.start : run.end;
            return run.start + i + (edge === "end" ? 1 : 0);
          }
        }
      }
      return undefined;
    },
    excerpt(start, quote) {
      const end = start + quote.length;
      if (content.slice(start, end) !== quote) return quote;
      let text = "";
      for (const run of overlapping(start, end)) {
        if (text) text += run.before;
        const selected = run.text.length === run.end - run.start
          ? run.text.slice(Math.max(0, start - run.start), end - run.start)
          : run.text;
        text += run.preformatted ? selected : selected.replace(/[ \t\r\n]+/g, " ");
      }
      return text || quote;
    },
    cellEnd(start) {
      const from = content.lastIndexOf("\n", start - 1) + 1;
      const end = content.indexOf("\n", from);
      const line = content.slice(from, end === -1 ? content.length : end);
      // A cell begins with the bar before it, where the words of the one before may end.
      const cell = rowCells(line).find((each) => from + each.to > start);
      if (cell === undefined) return start;
      return from + (line.slice(cell.from, cell.to).trim() === "" ? cell.from : cell.to);
    },
  };
}
