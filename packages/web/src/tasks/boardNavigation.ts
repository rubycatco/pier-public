import type { InboxResponse, TaskDto } from "@pier/shared/protocol";

import { sidebarActionIndicator, type SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { decisionsWaitingNow } from "../messages/ownerRequests.ts";
import { BOARD_HASH, DECISIONS_HASH, navigateHash, isPlainLeftClick, type ClickModifiers } from "../routes.ts";
import { matchesBoardFilters } from "./board.ts";
import { INITIAL_BOARD_VIEW, type BoardViewStore } from "./taskFormDrafts.ts";

/** A global jump to Decisions always opens the whole queue, even from a filtered Board. */
export function openShortcut(hash: string, view: BoardViewStore): void {
  if (hash === DECISIONS_HASH) view.update(INITIAL_BOARD_VIEW);
  if (hash === BOARD_HASH) view.update({ focus: "all" });
  navigateHash(hash);
}

const BADGE_CAP = 99;

/** The same compact count in the navigation bars, the view switch and the overview. */
export function decisionBadge(count: number) {
  return { kind: "count" as const, count: Math.min(count, BADGE_CAP), capped: count > BADGE_CAP };
}

export interface BoardLink {
  readonly href: string;
  readonly action: SidebarActionIndicator;
  onClick(event: ClickModifiers): void;
}

/** Both navigation bars open the same Board and count the same decisions as its header (T-1372). */
export function boardNavigation(
  view: BoardViewStore,
  waitingOnMe: readonly TaskDto[] | undefined,
  inbox: InboxResponse | undefined,
  open: boolean,
): BoardLink {
  const { count, tasks } = decisionsWaitingNow(waitingOnMe, inbox?.requests);
  const badge = decisionBadge(count);
  const action = sidebarActionIndicator({
    needs_me: badge.count,
    needs_me_capped: badge.capped,
    has_unread: inbox?.board?.has_unread === true,
  }, { open });
  return {
    href: count > 0 ? DECISIONS_HASH : BOARD_HASH,
    action,
    onClick(event) {
      if (!count || !isPlainLeftClick(event)) return;
      // Keep the reader's view unless it would hide a decision behind the global badge.
      const filters = view.get();
      const hidden = tasks.some((task) => !matchesBoardFilters(task, filters));
      if (hidden || filters.focus === "review" || filters.focus === "not_in_build") view.update(INITIAL_BOARD_VIEW);
    },
  };
}
