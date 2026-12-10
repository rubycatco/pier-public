/**
 * Turns standalone `T-n`, `D-n`, `#channel:seq`, known `#channel`,
 * `dm:<a>+<b>:<seq>`, and counted `@handle` references in Markdown prose into
 * internal Pier links (`#/t/T-n`, `#/d/D-n`, `#/c/name%3Aseq`, `#/c/name`,
 * `#/dm/other%3Aseq`, `#/dm/handle`), leaving code spans, code blocks,
 * existing links, URLs, pure numbers, CSS hex colors, and quoted `dm:` or
 * `@handle` references untouched.
 */

import { HANDLE_PATTERN, type ActorDto } from "@pier/shared/protocol";

import { hashForDoc, hashForTarget, targetFromHash } from "../routeHash.ts";
import { MENTION_PATTERN_SOURCE } from "./mention.ts";

export interface MdastNode {
  readonly type: string;
  readonly value?: string;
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

const SKIP_TYPES = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "definition",
  "image",
  "imageReference",
  "html",
]);

const HAS_ASCII_LOWER = /[a-z]/;
const CHANNEL_REF_LABEL = /^#([a-z0-9][a-z0-9_-]{0,31})(?::([1-9]\d{0,14}))?$/;
const DM_THREAD_REF_LABEL = /^dm:([a-z0-9][a-z0-9_-]{0,31})\+([a-z0-9][a-z0-9_-]{0,31}):([1-9]\d{0,14})$/;
const MENTION_REF_LABEL = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})$/;

/**
 * Matches either:
 * 1. Standalone uppercase `T-n` or `D-n` (`1`..`999999999999999`):
 *    - Not preceded by an ASCII word character, `-`, `/`, `@` or `#` (rejects `GPT-4`, `ID-5`, `pier/T-40`, `#T-9`).
 *    - Not followed by an ASCII word character, `-` or `/` (rejects `T-12a`, `T-12_1`, `T-12-fix`, `T-40/pier`),
 *      nor `.` followed by an ASCII alphanumeric (rejects `T-12.5`, `T-12.md`, while allowing `See T-12.`).
 * 2. Lowercase `#channel:seq` or `#channel` candidates:
 *    - Not preceded by an ASCII word character or URL/path/sigil punctuation `_/@#.:?&=-` (rejects URL fragments
 *      like `https://example.com/page#dev`, `/docs#dev:1`, `##dev`, `@#dev`, `?ch=#dev`).
 *    - Not followed by `[A-Za-z0-9_/-]`, `:[A-Za-z0-9_/-]` (rejects `#dev:0`, `#dev:01`, `#dev:foo`, `#dev:12:3`,
 *      `#Dev` while allowing `In #dev:12: we agreed`), or `\.[A-Za-z0-9]` (rejects `#dev.md`, `#dev:12.5`).
 * 3. Lowercase `dm:<a>+<b>:<seq>` DM thread citations (`a < b`, with the signed-in viewer as one of the two):
 *    - Not preceded by an ASCII word character or URL/path/sigil punctuation `_/@#.:?&+=-`.
 *    - Not followed by `[A-Za-z0-9_/+-]`, `:[A-Za-z0-9_/-]`, or `\.[A-Za-z0-9]`.
 *    - Active only in prose outside code, links, and `>` blockquotes when `myHandle` is provided.
 * 4. `@handle` mentions using the exact boundary pattern of `packages/server/src/messages/mentions.ts`:
 *    - Active only in prose outside code, links, and `>` blockquotes, and only when the lowercase handle is in
 *      `mentionedHandles` (derived from the server's `message.mentions`).
 */
const PIER_REF_IN_TEXT = new RegExp(
  `(?<![A-Za-z0-9_/@#-])([TD]-[1-9]\\d{0,14})(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])` +
    `|(?<![A-Za-z0-9_/@#.:?&=-])#([a-z0-9][a-z0-9_-]{0,31})(?::([1-9]\\d{0,14}))?(?![A-Za-z0-9_/-]|:[A-Za-z0-9_/-]|\\.[A-Za-z0-9])` +
    `|(?<![A-Za-z0-9_/@#.:?&+=-])dm:([a-z0-9][a-z0-9_-]{0,31})\\+([a-z0-9][a-z0-9_-]{0,31}):([1-9]\\d{0,14})(?![A-Za-z0-9_/+-]|:[A-Za-z0-9_/-]|\\.[A-Za-z0-9])` +
    `|${MENTION_PATTERN_SOURCE}`,
  "g",
);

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

/**
 * Resolves `dm:<a>+<b>:<seq>` to the viewer's DM thread target (`@<other>:<seq>`)
 * when `a < b` in alphabetical order and the viewer is one of the two participants.
 */
function dmThreadTargetForViewer(
  first: string,
  second: string,
  seq: string,
  viewer: string | undefined,
): string | undefined {
  if (viewer === undefined || !(first < second)) return undefined;
  if (first === viewer) return `@${second}:${seq}`;
  if (second === viewer) return `@${first}:${seq}`;
  return undefined;
}

