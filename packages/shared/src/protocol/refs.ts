/**
 * How a text names a Task, a Doc or one message (T-212): the one grammar the page links, the server finds
 * back-references by, and `pier read` takes.
 *
 * One rule: `<conversation>:<n>` is message `n` of that conversation, the `[n]` that `pier read` prints.
 *
 * - `T-42`, `D-12`: a Task, a Doc.
 * - `T-42:5`, `D-12:5`: message 5 of the Task's workroom, of the Doc's conversation.
 * - `#general:12`: message 12 of a channel (and the thread under it, which is named the same).
 * - `#general:12:3`: reply 3 of that thread.
 * - `dm:alice+bob:7`, `dm:alice+bob:7:2`: message 7 of a direct conversation, reply 2 of the thread under it,
 *   written the same by both of its two (handles in alphabetical order).
 * - `#general` names a channel; it is linked only when the channel is known, and is no back-reference (T-212).
 *
 * `@handle`, `@handle:12`, `@handle:12:3` and conversation ids name the same things relative to whoever writes
 * them: they are targets for `pier`, not references in a text.
 *
 * This file has no dependencies: the CLI imports it on every invocation.
 */

import type { ConversationDto, MessageDto } from "./index.ts";

/** A reference as written in a text. Channel names and handles are lowercase, numbers have no leading zero. */
export type PierRef =
  | { readonly kind: "task" | "doc"; readonly number: number; readonly seq?: number | undefined }
  | { readonly kind: "channel"; readonly name: string; readonly seq?: number | undefined; readonly reply?: number | undefined }
  | { readonly kind: "dm"; readonly first: string; readonly second: string; readonly seq: number; readonly reply?: number | undefined };

/** A reference found in a text: what it names, its text as written, and where it starts in the text matched. */
export interface FoundRef {
  readonly ref: PierRef;
  readonly text: string;
  readonly index: number;
}

const SEQ = "[1-9]\\d{0,14}";
const NAME = "[a-z0-9][a-z0-9_-]{0,31}";

/**
 * The source of the pattern that finds references in prose, for a page that adds alternatives of its own after
 * it (the `@handle` mentions). Its capture groups, `REF_PATTERN_GROUPS` of them, are in this order:
 *
 * 1. `T-n` or `D-n`, 2. its message number;
 * 3. a channel's name, 4. its message number, 5. the reply's number;
 * 6. and 7. a direct conversation's two handles, 8. its message number, 9. the reply's number.
 *
 * Boundaries:
 * - `T-n`/`D-n` (uppercase) is not preceded by an ASCII word character, `-`, `/`, `@` or `#` (rejects `GPT-4`,
 *   `pier/T-40`, `#T-9`), and not followed by an ASCII word character, `-`, `/`, `:` and a digit, or `.` and an
 *   ASCII alphanumeric (rejects `T-12a`, `T-12-fix`, `T-12.md`, `T-12:05`; allows `See T-12.` and `T-12: done`).
 *   With `:k` it names message k.
 * - `#name[:n[:k]]` is not preceded by an ASCII word character or `_/@#.:?&=-` (rejects URL fragments such as
 *   `https://example.com/page#dev`), and not followed by an ASCII word character, `/`, `-`, `:` and one of those,
 *   or `.` and an ASCII alphanumeric (rejects `#dev:0`, `#dev:01`, `#dev:12:3:4`, `#Dev`; allows `In #dev:12: we`).
 * - `dm:a+b:n[:k]` likewise, `+` added to both sides.
 *
 * Every number is 1 to 15 digits; a longer one is not a reference at all, not a shorter one followed by digits.
 */
