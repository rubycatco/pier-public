import type { InboxGroupSummary, InboxResponse } from "@pier/shared/protocol";

/**
 * Default policy for passive unread activity on `Board` and `Docs` in the sidebar when nothing
 * needs the user's own action (`needs_me === 0`): hidden by default so background agent activity
 * does not pull the eye, and switchable to a quiet dot with one constant.
 */
export const SHOW_PASSIVE_ACTIVITY_DOT = false;

export type SidebarActionIndicator =
  | { readonly kind: "none" }
  | { readonly kind: "dot" }
  | { readonly kind: "count"; readonly count: number; readonly capped: boolean };

export interface SidebarActionOptions {
  readonly open?: boolean;
  readonly showPassiveDot?: boolean;
}

/**
 * Decides what `Board` or `Docs` shows at the right edge of its sidebar row.
 *
 * Items needing the user's action stay visible even while the page is open, until the user
 * answers, approves, or reads what addressed them; passive unread activity shows at most a subtle
 * dot when opted in, and never while the page itself is open.
 */
export function sidebarActionIndicator(
  summary: InboxGroupSummary | undefined,
  options: SidebarActionOptions = {},
): SidebarActionIndicator {
  if (summary === undefined) return { kind: "none" };
  if (summary.needs_me > 0) {
    return { kind: "count", count: summary.needs_me, capped: summary.needs_me_capped };
  }
  const showPassiveDot = options.showPassiveDot ?? SHOW_PASSIVE_ACTIVITY_DOT;
  if (showPassiveDot && summary.has_unread && options.open !== true) {
    return { kind: "dot" };
  }
  return { kind: "none" };
}

const ACTIVITY_BADGE_CAP = 99;

/**
 * Decides what `Activity` shows at the right edge of its sidebar row (T-112):
 * uncapped unread messages across followed threads + `board.needs_me` + `docs.needs_me`,
 * hidden when zero and capped at `99+`.
 */
export function sidebarActivityIndicator(inbox: InboxResponse | undefined): SidebarActionIndicator {
  if (inbox === undefined) return { kind: "none" };
  let threadUnread = 0;
  let threadCapped = false;
  if (inbox.threads !== undefined) {
    threadUnread = inbox.threads.unread;
    threadCapped = inbox.threads.unread_capped;
  } else {
    for (const entry of inbox.entries) {
      if (entry.conversation.kind !== "thread") continue;
      threadUnread += entry.unread;
      if (entry.unread_capped) threadCapped = true;
    }
  }
  const boardNeeds = inbox.board?.needs_me ?? 0;
  const docsNeeds = inbox.docs?.needs_me ?? 0;
  const total = threadUnread + boardNeeds + docsNeeds;
  const capped =
    total > ACTIVITY_BADGE_CAP ||
    threadCapped ||
    inbox.board?.needs_me_capped === true ||
    inbox.docs?.needs_me_capped === true;
  if (total <= 0 && !capped) return { kind: "none" };
  return {
    kind: "count",
    count: Math.min(ACTIVITY_BADGE_CAP, Math.max(total, capped ? ACTIVITY_BADGE_CAP : 0)),
    capped,
  };
}

/**
 * True when `Activity` has any item waiting on the signed-in person or any unread update
 * across followed threads, Tasks, or Docs.
 *
 * A response with `board` or `docs` but without `threads` comes from a server that predates the
 * `threads` summary: thread unread is then read from this page's entries, as
 * `sidebarActivityIndicator` does. A `threads` summary, when present, is the only source.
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
      (inbox.threads === undefined
        ? inbox.entries?.some(
            (entry) => entry.conversation.kind === "thread" && (entry.unread > 0 || entry.unread_capped === true),
          ) === true
        : inbox.threads.unread > 0 || inbox.threads.unread_capped)
    );
  }
  return (
    inbox.entries?.some((entry) => {
      const kind = entry.conversation.kind;
      return (kind === "thread" || kind === "task" || kind === "doc") && entry.unread > 0;
    }) === true
  );
}

export { inboxAttentionCount as titleAttentionCount } from "@pier/shared/protocol";