function resolveMatchedRef(
  match: RegExpExecArray,
  knownChannels: ReadonlySet<string> | undefined,
  viewer: string | undefined,
  mentionedHandles: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
): { readonly label: string; readonly href: string } | undefined {
  const taskOrDoc = match[1];
  if (taskOrDoc !== undefined) {
    return {
      label: taskOrDoc,
      href: taskOrDoc.startsWith("D-") ? hashForDoc(taskOrDoc) : hashForTarget(taskOrDoc),
    };
  }
  const channel = match[2];
  const seq = match[3];
  if (channel !== undefined) {
    if (!HAS_ASCII_LOWER.test(channel)) return undefined;
    if (seq !== undefined) {
      const label = `#${channel}:${seq}`;
      return { label, href: hashForTarget(label) };
    }
    if (knownChannels === undefined || !knownChannels.has(channel)) return undefined;
    const label = `#${channel}`;
    return { label, href: hashForTarget(label) };
  }
  const dmFirst = match[4];
  const dmSecond = match[5];
  const dmSeq = match[6];
  if (dmFirst !== undefined && dmSecond !== undefined && dmSeq !== undefined) {
    const target = dmThreadTargetForViewer(dmFirst, dmSecond, dmSeq, viewer);
    if (target === undefined) return undefined;
    return { label: `dm:${dmFirst}+${dmSecond}:${dmSeq}`, href: hashForTarget(target) };
  }
  const rawHandle = match[7];
  if (rawHandle === undefined || mentionedHandles === undefined) return undefined;
  const normalized = rawHandle.toLowerCase();
  if (!mentionedHandles.has(normalized)) return undefined;
  return { label: `@${rawHandle}`, href: hashForTarget(`@${normalized}`) };
}

function splitTextNode(
  text: string,
  knownChannels: ReadonlySet<string> | undefined,
  viewer: string | undefined,
  mentionedHandles: ReadonlySet<string> | ReadonlyMap<string, unknown> | undefined,
): MdastNode[] | undefined {
  PIER_REF_IN_TEXT.lastIndex = 0;
  let cursor = 0;
  let nodes: MdastNode[] | undefined;
  for (const match of text.matchAll(PIER_REF_IN_TEXT)) {
    const index = match.index;
    if (index === undefined) continue;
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
  if (SKIP_TYPES.has(node.type) || !Array.isArray(node.children)) return;
  // Blockquotes never count `@handle` mentions on the server (T-79) and leave `dm:a+b:seq` citations plain,
  // while T-n/D-n/#channel refs still link there.
  const activeViewer = node.type === "blockquote" ? undefined : viewer;
  const activeMentions = node.type === "blockquote" ? undefined : mentionedHandles;
  const next: MdastNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      const split = splitTextNode(child.value, knownChannels, activeViewer, activeMentions);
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

/**
 * Recognizes a link whose address and visible label name the same `T-n`,
 * `D-n`, `#channel:seq`, `#channel`, viewer-resolved `dm:<a>+<b>:<seq>`, or
 * `@handle` reference, so `Markdown` renders it as a compact inline tag rather
 * than an underlined prose link.
 */
export function pierRefTag(
  href: string | undefined,
  label: string,
  options?: { readonly myHandle?: string | undefined },
): PierRefTag | undefined {
  if (href === undefined) return undefined;
  if (/^T-[1-9]\d{0,14}$/.test(label) && href === hashForTarget(label)) {
    return { kind: "task", ref: label };
  }
  if (/^D-[1-9]\d{0,14}$/.test(label) && href === hashForDoc(label)) {
    return { kind: "doc", ref: label };
  }
  const channelMatch = CHANNEL_REF_LABEL.exec(label);
  if (
    channelMatch?.[1] !== undefined &&
    HAS_ASCII_LOWER.test(channelMatch[1]) &&
    !href.includes("?") &&
    targetFromHash(href) === label
  ) {
    return { kind: channelMatch[2] === undefined ? "channel" : "thread", ref: label };
  }
  const dmMatch = DM_THREAD_REF_LABEL.exec(label);
  if (
    dmMatch?.[1] !== undefined &&
    dmMatch[2] !== undefined &&
    dmMatch[3] !== undefined &&
    !href.includes("?")
  ) {
    const expected = dmThreadTargetForViewer(dmMatch[1], dmMatch[2], dmMatch[3], normalizeViewerHandle(options?.myHandle));
    if (expected !== undefined && targetFromHash(href) === expected) {
      return { kind: "thread", ref: label };
    }
  }
  const mentionMatch = MENTION_REF_LABEL.exec(label);
  if (mentionMatch?.[1] !== undefined && !href.includes("?")) {
    const handle = mentionMatch[1].toLowerCase();
    if (targetFromHash(href)?.toLowerCase() === `@${handle}`) {
      return { kind: "mention", ref: `@${handle}`, handle };
    }
  }
  return undefined;
}
