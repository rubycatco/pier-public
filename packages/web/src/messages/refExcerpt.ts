/**
 * How a References row shows its excerpt (T-575): the line that refers, as a reader sees it in the message or Doc,
 * not as its Markdown source. Block marks at its start, emphasis marks and link targets go; code spans stay code;
 * the reference asked about is marked outside code. The excerpt is one line cut to a length by the server, so a
 * mark it cut in half (a lone backtick) is dropped rather than shown.
 */

export interface ExcerptPiece {
  readonly text: string;
  /** A code span. */
  readonly code?: true;
  /** The reference the list is about. */
  readonly hit?: true;
}

const BLOCK_MARKS = /^(?:\s*(?:>\s?|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+))+/;

/** What stands for a picture or a link: its label as written, given with where it points. */
export type LinkText = (label: string, target: string, image: boolean) => string;

const labelOnly: LinkText = (label, _target, image) => (image && label.trim() === "" ? "image" : label);

/** `text` without its inline Markdown marks: links become their text, emphasis its words. */
function plainInline(text: string, linkText: LinkText): string {
  return text
    .replace(/!\[((?:\\.|[^\]\\])*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/g, (_, alt: string, target: string) => linkText(alt, target, true))
    .replace(/\[((?:\\.|[^\]\\])*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/g, (_, label: string, target: string) => linkText(label, target, false))
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
    .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1");
}

/** Splits `text` into code spans and the text between them; a backtick run nothing closes is dropped. */
function codeSpans(text: string, linkText: LinkText = labelOnly): ExcerptPiece[] {
  const pieces: ExcerptPiece[] = [];
  let rest = text;
  let plain = "";
  while (rest !== "") {
    const open = /`+/.exec(rest);
    if (open === null) {
      plain += rest;
      break;
    }
    plain += rest.slice(0, open.index);
    const after = rest.slice(open.index + open[0].length);
    const close = new RegExp(`(?<!\`)${open[0]}(?!\`)`).exec(after);
    if (close === null) {
      rest = after;
      continue;
    }
    if (plain !== "") pieces.push({ text: plainInline(plain, linkText) });
    plain = "";
    let code = after.slice(0, close.index);
    if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
    if (code !== "") pieces.push({ text: code, code: true });
    rest = after.slice(close.index + open[0].length);
  }
  if (plain !== "") pieces.push({ text: plainInline(plain, linkText) });
  return pieces;
}

/** `line` without the marks at its start: a quote's, a heading's, a list item's. */
export const withoutBlockMarks = (line: string): string => line.trim().replace(BLOCK_MARKS, "");

/** `text`, part of one line, as a reader sees it: code as written, the rest without its inline marks. */
export const plainText = (text: string, linkText: LinkText): string =>
  codeSpans(text, linkText)
    .map((piece) => piece.text)
    .join("");

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `piece` split where `ref` is written, not as part of a longer reference (`T-5` in `T-50` or `T-5:3`). A code span
 * stays whole: it reads as code with the reference in it.
 */
function markHits(piece: ExcerptPiece, ref: RegExp | undefined): ExcerptPiece[] {
  if (ref === undefined || piece.code === true) return [piece];
  const pieces: ExcerptPiece[] = [];
  let last = 0;
  for (const match of piece.text.matchAll(ref)) {
    if (match.index > last) pieces.push({ ...piece, text: piece.text.slice(last, match.index) });
    pieces.push({ ...piece, text: match[0], hit: true });
    last = match.index + match[0].length;
  }
  if (last < piece.text.length) pieces.push({ ...piece, text: piece.text.slice(last) });
  return pieces;
}

/** The excerpt of a References row as pieces to draw, with `refText` marked where it is written. */
export function excerptPieces(excerpt: string, refText?: string): ExcerptPiece[] {
  const line = withoutBlockMarks(excerpt.replace(/\s+/g, " "));
  const ref = refText === undefined || refText.trim() === "" ? undefined : new RegExp(`(?<![\\w-])${escapeRegExp(refText.trim())}(?![0-9]|:[0-9])`, "gi");
  return codeSpans(line)
    .filter((piece) => piece.text !== "")
    .flatMap((piece) => markHits(piece, ref));
}
