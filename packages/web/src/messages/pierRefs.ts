/**
 * Turns the references of the shared grammar (`@pier/shared/protocol` refs.ts, T-212) in Markdown prose into
 * internal Pier links: `T-n` and `D-n` (`#/t/T-n`, `#/d/D-n`), `T-n:k` and `D-n:k` (the same with `?m=k`),
 * `#channel:seq` and `#channel:seq:k` (`#/c/name%3Aseq`, with `?m=k`), known `#channel` (`#/c/name`),
 * `dm:<a>+<b>:<seq>[:<k>]` (`#/dm/other%3Aseq`, with `?m=k`), and counted `@handle` mentions (`#/dm/handle`),
 * leaving code spans, code blocks, existing links, URLs, pure numbers, CSS hex colors, and quoted `dm:` or
 * `@handle` references untouched. The server finds back-references with the same grammar and walk
 * (`refsInMarkdown`), so what links here is what counts there.
 */

import {
  formatRef,
  HANDLE_PATTERN,
  parseRef,
  REF_PATTERN_GROUPS,
  REF_PATTERN_SOURCE,
  REF_SKIP_NODE_TYPES,
  refOfMatch,
  type ActorDto,
  type MessageDto,
} from "@pier/shared/protocol";

import { hashForDoc, hashForRef, hashForTarget, splitHashQuery, targetFromHash } from "../routeHash.ts";
import { isAutolinkTail } from "./autolinkEnd.ts";
import { MENTION_PATTERN_SOURCE } from "./mention.ts";

export interface MdastNode {
  readonly type: string;
  readonly value?: string;
  readonly data?: unknown;
  readonly url?: string;
  readonly alt?: string;
  children?: MdastNode[];
}

export interface MentionedActor {
  readonly handle: string;
  readonly display_name: string;
  /** For the small avatar drawn in place of the `@` (T-928); unknown counts as a person. */
  readonly agent?: boolean | undefined;
  readonly avatar_seed?: string | null | undefined;
}

export interface PierRefsOptions {
  /** Lowercase channel names (without `#`) known in the workspace, for standalone `#channel` autolinking. */
  readonly knownChannels?: ReadonlySet<string> | undefined;
  /** Signed-in viewer's handle (case-insensitive), for resolving `dm:<a>+<b>:<seq>` to `#/dm/<other>%3A<seq>`. */
  readonly myHandle?: string | undefined;
  /** Lowercase actor handles that the server counted as mentions for this message. */
  readonly mentionedHandles?: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined;
}

export type PierRefTag =
  | { readonly kind: "task" | "thread" | "channel"; readonly ref: string }
  /** `section` and `heading` for `D-46 §7「4. 提议」`, whose `ref` is `D-46 §7`. */
  | { readonly kind: "doc"; readonly ref: string; readonly section?: string | undefined; readonly heading?: string | undefined }
  | { readonly kind: "mention"; readonly ref: string; readonly handle: string };

const MENTION_REF_LABEL = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/;
/**
 * What may follow `D-n` to name a section (T-556): its outline number, then the heading it is under, in 「」 or “”
 * on the same line. A decimal such as §4.2 is a heading label, not an outline number.
 */
const DOC_SECTION_TAIL = /^[ \t]*(§[1-9]\d{0,5})(?!\w|\.\d)(?:[ \t]*(?:「([^」\n]{1,120})」|“([^”\n]{1,120})”))?/;
/** A tag's label for a section of a Doc: `D-46 §7`, `D-46 §7「4. 提议」`. */
const DOC_SECTION_LABEL = /^(D-[1-9]\d{0,14})[ \t]*(§[1-9]\d{0,5})(?:[ \t]*(?:「([^」\n]{1,120})」|“([^”\n]{1,120})”))?$/;
const HAS_ASCII_LOWER = /[a-z]/;

/**
 * The shared reference grammar (`REF_PATTERN_SOURCE`, whose boundaries it documents), then `@handle` mentions
 * with the exact boundary pattern of `packages/server/src/messages/mentions.ts`, active only in prose outside
 * code, links, and `>` blockquotes, and only when the lowercase handle is in `mentionedHandles`.
 */
