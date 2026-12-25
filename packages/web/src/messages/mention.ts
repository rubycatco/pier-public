/**
 * Completing `@handle` and `#channel` while writing: where a token is being typed,
 * who or which channel it could be, and the text once one is picked. `@` boundaries
 * match the server's MENTION pattern (packages/server/src/messages/mentions.ts), so
 * `请@ti` and `(@ti` count while `a@b.com` does not. `#` opens only at line start,
 * after whitespace, or after prose punctuation (so `# Title`, `##`, URLs, `T-12#`,
 * and `见#dev` do not pop up).
 *
 * The composer's hints keep a copy of the server's rule that only an `@` in the body text counts: not one in inline
 * code, a code block or a `>` quote, parsed with the same remark-parse + remark-gfm the page renders with.
 * tests/mentions.test.ts holds this copy and the server's to the same case table.
 */

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { MENTION_ALL, type ActorDto, type ChannelsResponse, type MentionableActorDto, type RunnerDto } from "@pier/shared/protocol";

import { endBareAddresses } from "./autolinkEnd.ts";

/** Characters that continue a word, an address or a handle: none may stand right before the `@`. */
const BEFORE_AT = /[A-Za-z0-9_.@-]/;
/** `#` triggers channel completion only at line start, after whitespace, or after prose punctuation. */
const BEFORE_HASH_ALLOWED = /[\s\p{P}]/u;
/** ASCII punctuation that introduces URLs, paths, escapes, headings or sigils rather than prose before `#`. */
const BEFORE_HASH_BLOCKED = /[_/@#.:?&%\\-]/;
const HANDLE_CHAR = /[A-Za-z0-9_-]/;
const MAX_HANDLE_LENGTH = 32;

/** Source of the server's `MENTION` boundary pattern (`packages/server/src/messages/mentions.ts`). */
export const MENTION_PATTERN_SOURCE =
  "(?<![A-Za-z0-9_.@-])@([A-Za-z0-9][A-Za-z0-9_-]{0,31})(?![A-Za-z0-9_-])";

/** Matches the server's `MENTION` boundary pattern (`packages/server/src/messages/mentions.ts`). */
const MENTION = new RegExp(MENTION_PATTERN_SOURCE, "g");

export type CompletionKind = "mention" | "channel";

/** A `@handle` or `#channel` being typed: the sigil at `start`, and what follows it up to the caret. */
export interface CompletionQuery {
  readonly kind: CompletionKind;
  readonly start: number;
  readonly query: string;
}

/**
 * Whether `offset` sits inside a Markdown fenced code block (``` or ~~~,
 * closed or still being typed) or an inline code span (backtick run, closed or
 * unclosed within the current paragraph).
 */
function isInsideMarkdownCode(text: string, offset: number): boolean {
  let fenceChar: "`" | "~" | undefined;
  let fenceLength = 0;
  let inlineTicks = 0;
  let index = 0;

  while (index < offset) {
    const lineEnd = text.indexOf("\n", index);
    const segmentEnd = lineEnd === -1 ? offset : Math.min(lineEnd, offset);
    const line = text.slice(index, segmentEnd);

    if (fenceChar !== undefined) {
      // A closing fence only ends the block once its full line finishes before `offset`.
      if (lineEnd !== -1 && lineEnd < offset) {
        const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
        if (closeMatch?.[1]?.[0] === fenceChar && closeMatch[1].length >= fenceLength) {
          fenceChar = undefined;
          fenceLength = 0;
        }
      }
    } else if (lineEnd !== -1 && lineEnd < offset && /^[ \t]*\r?$/.test(line)) {
      // Blank lines end any unclosed inline code span (CommonMark spans cannot cross paragraphs).
      inlineTicks = 0;
    } else {
      const openMatch =
        inlineTicks === 0 && lineEnd !== -1 && lineEnd < offset
          ? /^[ ]{0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(line)
          : null;
      const marker = openMatch?.[1];
      const info = openMatch?.[2] ?? "";
      if (marker !== undefined && (marker[0] === "~" || !info.includes("`"))) {
        fenceChar = marker[0] === "~" ? "~" : "`";
        fenceLength = marker.length;
      } else {
        let cursor = 0;
        while (cursor < line.length) {
          if (inlineTicks === 0 && line[cursor] === "\\" && cursor + 1 < line.length) {
            cursor += 2;
            continue;
          }
          if (line[cursor] !== "`") {
            cursor += 1;
            continue;
          }
          let runEnd = cursor + 1;
          while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
          const runLength = runEnd - cursor;
          if (inlineTicks === 0) {
            inlineTicks = runLength;
          } else if (inlineTicks === runLength) {
            inlineTicks = 0;
          }
          cursor = runEnd;
        }
      }
    }

    if (lineEnd === -1 || lineEnd >= offset) break;
    index = lineEnd + 1;
  }

  return fenceChar !== undefined || inlineTicks > 0;
}

/** The `@` mention or `#` channel the caret is in, if any; nothing when a range is selected. */
export function completionAt(text: string, caret: number, selectionEnd = caret): CompletionQuery | undefined {
  if (selectionEnd !== caret) return undefined;
  let at = caret;
  while (at > 0 && HANDLE_CHAR.test(text.charAt(at - 1))) at -= 1;
  const sigil = text.charAt(at - 1);
  if (sigil !== "@" && sigil !== "#") return undefined;
  const start = at - 1;
  const query = text.slice(at, caret);
  if (query.length > MAX_HANDLE_LENGTH || /^[_-]/.test(query)) return undefined;

  if (sigil === "@") {
    if (start > 0 && BEFORE_AT.test(text.charAt(start - 1))) return undefined;
    return { kind: "mention", start, query };
  }

  if (start > 0) {
    const prev = text.charAt(start - 1);
    if (!BEFORE_HASH_ALLOWED.test(prev) || BEFORE_HASH_BLOCKED.test(prev)) return undefined;
  }
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const onlyIndentBeforeHash = start === 0 || /^[ \t]*$/.test(text.slice(lineStart, start));
  if (onlyIndentBeforeHash && query === "" && /[ \t]/.test(text.charAt(caret))) return undefined;
  if (isInsideMarkdownCode(text, start)) return undefined;
  return { kind: "channel", start, query };
}

type Candidate = Pick<MentionableActorDto, "handle" | "display_name" | "in_channel">;

/**
 * Who the query could mean: when `in_channel` is known, joined members come
 * ahead of outsiders (`in_channel === false`); within each group, handles that
 * start with the query come first, then display names with a word that does,
 * each alphabetical by handle. Case does not matter. All matches are returned
 * by default so the scrollable popup never hides outsiders behind a member cap.
 */
export function matchActors<T extends Candidate>(actors: readonly T[], query: string, limit?: number): T[] {
  const wanted = query.toLowerCase();
  const joinedByHandle: T[] = [];
  const joinedByName: T[] = [];
  const outsideByHandle: T[] = [];
  const outsideByName: T[] = [];
  for (const actor of actors) {
    const outside = actor.in_channel === false;
    if (actor.handle.toLowerCase().startsWith(wanted)) {
      (outside ? outsideByHandle : joinedByHandle).push(actor);
    } else if (
      wanted !== "" &&
      actor.display_name
        .toLowerCase()
        .split(/\s+/)
        .some((word) => word.startsWith(wanted))
    ) {
      (outside ? outsideByName : joinedByName).push(actor);
    }
  }
  const alphabetical = (a: T, b: T): number => a.handle.localeCompare(b.handle);
  const ordered = [
    ...joinedByHandle.toSorted(alphabetical),
    ...joinedByName.toSorted(alphabetical),
    ...outsideByHandle.toSorted(alphabetical),
    ...outsideByName.toSorted(alphabetical),
  ];
  return limit === undefined ? ordered : ordered.slice(0, limit);
}

/** The `@all` row of `@` completion (T-402): how many it reaches, and whether it goes above those the query names. */
export interface EveryoneOption {
  readonly count: number;
  readonly first: boolean;
}

/**
 * Whether `@` completion offers `@all`, which mentions everyone in the channel: to a person writing in a channel or a
 * thread under one, whose candidates (`others`, the writer left out) say who is in it, while the query could still be
 * `all`. It reaches those in the channel, as the server counts them (messages/mentionAll.ts). It comes last, so that
 * `@` or `@a` and Enter still pick a person, until the query is `all` itself.
 */
export function everyoneOption(
  query: string,
  others: readonly Pick<MentionableActorDto, "in_channel">[],
  writer: Pick<ActorDto, "kind">,
): EveryoneOption | undefined {
  const wanted = query.toLowerCase();
  if (writer.kind !== "human" || !MENTION_ALL.startsWith(wanted)) return undefined;
  const count = others.filter((actor) => actor.in_channel === true).length;
  return count === 0 ? undefined : { count, first: wanted === MENTION_ALL };
}

export interface MentionChannelInfo {
  /** Channel target with `#`, such as `#dev`. */
  readonly target: string;
  readonly kind: "channel" | "private";
}

/** Only a disconnected computer says an agent is offline. An idle agent or a computer refusing work may be online. */
export function offlineAgents(runners: readonly Pick<RunnerDto, "agents" | "online">[] | undefined): ReadonlySet<string> {
  return new Set(runners?.flatMap((runner) => runner.online === false ? runner.agents : []));
}

export interface MentionRowBadge {
  readonly tone: "amber" | "neutral";
  readonly text: string;
}

export interface MentionOptionItem<T> {
  readonly actor: T;
  /** Position in the flat `matches` array for `aria-activedescendant` and keyboard navigation. */
  readonly index: number;
  readonly outside: boolean;
  readonly badge: MentionRowBadge | undefined;
}

export interface MentionSection<T> {
  readonly key: "joined" | "outside";
  readonly heading: string | undefined;
  readonly divided: boolean;
  readonly options: readonly MentionOptionItem<T>[];
}

type SectionCandidate = Pick<MentionableActorDto, "in_channel" | "joins_on_mention">;

/**
 * Per-candidate side-effect badge for `@` completion: stated only on rows whose mention
 * actually puts an outsider into the channel (`in_channel === false && joins_on_mention === true`),
 * or a neutral membership note if an outsider will not be added. Nothing for joined members
 * or non-channel / redacted lists (`in_channel === undefined`).
 */
export function mentionRowBadge(
  actor: SectionCandidate,
  channelKind: MentionChannelInfo["kind"] | undefined,
): MentionRowBadge | undefined {
  if (actor.in_channel !== false) return undefined;
  if (actor.joins_on_mention === true) {
    return {
      tone: "amber",
      text: channelKind === "private" ? "+ Adds · full history" : "+ Adds to channel",
    };
  }
  return { tone: "neutral", text: "Not in channel" };
}

/**
 * Splits matched `@` candidates into channel-member and outsider sections when
 * explicit `in_channel === false` candidates are present, keeping flat lists
 * untouched in DMs, Tasks, Docs, redacted public previews, or all-member matches.
 */
export function buildMentionSections<T extends SectionCandidate>(
  matches: readonly T[],
  channel?: MentionChannelInfo | undefined,
  /** Where the first match sits among all options: 1 when an `@all` row comes above it. */
  offset = 0,
): MentionSection<T>[] {
  if (matches.length === 0) return [];
  const joined: MentionOptionItem<T>[] = [];
  const outside: MentionOptionItem<T>[] = [];
  matches.forEach((actor, index) => {
    const isOutside = actor.in_channel === false;
    const item: MentionOptionItem<T> = {
      actor,
      index: index + offset,
      outside: isOutside,
      badge: mentionRowBadge(actor, channel?.kind),
    };
    if (isOutside) outside.push(item);
    else joined.push(item);
  });

  if (outside.length === 0) {
    return [{ key: "joined", heading: undefined, divided: false, options: joined }];
  }
  const channelLabel = channel?.target ?? "this channel";
  if (joined.length === 0) {
    return [{ key: "outside", heading: `Not in ${channelLabel}`, divided: false, options: outside }];
  }
  return [
    { key: "joined", heading: `In ${channelLabel}`, divided: false, options: joined },
    { key: "outside", heading: `Not in ${channelLabel}`, divided: true, options: outside },
  ];
}

type ChannelCandidate = Pick<
  ChannelsResponse["channels"][number],
  "kind" | "name" | "target" | "member" | "archived_at"
>;

/** Bare channel name (without `#`) used for matching and inserting `#name` completions. */
export function channelCompletionName(
  channel: Pick<ChannelsResponse["channels"][number], "name" | "target">,
): string | undefined {
  const raw =
    channel.name !== null && channel.name !== ""
      ? channel.name
      : channel.target.startsWith("#")
        ? channel.target.slice(1)
        : undefined;
  return raw === undefined || raw === "" ? undefined : raw;
}

/**
 * Visible open channels matching the query: joined channels (`member === true`)
 * always come ahead of unjoined ones; within each group, prefix matches precede
 * substring matches, each alphabetical by channel name. Case does not matter.
 */
export function matchChannels<T extends ChannelCandidate>(
  channels: readonly T[],
  query: string,
  limit?: number,
): T[] {
  const wanted = query.toLowerCase();
  const joinedByPrefix: T[] = [];
  const joinedBySubstring: T[] = [];
  const otherByPrefix: T[] = [];
  const otherBySubstring: T[] = [];

  for (const channel of channels) {
    if (channel.archived_at != null) continue;
    if (channel.kind !== "channel" && channel.kind !== "private") continue;
    const name = channelCompletionName(channel);
    if (name === undefined) continue;
    const lower = name.toLowerCase();
    if (lower.startsWith(wanted)) {
      (channel.member ? joinedByPrefix : otherByPrefix).push(channel);
    } else if (wanted !== "" && lower.includes(wanted)) {
      (channel.member ? joinedBySubstring : otherBySubstring).push(channel);
    }
  }

  const alphabetical = (a: T, b: T): number =>
    (channelCompletionName(a) ?? "").localeCompare(channelCompletionName(b) ?? "");
  const ordered = [
    ...joinedByPrefix.toSorted(alphabetical),
    ...joinedBySubstring.toSorted(alphabetical),
    ...otherByPrefix.toSorted(alphabetical),
    ...otherBySubstring.toSorted(alphabetical),
  ];
  return limit === undefined ? ordered : ordered.slice(0, limit);
}

/**
 * The text with the completion at `start` replaced by `@handle` or `#name`, and
 * where the caret goes: right after it and one space. Remaining identifier
 * characters after the caret are replaced too, and an existing inline space is
 * reused rather than doubled.
 */
export function insertCompletion(
  text: string,
  completion: CompletionQuery,
  value: string,
): { text: string; caret: number } {
  let end = completion.start + 1 + completion.query.length;
  while (end < text.length && HANDLE_CHAR.test(text.charAt(end))) end += 1;
  const after = text.slice(end);
  const spaced = /^[ \t]/.test(after) ? after : ` ${after}`;
  const sigil = completion.kind === "channel" ? "#" : "@";
  const before = `${text.slice(0, completion.start)}${sigil}${value}`;
  return { text: before + spaced, caret: before.length + 1 };
}

const parser = unified().use(remarkParse).use(remarkGfm);

/** `content` parsed as the page renders it: remark-parse + remark-gfm, bare addresses ended at Chinese punctuation. */
function parse(content: string): MdastNode {
  const tree = parser.parse(content);
  endBareAddresses(tree);
  return tree as MdastNode;
}

/** Markdown that shows a handle without calling its owner: inline code, a code block, a quote. */
const NOT_PROSE = new Set(["inlineCode", "code", "blockquote"]);

/**
 * A line that opens hundreds of lists or quotes in a row, such as `- - - …`: the parser takes time that grows
 * with the square of the depth, and a few thousand levels overflow its stack. No message nests that deep, so
 * such a text is matched as written, as it was before code and quotes were left out.
 */
const TOO_DEEP = /^[ \t>*+\-0-9.)]{256}/m;

interface MdastNode {
  readonly type: string;
  readonly children?: readonly MdastNode[];
  readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } };
}

