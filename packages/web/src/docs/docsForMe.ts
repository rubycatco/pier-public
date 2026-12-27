/**
 * The Docs with something unread for the reader (T-2172): a comment for them, or a mention of them in the Discussion.
 * They are what the Threads entry counts besides threads, and the Threads page lists them among those, each opening at
 * the comment or message itself. A Doc whose text alone changed is none of them, nor is one they put off ("Later").
 */

import type { InboxEntry } from "@pier/shared/protocol";

import { marksMention } from "../messages/inboxSummary.ts";
import { withMessage } from "../routeHash.ts";
import { hashForDoc, hashForTarget } from "../routes.ts";

export interface DocForMe {
  readonly kind: "doc";
  /** Its conversation's id, as a thread's. */
  readonly id: string;
  readonly entry: InboxEntry;
  /** `D-12`. */
  readonly target: string;
  /** Comments come first: with both unread, the Doc is about its comments until they are read, then about the mention. */
  readonly about: "comment" | "mention";
  /** Where it opens: `commentHref`, or the message in its Discussion. */
  readonly href: string;
  /** The Doc's title. */
  readonly topic: string | undefined;
  /** The first unread comment for the reader, which it opens at, or the message that mentions them. */
  readonly latest: { readonly sender: string; readonly text: string } | undefined;
  readonly unread: number;
  readonly capped: boolean;
  readonly mentioned: true;
  readonly lastChatAt: string | null;
}

/** A Doc open at one of its comments; without a number, as it opens anyway. */
export const commentHref = (ref: string, number: number | undefined): string =>
  hashForDoc(ref) + (number === undefined ? "" : `?comment=${number}`);

/** What is for the reader in one Doc of `GET /api/inbox?kind=doc`; undefined when nothing is, or it was put off. */
export function docForMe(entry: InboxEntry): DocForMe | undefined {
  const { conversation, doc } = entry;
  if (conversation.kind !== "doc" || !marksMention(entry, true)) return undefined;
  const target = conversation.target.toUpperCase();
  const base = { kind: "doc", id: conversation.id, entry, target, topic: doc?.title, mentioned: true } as const;
  const said = entry.needs_me_message;
  const lastChatAt = said?.created_at ?? entry.last_chat_at;
  if (doc?.needs_me === true) {
    const first = doc.for_me;
    return {
      ...base,
      about: "comment",
      href: commentHref(target, first?.number),
      latest: first === undefined ? undefined : { sender: first.author, text: first.text },
      unread: first?.count ?? 1,
      capped: false,
      lastChatAt,
    };
  }
  return {
    ...base,
    about: "mention",
    href: withMessage(hashForTarget(target), said?.seq),
    latest: said === undefined ? undefined : { sender: said.sender_handle, text: said.text },
    unread: doc?.discussion?.unread ?? 1,
    capped: doc?.discussion?.unread_capped ?? false,
    lastChatAt,
  };
}

/** Those of the reader's unread Docs, each once. */
export function docsForMe(entries: readonly InboxEntry[] | undefined): readonly DocForMe[] {
  const byId = new Map<string, DocForMe>();
  for (const entry of entries ?? []) {
    const doc = docForMe(entry);
    if (doc !== undefined && !byId.has(doc.id)) byId.set(doc.id, doc);
  }
  return [...byId.values()];
}

/** The comments for the reader seen unread since the Doc opened, in the order they were published: reading them leaves them here. */
export function commentsForVisit(known: readonly number[], unread: readonly number[] | undefined): readonly number[] {
  const more = (unread ?? []).filter((number) => !known.includes(number));
  return more.length === 0 ? known : [...known, ...more];
}

/** What the foot of an open Doc offers next in the Doc itself, before anything elsewhere (T-2172:7). */
export type NextInDoc =
  | { readonly kind: "comment"; readonly number: number; readonly left: number }
  | { readonly kind: "mention"; readonly doc: DocForMe }
  /** Something here still counts as unread: nothing elsewhere is offered yet. */
  | { readonly kind: "unread" };

/**
 * `forMe` are the visit's comments for the reader, `visited` those the Doc was opened at or stepped to, `unread` what the
 * inbox still has for them in this Doc. The comments come first, then a mention in the Discussion.
 */
export function nextInDoc(forMe: readonly number[], visited: ReadonlySet<number>, unread: DocForMe | undefined): NextInDoc | undefined {
  const rest = forMe.filter((number) => !visited.has(number));
  if (rest[0] !== undefined) return { kind: "comment", number: rest[0], left: rest.length };
  if (unread === undefined) return undefined;
  return unread.about === "mention" ? { kind: "mention", doc: unread } : { kind: "unread" };
}