const PIER_REF_IN_TEXT = new RegExp(`${REF_PATTERN_SOURCE}|${MENTION_PATTERN_SOURCE}`, "g");
const MENTION_GROUP = REF_PATTERN_GROUPS + 1;

/**
 * Maps `message.mentions` actor IDs to lowercase-handle metadata for decorating valid message mentions: under the
 * handle each has now and under the handles a renamed agent had, which the text may have been written with.
 */
export function mentionedActorsForMessage(
  mentionIds: readonly string[],
  actors: ReadonlyMap<string, Pick<ActorDto, "handle" | "display_name" | "former_handles"> & Partial<Pick<ActorDto, "kind" | "avatar_seed">>>,
  fallbackMe?: Pick<ActorDto, "id" | "handle"> & { readonly display_name?: string | undefined },
): ReadonlyMap<string, MentionedActor> | undefined {
  if (mentionIds.length === 0) return undefined;
  const byHandle = new Map<string, MentionedActor>();
  for (const id of mentionIds) {
    const actor = actors.get(id) ?? (fallbackMe !== undefined && fallbackMe.id === id ? fallbackMe : undefined);
    if (actor === undefined) continue;
    const mentioned: MentionedActor = {
      handle: actor.handle,
      display_name: actor.display_name ?? actor.handle,
      agent: "kind" in actor ? actor.kind === "agent" : undefined,
      avatar_seed: "avatar_seed" in actor ? actor.avatar_seed : undefined,
    };
    for (const name of [...("former_handles" in actor ? (actor.former_handles ?? []) : []), actor.handle]) byHandle.set(name.toLowerCase(), mentioned);
  }
  return byHandle.size > 0 ? byHandle : undefined;
}

/** A person's `@all` in a message (T-402): how many it reached, and whether the reader is among them. */
export interface EveryoneMention {
  readonly count: number;
  readonly me: boolean;
}

/** The message's `@all`, when the server worked one out for it; older messages and anyone else's `@all` have none. */
export function everyoneMentionOf(message: Pick<MessageDto, "mentions" | "mentions_all">, myId: string): EveryoneMention | undefined {
  return message.mentions_all === undefined ? undefined : { count: message.mentions_all, me: message.mentions.includes(myId) };
}

/** Hover text of an `@all` that reached `count`. */
export function everyoneMentionTitle(count: number): string {
  return `Everyone in this channel: ${count} ${count === 1 ? "member" : "members"}`;
}

/** Accessible hover text for a clickable `@handle` mention link to another actor's direct conversation. */
export function mentionLinkTitle(actor: MentionedActor): string {
  const name = actor.display_name.trim();
  if (name !== "" && name.toLowerCase() !== actor.handle.toLowerCase()) {
    return `Direct message ${name} (@${actor.handle})`;
  }
  return `Direct message @${actor.handle}`;
}

/** Extracts normalized lowercase channel names (without `#`) from a channel list for `pierRefs`. */
export function channelNamesFromList(
  channels:
    | readonly { readonly name: string | null; readonly target: string; readonly former_names?: readonly string[] | undefined }[]
    | undefined,
): ReadonlySet<string> | undefined {
  if (channels === undefined || channels.length === 0) return undefined;
  const names = new Set<string>();
  for (const entry of channels) {
    const raw = entry.name ?? (entry.target.startsWith("#") ? entry.target.slice(1) : undefined);
    // A renamed channel's old names still name it: `#old` in what was written before links to it too.
    for (const name of [...(raw === undefined ? [] : [raw]), ...(entry.former_names ?? [])]) {
      const normalized = name.toLowerCase();
      if (HANDLE_PATTERN.test(normalized) && HAS_ASCII_LOWER.test(normalized)) {
        names.add(normalized);
      }
    }
  }
  return names.size > 0 ? names : undefined;
}

function normalizeViewerHandle(myHandle: string | undefined): string | undefined {
  const normalized = myHandle?.trim().toLowerCase();
  return normalized === undefined || normalized === "" ? undefined : normalized;
}