/** Parses `content` with the shared `remark-parse` + `remark-gfm` stack, bare addresses ended as the page ends them (`autolinkEnd`). */
export function parseMarkdown(content: string): MdastNode {
  return parse(content);
}

/** The text with everything inside code or a quote replaced by spaces, so that offsets stay where they were. */
function proseOnly(content: string): string {
  if (TOO_DEEP.test(content)) return content;
  const spans: [number, number][] = [];
  const visit = (node: MdastNode): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (NOT_PROSE.has(node.type) && start !== undefined && end !== undefined) {
      spans.push([start, end]);
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  try {
    visit(parse(content));
  } catch {
    // Text the parser cannot take is matched as written: a mention is never lost to it.
    return content;
  }
  if (spans.length === 0) return content;

  let prose = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    prose += content.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  }
  return prose + content.slice(cursor);
}

/**
 * Handles written as `@handle` in the prose of `content`, lower-cased, each once in mention order: one in
 * inline code, a code block or a `>` quote is no mention. The server's copy
 * (packages/server/src/messages/mentions.ts) decides whom a message notifies; tests/mentions.test.ts holds
 * the two to the same cases.
 */
export function mentionedHandles(content: string): string[] {
  if (!content.includes("@")) return [];
  return [...new Set(Array.from(proseOnly(content).matchAll(MENTION), (match) => (match[1] ?? "").toLowerCase()))];
}