export const REF_PATTERN_SOURCE =
  `(?<![A-Za-z0-9_/@#-])([TD]-${SEQ})(?::(${SEQ}))?(?![A-Za-z0-9_/-]|:\\d|\\.[A-Za-z0-9])` +
  `|(?<![A-Za-z0-9_/@#.:?&=-])#(${NAME})(?::(${SEQ})(?::(${SEQ}))?)?(?![A-Za-z0-9_/-]|:[A-Za-z0-9_/-]|\\.[A-Za-z0-9])` +
  `|(?<![A-Za-z0-9_/@#.:?&+=-])dm:(${NAME})\\+(${NAME}):(${SEQ})(?::(${SEQ}))?(?![A-Za-z0-9_/+-]|:[A-Za-z0-9_/-]|\\.[A-Za-z0-9])`;

export const REF_PATTERN_GROUPS = 9;

const HAS_ASCII_LOWER = /[a-z]/;

/**
 * What a match of `REF_PATTERN_SOURCE` names, its groups numbered past `offset` (0 when the pattern is used
 * alone). Undefined when the match names nothing: a "channel" with no lowercase letter (`#123`), or a direct
 * conversation whose handles are not in alphabetical order.
 */
export function refOfMatch(match: RegExpExecArray | RegExpMatchArray, offset = 0): PierRef | undefined {
  const group = (n: number): string | undefined => match[offset + n];
  const numbered = group(1);
  if (numbered !== undefined) {
    const seq = group(2);
    return {
      kind: numbered.startsWith("T") ? "task" : "doc",
      number: Number(numbered.slice(2)),
      ...(seq === undefined ? {} : { seq: Number(seq) }),
    };
  }
  const channel = group(3);
  if (channel !== undefined) {
    if (!HAS_ASCII_LOWER.test(channel)) return undefined;
    const seq = group(4);
    const reply = group(5);
    return {
      kind: "channel",
      name: channel,
      ...(seq === undefined ? {} : { seq: Number(seq) }),
      ...(reply === undefined ? {} : { reply: Number(reply) }),
    };
  }
  const first = group(6);
  const second = group(7);
  const seq = group(8);
  if (first === undefined || second === undefined || seq === undefined || !(first < second)) return undefined;
  const reply = group(9);
  return { kind: "dm", first, second, seq: Number(seq), ...(reply === undefined ? {} : { reply: Number(reply) }) };
}

const REF_IN_TEXT = new RegExp(REF_PATTERN_SOURCE, "g");

/**
 * The references in one run of prose text, in order. In a `>` quote (`inQuote`) a `dm:` reference is left as
 * text, as the page leaves it, since a quote repeats what someone else wrote.
 */
export function refsInText(text: string, options?: { readonly inQuote?: boolean }): FoundRef[] {
  const found: FoundRef[] = [];
  for (const match of text.matchAll(REF_IN_TEXT)) {
    const ref = refOfMatch(match);
    if (ref === undefined || (ref.kind === "dm" && options?.inQuote === true)) continue;
    found.push({ ref, text: match[0], index: match.index });
  }
  return found;
}

/** A Markdown syntax tree node, as remark parses one; only what the walk below reads. */
export interface RefMdastNode {
  readonly type: string;
  readonly value?: string;
  /** The name of a `[text][name]` or a `[name]: https://…`. */
  readonly identifier?: string;
  readonly children?: readonly RefMdastNode[];
  readonly position?: {
    readonly start: { readonly line: number; readonly offset?: number };
    readonly end?: { readonly offset?: number };
  };
}

/** Markdown whose text is never a reference: code, links and what stands for them, images, raw HTML. */
export const REF_SKIP_NODE_TYPES: ReadonlySet<string> = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "definition",
  "image",
  "imageReference",
  "html",
]);

/** A reference in a Markdown text: as `FoundRef`, with the line (1-based) of the text it is in. */
export interface FoundMarkdownRef {
  readonly ref: PierRef;
  readonly text: string;
  readonly line: number;
  /** Where it is in the Markdown, or undefined when that is not certain, such as for one written with an escape. */
  readonly offset?: number | undefined;
  /** The paragraph, heading or table row it is in, and that row's table. */
  readonly block?: RefMdastNode | undefined;
  readonly table?: RefMdastNode | undefined;
}