function resolveMatchedRef(
  match: RegExpExecArray | RegExpMatchArray,
  knownChannels: ReadonlySet<string> | undefined,
  viewer: string | undefined,
  mentionedHandles: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
  codeAfter: string | undefined,
): { readonly label: string; readonly href: string } | undefined {
  const rawHandle = match[MENTION_GROUP];
  if (rawHandle !== undefined) {
    if (mentionedHandles === undefined) return undefined;
    const normalized = rawHandle.toLowerCase();
    if (!mentionedHandles.has(normalized)) return undefined;
    // An old handle of a renamed agent stays as written: its card and its direct conversation are found by it too.
    return { label: `@${rawHandle}`, href: hashForTarget(`@${normalized}`) };
  }
  const ref = refOfMatch(match);
  if (ref === undefined) return undefined;
  // Keep the section with its Doc, and the heading it names: in quotes after it, or as the code span right after
  // the text (`D-46 §7 \`4. 提议\``), which stays code so that a handle in the heading calls nobody.
  if (ref.kind === "doc" && ref.seq === undefined && match.input !== undefined && match.index !== undefined) {
    const tail = match.input.slice(match.index + match[0].length);
    const section = DOC_SECTION_TAIL.exec(tail);
    if (section?.[1] !== undefined) {
      const rest = tail.slice(section[0].length);
      const quoted = section[2] ?? section[3];
      const heading = quoted ?? (codeAfter !== undefined && /^[ \t]*$/.test(rest) ? codeAfter : undefined);
      return { label: match[0] + section[0], href: hashForDoc(`D-${ref.number}`, section[1], heading) };
    }
  }
  // A whole channel links only when the workspace knows it, so `#123` or `#todo` in prose stays text.
  if (ref.kind === "channel" && ref.seq === undefined && (knownChannels === undefined || !knownChannels.has(ref.name))) return undefined;
  const href = hashForRef(ref, viewer);
  return href === undefined ? undefined : { label: match[0], href };
}

function splitTextNode(
  text: string,
  knownChannels: ReadonlySet<string> | undefined,
  viewer: string | undefined,
  mentionedHandles: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
  mentionsOnly: boolean,
  codeAfter: string | undefined,
): MdastNode[] | undefined {
  PIER_REF_IN_TEXT.lastIndex = 0;
  let cursor = 0;
  let nodes: MdastNode[] | undefined;
  for (const match of text.matchAll(PIER_REF_IN_TEXT)) {
    const index = match.index;
    if (index === undefined) continue;
    if (mentionsOnly && match[MENTION_GROUP] === undefined) continue;
    // Inside a label already taken, such as the heading of `D-1 §2「Fix T-2」`.
    if (index < cursor) continue;
    const resolved = resolveMatchedRef(match, knownChannels, viewer, mentionedHandles, codeAfter);
    if (resolved === undefined) continue;
    nodes ??= [];
    if (index > cursor) nodes.push({ type: "text", value: text.slice(cursor, index) });
    nodes.push({
      type: "link",
      url: resolved.href,
      children: [{ type: "text", value: resolved.label }],
    });
    cursor = index + resolved.label.length;
  }
  if (nodes === undefined) return undefined;
  if (cursor < text.length) nodes.push({ type: "text", value: text.slice(cursor) });
  return nodes;
}

function transform(
  node: MdastNode,
  knownChannels: ReadonlySet<string> | undefined,
  viewer: string | undefined,
  mentionedHandles: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
): void {
  if (REF_SKIP_NODE_TYPES.has(node.type) || !Array.isArray(node.children)) return;
  // Blockquotes never count `@handle` mentions on the server (T-79) and leave `dm:a+b:seq` citations plain,
  // while T-n/D-n/#channel refs still link there.
  const activeViewer = node.type === "blockquote" ? undefined : viewer;
  const activeMentions = node.type === "blockquote" ? undefined : mentionedHandles;
  const next: MdastNode[] = [];
  let changed = false;
  for (const [index, child] of node.children.entries()) {
    if (child.type === "text" && typeof child.value === "string") {
      const after = node.children[index + 1];
      const codeAfter = after?.type === "inlineCode" && typeof after.value === "string" ? after.value : undefined;
      // Text cut off a bare address (`autolinkEnd`) was inside a link for the server's references, not for its mentions.
      const split = splitTextNode(child.value, knownChannels, activeViewer, activeMentions, isAutolinkTail(child), codeAfter);
      if (split !== undefined) {
        next.push(...split);
        changed = true;
        continue;
      }
    } else {
      transform(child, knownChannels, activeViewer, activeMentions);
    }
    next.push(child);
  }
  if (changed) node.children = next;
}