/** Formats handles as `@a`, `@a and @b`, or `@a, @b, and @c`. */
export function formatHandleList(handles: readonly string[]): string {
  const tagged = handles.map((handle) => `@${handle}`);
  if (tagged.length <= 1) return tagged[0] ?? "";
  if (tagged.length === 2) return `${tagged[0]} and ${tagged[1]}`;
  return `${tagged.slice(0, -1).join(", ")}, and ${tagged.at(-1)}`;
}

export interface MentionNotice {
  readonly tone: "neutral" | "amber";
  readonly text: string;
}

export interface ChannelMentionContext {
  /** Channel target with `#`, such as `#dev`. */
  readonly channelTarget: string;
  readonly channelKind: "channel" | "private";
  readonly myHandle: string;
  /** `GET /api/actors?target=<channel>` once loaded; `undefined` while loading. */
  readonly channelActors: readonly MentionableActorDto[] | undefined;
  /** `GET /api/actors` (workspace-wide) once loaded; `undefined` while loading. */
  readonly allActors: readonly ActorDto[] | undefined;
}

/**
 * What to tell the writer above a channel's or thread's composer before sending:
 * - who will be added to the channel (with a full-history warning when private);
 * - in a private channel where the writer cannot invite, who is outside it and will not see the message.
 */
