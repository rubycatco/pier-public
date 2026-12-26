import type { InboxEntry, InboxGroupSummary, InboxResponse } from "@pier/shared/protocol";

export type SidebarActionIndicator =
  | { readonly kind: "none" }
  | { readonly kind: "count"; readonly count: number; readonly capped: boolean };

/**
 * Decides what `Board` or `Docs` shows at the right edge of its sidebar row: how many items need the user's action, also
 * while the page is open, until the user answers, approves, or reads what addressed them. Passive unread activity shows
 * nothing, so background agent activity does not pull the eye.
 */
export function sidebarActionIndicator(summary: Pick<InboxGroupSummary, "needs_me" | "needs_me_capped"> | undefined): SidebarActionIndicator {
  if (summary === undefined || summary.needs_me === 0) return { kind: "none" };
  return { kind: "count", count: summary.needs_me, capped: summary.needs_me_capped };
}

/**
 * True where the unread count of a conversation says `@` in red. A Doc's review also mentions whoever wrote the text it
 * is about, which is news to them and no more: a Doc says it only for what the count beside `Docs` counts (T-1970).
 */
export function marksMention(entry: Pick<InboxEntry, "mentioned" | "needs_me" | "later_until">, isDoc: boolean): boolean {
  return isDoc ? entry.needs_me === true && entry.later_until === undefined : entry.mentioned;
}

/**
 * True when a followed thread has unread replies, as the Threads entry counts them: a phone opened with no address then
 * lands on Threads (T-1207). A response without the `threads` summary comes from a server that predates it: this page's
 * entries say instead. A `threads` summary, when present, is the only source.
 */
export function hasUnreadThreads(
  inbox: Pick<InboxResponse, "threads"> & { readonly entries?: readonly InboxResponse["entries"][number][] | undefined } | undefined,
): boolean {
  if (inbox === undefined) return false;
  if (inbox.threads !== undefined) return inbox.threads.unread > 0 || inbox.threads.unread_capped;
  return inbox.entries?.some((entry) => entry.conversation.kind === "thread" && (entry.unread > 0 || entry.unread_capped)) === true;
}

/**
 * True when `Activity` has any item waiting on the signed-in person or any unread update
 * across followed threads, Tasks, or Docs.
 *
 * A response with `board` or `docs` but without `threads` comes from a server that predates the
 * `threads` summary: thread unread is then read from this page's entries (`hasUnreadThreads`).
 */
export function hasActivityAttention(
  inbox: Pick<InboxResponse, "board" | "docs" | "threads"> & { readonly entries?: readonly InboxResponse["entries"][number][] | undefined } | undefined,
): boolean {
  if (inbox === undefined) return false;
  if (inbox.board !== undefined || inbox.docs !== undefined || inbox.threads !== undefined) {
    return (
      (inbox.board?.needs_me ?? 0) > 0 ||
      inbox.board?.needs_me_capped === true ||
      inbox.board?.has_unread === true ||
      (inbox.docs?.needs_me ?? 0) > 0 ||
      inbox.docs?.needs_me_capped === true ||
      inbox.docs?.has_unread === true ||
      hasUnreadThreads(inbox)
    );
  }
  return (
    inbox.entries?.some((entry) => {
      const kind = entry.conversation.kind;
      return (kind === "thread" || kind === "task" || kind === "doc") && entry.unread > 0;
    }) === true
  );
}