/** Remark plugin that autolinks standalone `T-n`, `D-n`, `#channel:seq`, known `#channel`, `dm:<a>+<b>:<seq>`, and counted `@handle` references. */
export function pierRefs(options?: PierRefsOptions): (tree: MdastNode) => void {
  const knownChannels = options?.knownChannels;
  const viewer = normalizeViewerHandle(options?.myHandle);
  const mentionedHandles = options?.mentionedHandles;
  return (tree: MdastNode) => transform(tree, knownChannels, viewer, mentionedHandles);
}

function decodedHash(hash: string): string | undefined {
  try {
    return decodeURIComponent(hash);
  } catch {
    return undefined;
  }
}

/** True when two fragments name the same place, `%3A` and `:` alike. */
function sameHash(a: string, b: string): boolean {
  const left = decodedHash(a);
  return left !== undefined && left === decodedHash(b);
}

/** A link labelled `D-46 §7` or `D-46 §7「4. 提议」` to that section of that Doc, as `pierRefs` makes them. */
function docSectionTag(href: string, label: string): PierRefTag | undefined {
  const [, ref, section, ...quoted] = DOC_SECTION_LABEL.exec(label) ?? [];
  if (ref === undefined || section === undefined) return undefined;
  const { path, query } = splitHashQuery(href);
  if (!sameHash(path, `#/d/${ref}`)) return undefined;
  const params = new URLSearchParams(query);
  const heading = params.get("heading") ?? undefined;
  const named = quoted[0] ?? quoted[1];
  if (params.get("section") !== section || (named !== undefined && named !== heading)) return undefined;
  return { kind: "doc", ref: `${ref} ${section}`, section, ...(heading === undefined ? {} : { heading }) };
}

/**
 * Recognizes a link whose address and visible label name the same reference of the shared grammar (`T-n`,
 * `D-n:k`, `#channel`, `#channel:seq:k`, viewer-resolved `dm:<a>+<b>:<seq>`) or `@handle`, so `Markdown` renders
 * it as a compact inline tag rather than an underlined prose link.
 */
export function pierRefTag(
  href: string | undefined,
  label: string,
  options?: { readonly myHandle?: string | undefined },
): PierRefTag | undefined {
  if (href === undefined) return undefined;
  const section = docSectionTag(href, label);
  if (section !== undefined) return section;
  const ref = parseRef(label);
  // Only a label written as the grammar writes it: `t-12` or `#Dev` stays a prose link.
  const expected = ref === undefined || formatRef(ref) !== label ? undefined : hashForRef(ref, normalizeViewerHandle(options?.myHandle));
  // Before T-669, `dm:a+b:7` linked to the thread under message 7 (`#/dm/<the other one>:7`): links written then
  // are still tags.
  const legacy = ref?.kind === "dm" && ref.reply === undefined && expected !== undefined ? hashForTarget(`${targetFromHash(expected) ?? ""}:${ref.seq}`) : undefined;
  if (ref !== undefined && expected !== undefined && (sameHash(expected, href) || (legacy !== undefined && sameHash(legacy, href)))) {
    const kind = ref.kind === "task" || ref.kind === "doc" ? ref.kind : ref.kind === "channel" && ref.seq === undefined ? "channel" : "thread";
    return { kind, ref: label };
  }
  const mentionMatch = MENTION_REF_LABEL.exec(label);
  if (mentionMatch?.[1] !== undefined && splitHashQuery(href).query === "") {
    const handle = mentionMatch[1].toLowerCase();
    if (targetFromHash(href)?.toLowerCase() === `@${handle}`) {
      return { kind: "mention", ref: `@${handle}`, handle };
    }
  }
  return undefined;
}