/**
 * Before sending: the archived agents the message would call (T-239), a mention or the other side of a direct
 * message (`dmWith`), which nothing wakes. Undefined when there are none.
 */
export function archivedMentionNotice(
  draftHandles: readonly string[],
  allActors: readonly (Named & { readonly kind: string; readonly archived_at?: string | null | undefined })[] | undefined,
  dmWith?: string,
): MentionNotice | undefined {
  if (allActors === undefined) return undefined;
  const wanted = new Set([...draftHandles, ...(dmWith === undefined ? [] : [dmWith])].map((handle) => handle.toLowerCase()));
  const archived = allActors.filter((actor) => actor.kind === "agent" && actor.archived_at != null && namesOf(actor).some((name) => wanted.has(name)));
  if (archived.length === 0) return undefined;
  const who = formatHandleList(archived.map((actor) => actor.handle));
  // Only who is not woken: whoever else the message is for is said on the line under it (sendPreview.ts).
  return { tone: "amber", text: `${who} ${archived.length === 1 ? "is archived: it" : "are archived: they"} will not be woken.` };
}

/** An actor's names: the handle it has, and those a renamed agent had, which still name it (`ActorDto.former_handles`). */
export interface Named {
  readonly handle: string;
  readonly former_handles?: readonly string[] | undefined;
}

