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
} from "@pier/shared/protocol";

import { hashForRef, hashForTarget, splitHashQuery, targetFromHash } from "../routeHash.ts";
import { isAutolinkTail } from "./autolinkEnd.ts";
import { MENTION_PATTERN_SOURCE } from "./mention.ts";

export interface MdastNode {
  readonly type: string;
  readonly value?: string;
  readonly data?: unknown;
  readonly url?: string;
  children?: MdastNode[];
}

export interface MentionedActor {
  readonly handle: string;
  readonly display_name: string;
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
  | { readonly kind: "task" | "doc" | "thread" | "channel"; readonly ref: string }
  | { readonly kind: "mention"; readonly ref: string; readonly handle: string };

const MENTION_REF_LABEL = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/;
const HAS_ASCII_LOWER = /[a-z]/;

/**
 * The shared reference grammar (`REF_PATTERN_SOURCE`, whose boundaries it documents), then `@handle` mentions
 * with the exact boundary pattern of `packages/server/src/messages/mentions.ts`, active only in prose outside
 * code, links, and `>` blockquotes, and only when the lowercase handle is in `mentionedHandles`.
 */
const PIER_REF_IN_TEXT = new RegExp(`${REF_PATTERN_SOURCE}|${MENTION_PATTERN_SOURCE}`, "g");
const MENTION_GROUP = REF_PATTERN_GROUPS + 1;

/** Maps `message.mentions` actor IDs to lowercase-handle metadata for decorating valid message mentions. */
export function mentionedActorsForMessage(
  mentionIds: readonly string[],
  actors: ReadonlyMap<string, Pick<ActorDto, "handle" | "display_name">>,
  fallbackMe?: Pick<ActorDto, "id" | "handle"> & { readonly display_name?: string | undefined },
): ReadonlyMap<string, MentionedActor> | undefined {
  if (mentionIds.length === 0) return undefined;
  const byHandle = new Map<string, MentionedActor>();
  for (const id of mentionIds) {
    const actor = actors.get(id) ?? (fallbackMe !== undefined && fallbackMe.id === id ? fallbackMe : undefined);
    if (actor === undefined) continue;
    byHandle.set(actor.handle.toLowerCase(), {
      handle: actor.handle,
      display_name: actor.display_name ?? actor.handle,
    });
  }
  return byHandle.size > 0 ? byHandle : undefined;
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
): { readonly label: string; readonly href: string } | undefined {
  const rawHandle = match[MENTION_GROUP];
  if (rawHandle !== undefined) {
    if (mentionedHandles === undefined) return undefined;
    const normalized = rawHandle.toLowerCase();
    if (!mentionedHandles.has(normalized)) return undefined;
    return { label: `@${rawHandle}`, href: hashForTarget(`@${normalized}`) };
  }
  const ref = refOfMatch(match);
  if (ref === undefined) return undefined;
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
): MdastNode[] | undefined {
  PIER_REF_IN_TEXT.lastIndex = 0;
  let cursor = 0;
  let nodes: MdastNode[] | undefined;
  for (const match of text.matchAll(PIER_REF_IN_TEXT)) {
    const index = match.index;
    if (index === undefined) continue;
    if (mentionsOnly && match[MENTION_GROUP] === undefined) continue;
    const resolved = resolveMatchedRef(match, knownChannels, viewer, mentionedHandles);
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
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      // Text cut off a bare address (`autolinkEnd`) was inside a link for the server's references, not for its mentions.
      const split = splitTextNode(child.value, knownChannels, activeViewer, activeMentions, isAutolinkTail(child));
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
  const ref = parseRef(label);
  // Only a label written as the grammar writes it: `t-12` or `#Dev` stays a prose link.
  const expected = ref === undefined || formatRef(ref) !== label ? undefined : hashForRef(ref, normalizeViewerHandle(options?.myHandle));
  if (ref !== undefined && expected !== undefined && sameHash(expected, href)) {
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