const REF_BLOCK_TYPES: ReadonlySet<string> = new Set(["paragraph", "heading", "tableRow"]);

/**
 * Where each of `refs`, found in a text node's value, is in `content`. Escapes, entities and the marks of a quote's
 * lines make the source longer than the value. Then they are found again in the source, which has to give the same
 * ones, each no further along than the extra characters allow.
 */
function placesInSource(node: RefMdastNode, refs: readonly FoundRef[], content: string, inQuote: boolean): (number | undefined)[] {
  const start = node.position?.start.offset;
  const end = node.position?.end?.offset;
  const value = node.value ?? "";
  if (refs.length === 0 || start === undefined || end === undefined) return [];
  const source = content.slice(start, end);
  if (source === value) return refs.map((each) => start + each.index);
  const again = refsInText(source, { inQuote });
  const extra = source.length - value.length;
  const same = again.length === refs.length &&
    again.every((each, at) => each.text === refs[at]!.text && each.index >= refs[at]!.index && each.index <= refs[at]!.index + extra);
  return same ? again.map((each) => start + each.index) : [];
}

/** The references in the prose of `tree`, the Markdown syntax tree of `content`, as the page links them. */
export function refsInMarkdown(tree: RefMdastNode, content: string): FoundMarkdownRef[] {
  const found: FoundMarkdownRef[] = [];
  const visit = (node: RefMdastNode, inQuote: boolean, block?: RefMdastNode, table?: RefMdastNode): void => {
    if (REF_SKIP_NODE_TYPES.has(node.type)) return;
    if (node.type === "text" && typeof node.value === "string") {
      const line = node.position?.start.line ?? 1;
      const refs = refsInText(node.value, { inQuote });
      const places = placesInSource(node, refs, content, inQuote);
      for (const [at, each] of refs.entries()) {
        // A text node that spans lines starts on its first; count the line breaks before the reference.
        const before = node.value.slice(0, each.index);
        found.push({
          ref: each.ref,
          text: each.text,
          line: line + (before.match(/\n/g)?.length ?? 0),
          offset: places[at],
          block,
          table,
        });
      }
      return;
    }
    const quoted = inQuote || node.type === "blockquote";
    const inBlock = REF_BLOCK_TYPES.has(node.type) ? node : block;
    const inTable = node.type === "table" ? node : table;
    for (const child of node.children ?? []) visit(child, quoted, inBlock, inTable);
  };
  visit(tree, false);
  return found;
}

/** The reference as written: `T-42`, `D-12:5`, `#general:12:3`, `dm:alice+bob:7`. */
export function formatRef(ref: PierRef): string {
  switch (ref.kind) {
    case "task":
    case "doc":
      return `${ref.kind === "task" ? "T" : "D"}-${ref.number}${ref.seq === undefined ? "" : `:${ref.seq}`}`;
    case "channel":
      return `#${ref.name}${ref.seq === undefined ? "" : `:${ref.seq}${ref.reply === undefined ? "" : `:${ref.reply}`}`}`;
    case "dm":
      return `dm:${ref.first}+${ref.second}:${ref.seq}${ref.reply === undefined ? "" : `:${ref.reply}`}`;
  }
}

const WHOLE_REF = new RegExp(`^(?:${REF_PATTERN_SOURCE})$`);

/**
 * The reference a whole text is, such as a `pier read` argument: `T-n` and `D-n` in either case, channel names
 * and handles lower-cased. Undefined when it is not one.
 */
export function parseRef(text: string): PierRef | undefined {
  const trimmed = text.trim();
  const normalized = /^[td]-/i.test(trimmed) ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed.toLowerCase();
  const match = WHOLE_REF.exec(normalized);
  return match === null ? undefined : refOfMatch(match);
}