const namesOf = (actor: Named): string[] => [actor.handle, ...(actor.former_handles ?? [])].map((name) => name.toLowerCase());

/** Each actor under every name it has or had. */
export const byEveryName = <A extends Named>(actors: readonly A[]): Map<string, A> => new Map(actors.flatMap((actor) => namesOf(actor).map((name) => [name, actor] as const)));

export function channelMentionNotice(draftHandles: readonly string[], context: ChannelMentionContext): MentionNotice | undefined {
  const me = context.myHandle.toLowerCase();
  const handles = draftHandles.filter((handle) => handle !== me);
  if (handles.length === 0 || context.channelActors === undefined) return undefined;

  const byChannelHandle = byEveryName(context.channelActors);
  const hasExplicitMembership = context.channelActors.some(
    (actor) => typeof actor.in_channel === "boolean" && typeof actor.joins_on_mention === "boolean",
  );
  if (!hasExplicitMembership) return undefined;

  // By its handle now, once however many of its names the draft writes.
  const joining = new Set<string>();
  const unreached = new Set<string>();
  const byAllHandle = context.allActors === undefined ? undefined : byEveryName(context.allActors);

  for (const handle of handles) {
    const listed = byChannelHandle.get(handle);
    if (listed !== undefined) {
      if (listed.in_channel === false && listed.joins_on_mention === true) {
        joining.add(listed.handle);
      } else if (context.channelKind === "private" && listed.in_channel === false && listed.joins_on_mention === false) {
        unreached.add(listed.handle);
      }
    } else if (context.channelKind === "private") {
      const known = byAllHandle?.get(handle);
      if (known !== undefined) unreached.add(known.handle);
    }
  }

  if (joining.size > 0) {
    const who = formatHandleList([...joining]);
    return context.channelKind === "private"
      ? { tone: "amber", text: `Sending this adds ${who} to ${context.channelTarget}, where they can read its full history.` }
      : { tone: "amber", text: `Sending this adds ${who} to ${context.channelTarget}.` };
  }
  if (unreached.size > 0) {
    const who = formatHandleList([...unreached]);
    const verb = unreached.size === 1 ? "is" : "are";
    return { tone: "amber", text: `${who} ${verb} not in ${context.channelTarget} and will not see this message.` };
  }
  return undefined;
}
