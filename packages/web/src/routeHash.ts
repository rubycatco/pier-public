/**
 * Pure fragment-hash builders and target parsers shared by `routes.ts` and
 * DOM-free Markdown reference parsing (`messages/pierRefs.ts`).
 */

import type { PierRef } from "@pier/shared/protocol";

const PREFIX_BY_SIGIL = { "#": "c", "@": "dm" } as const;

export function splitHashQuery(hash: string): { readonly path: string; readonly query: string } {
  const at = hash.indexOf("?");
  return at === -1 ? { path: hash, query: "" } : { path: hash.slice(0, at), query: hash.slice(at + 1) };
}

/**
 * The fragment of a Doc's page (`ref` is like `D-12`), optionally scrolled to `section`. With `heading`, the
 * section is the one under that heading and `section` only the fallback (`sectionLanding.ts`, T-556). With `only`, the
 * page shows that section alone (T-1724).
 */
export function hashForDoc(ref: string, section?: string, heading?: string, only = false): string {
  const base = `#/d/${ref.toUpperCase()}`;
  const clean = section?.trim();
  if (clean === undefined || clean === "") return base;
  const named = heading?.trim();
  return `${base}?${new URLSearchParams({ section: clean, ...(named === undefined || named === "" ? {} : { heading: named }), ...(only ? { only: "1" } : {}) }).toString()}`;
}


/** The fragment for a conversation target such as `#general`, `@keel` or a conversation id. */
export function hashForTarget(target: string): string {
  const sigil = target[0];
  if (sigil === "#" || sigil === "@") return `#/${PREFIX_BY_SIGIL[sigil]}/${encodeURIComponent(target.slice(1))}`;
  return `#/t/${encodeURIComponent(target)}`;
}

/** The conversation target a fragment names, or undefined when it names none. */
export function targetFromHash(hash: string): string | undefined {
  const { path } = splitHashQuery(hash);
  const [, kind, encoded] = /^#\/(c|dm|t)\/(.+)$/.exec(path) ?? [];
  if (kind === undefined || encoded === undefined) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  return kind === "c" ? `#${name}` : kind === "dm" ? `@${name}` : name;
}

/** The fragment that opens `base` with message `seq` of what it shows brought into view (`?m=<seq>`). */
export function withMessage(base: string, seq: number | undefined): string {
  if (seq === undefined) return base;
  return `${base}${base.includes("?") ? "&" : "?"}m=${seq}`;
}

/** The message number a fragment brings into view (`?m=<seq>`), if any. */
export function messageFromHash(hash: string): number | undefined {
  const { query } = splitHashQuery(hash);
  if (query === "") return undefined;
  const raw = new URLSearchParams(query).get("m");
  return raw !== null && /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : undefined;
}

/**
 * The fragment a reference opens (T-212): `T-42:5` the Task's workroom at message 5, `D-12:5` the Doc's
 * conversation at message 5, `#general:12` the channel with the thread under message 12 beside it, `#general:12:3` that
 * thread at reply 3, `dm:a+b:7` the viewer's direct conversation at message 7, and `dm:a+b:7:2` reply 2 of a thread
 * kept under that message from before T-669. Undefined for a `dm:` reference
 * the viewer is not one of the two of.
 */
export function hashForRef(ref: PierRef, viewer: string | undefined): string | undefined {
  switch (ref.kind) {
    case "task":
      return withMessage(hashForTarget(`T-${ref.number}`), ref.seq);
    case "doc":
      // A Doc's page shows its text; a message of its conversation opens that conversation.
      return ref.seq === undefined ? hashForDoc(`D-${ref.number}`) : withMessage(hashForTarget(`D-${ref.number}`), ref.seq);
    case "channel":
      return withMessage(hashForTarget(ref.seq === undefined ? `#${ref.name}` : `#${ref.name}:${ref.seq}`), ref.reply);
    case "dm": {
      const me = viewer?.trim().toLowerCase();
      const other = me === ref.first ? ref.second : me === ref.second ? ref.first : undefined;
      if (other === undefined) return undefined;
      // A direct conversation has no threads (T-669): message 7 is in the conversation; only a reply cited as
      // `dm:a+b:7:2` is in a thread kept from before.
      return ref.reply === undefined ? withMessage(hashForTarget(`@${other}`), ref.seq) : withMessage(hashForTarget(`@${other}:${ref.seq}`), ref.reply);
    }
  }
}