/** True when `text` ends with `:<n>`: it names a message rather than a conversation (`T-42:5`, `#general:12`, `@bob:7:2`). */
export const namesMessage = (text: string): boolean => /:[1-9]\d{0,14}$/.test(text.trim());

/**
 * `GET /api/refs?ref=<reference>[&group=place][&place=<conversation>][&offset=<n>][&limit=<n>]`: what refers to a
 * Task, a Doc or a message, each reference a row; `group=place` makes it one row per place (T-219).
 */
export const REFS_PATH = "/api/refs";
/** How many rows one page of `GET /api/refs` lists at most, and by default. */
export const MAX_REFS_PAGE = 100;
export const DEFAULT_REFS_PAGE = 10;
/** How long a source's excerpt is at most, in characters. */
export const MAX_REF_EXCERPT_LENGTH = 200;
/** How much of its paragraph, list item or table row a Doc's row shows at most, in characters (T-1724). */
export const MAX_REF_PASSAGE_LENGTH = 800;
/** `GET /api/refs?group=place`: one row per place that refers to it, the newest reference there with their count. */
export const REFS_GROUP_PLACE = "place";

/**
 * One reference to a Task, a Doc or a message (`GET /api/refs`, T-212): a message, a line of a Doc's text, or a
 * Task made from the message asked about. With `group=place`, the newest one of a place, with `count`.
 */
export interface RefSourceDto {
  /**
   * How the reader names it, which `pier read` takes: `T-50:4`, `#general:12:3`, `dm:alice+bob:7`, `D-12` for a
   * Doc's text, `T-60` for a Task made from the message; `<conversation id>:<n>` for a message of an archived
   * channel, whose name may be another's now.
   */
  readonly ref: string;
  /** `task`: a Task made from the message asked about (its `origin_message_id`), not a text that names it. */
  readonly kind: "message" | "doc" | "task";
  /**
   * The place: the conversation the message is in, the Doc's own, or the Task's workroom, as the reader addresses
   * it. A Doc's text and its conversation are one place, and so are a Task made from the message and its workroom.
   */
  readonly conversation_target: string;
  /** The message's number in that conversation. */
  readonly seq?: number | undefined;
  /** Who wrote the message. */
  readonly sender_handle?: string | undefined;
  /** The Doc's or the Task's title. */
  readonly title?: string | undefined;
  /** The number of the Doc's line, in its text now. */
  readonly line?: number | undefined;
  /** The line the reference is on, shortened around it; a Task's title for a Task made from the message. */
  readonly excerpt: string;
  /**
   * For a Doc's line, the paragraph, list item or heading it is in, or its table row under the table's header, as
   * Markdown and cut around the reference when long (T-1724). Absent where it could not be cut to a readable length.
   */
  readonly passage?: string | undefined;
  /** When the message was sent, the Doc last changed, or the Task was made. */
  readonly at: string;
  /** With `group=place`: how many references the place holds (messages, lines of the Doc, a Task made from it). */
  readonly count?: number | undefined;
  /** With `group=place`: the place is a Task made from the message asked about, even when its row is a later message. */
  readonly made_from?: boolean | undefined;
}

/** `GET /api/refs`: what refers to it, newest first. Reads nothing as read. */
export interface RefsResponse {
  /** The reference asked about, as the reader writes it in a text where one exists (`T-42`, `#general:12:3`), else as asked. */
  readonly ref: string;
  /** The Task's workroom, the Doc's conversation, or the conversation the message is in. */
  readonly conversation: ConversationDto;
  /** The message, when the reference names one. */
  readonly message?: MessageDto | undefined;
  /**
   * Newest first, starting at `offset`; only what the reader may see. Each reference a row, a Doc's lines in the
   * order of its text; with `group=place`, each place a row, the place with the newest reference first.
   */
  readonly sources: readonly RefSourceDto[];
  /** How many rows there are in all, as asked (references, or places with `group=place`), of those the reader may see. */
  readonly total: number;
  readonly offset: number;
}
