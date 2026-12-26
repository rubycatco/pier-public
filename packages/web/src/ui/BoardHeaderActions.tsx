import type { RefObject } from "react";

import { Icon, PRIMARY_BUTTON, PRESSED_BUTTON, QUIET_BUTTON, SEGMENT_GROUP, segmentClass } from "@pier/design/bits";
import { MoreMenu, type MenuAction } from "@pier/design/kit";

import { decisionBadge } from "../tasks/boardNavigation.ts";
import type { BoardFocus } from "../tasks/board.ts";
import { useMediaQuery } from "./useMediaQuery.ts";

/**
 * Phones keep room for the queue and the page actions. On narrow screens, More holds Review until it is selected,
 * then Decisions takes its place there.
 */
const TAP_AREA = "relative max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2.5";
const PHONE_TARGET = `max-[360px]:gap-1 max-[360px]:px-1.5 ${TAP_AREA}`;

/** What the Board shows: everything, the reader's decisions, the review, or what is merged and not live yet. */
export function BoardViews({
  phone,
  focus,
  waitingCount,
  undeployedCount,
  releaseTracked,
  onFocus,
  className = "",
}: {
  readonly phone: boolean;
  readonly focus: BoardFocus;
  readonly waitingCount: number;
  /** The badge for Not live yet, such as "12+"; empty for none. */
  readonly undeployedCount: string;
  readonly releaseTracked: boolean;
  onFocus(next: BoardFocus): void;
  readonly className?: string;
}) {
  const onlyMine = focus === "waiting_on_me";
  const onlyNotInBuild = focus === "not_in_build";
  const reviewing = focus === "review";
  const badge = decisionBadge(waitingCount);
  const count = `${badge.count}${badge.capped ? "+" : ""}`;
  const { showReview, showDecisions } = useShownViews(phone, focus);
  return (
    <>
      {!(phone && onlyNotInBuild) && (
        <div className={`${SEGMENT_GROUP} decision-switch shrink-0 ${className}`} role="group" aria-label="Board view">
          <button type="button" className={`${segmentClass(focus === "all")} ${PHONE_TARGET} max-sm:min-h-6.5`} aria-pressed={focus === "all"} onClick={() => onFocus("all")}>
            Overview
          </button>
          {showDecisions && <button type="button" className={`${segmentClass(onlyMine)} ${PHONE_TARGET} max-sm:min-h-6.5`} aria-pressed={onlyMine} onClick={() => onFocus("waiting_on_me")}>
            Decisions
            {waitingCount > 0 && <span className="font-semibold text-you tabular-nums">{count}</span>}
          </button>}
          {showReview && <button type="button" title="GTD's weekly review: what is stuck, what waits long, what closed, and the Backlog" className={`${segmentClass(reviewing)} ${TAP_AREA} max-sm:min-h-6.5`} aria-pressed={reviewing} onClick={() => onFocus("review")}>
            Review
          </button>}
        </div>
      )}
      {releaseTracked && (!phone || onlyNotInBuild) && (
        <button
          type="button"
          aria-pressed={onlyNotInBuild}
          title="Done Tasks with merged pull requests that are not live yet"
          onClick={() => onFocus(onlyNotInBuild ? "all" : "not_in_build")}
          className={`${onlyNotInBuild ? PRESSED_BUTTON : `${QUIET_BUTTON} max-sm:hidden`} ${PHONE_TARGET}`}
        >
          {phone ? "Not live" : (
            <>
              <Icon name="merge" className="size-3.5" />
              <span className="@max-[44rem]:sr-only">Merged, not live yet</span>
            </>
          )}
          {undeployedCount !== "" && (
            <span className="font-semibold tabular-nums">{undeployedCount}</span>
          )}
        </button>
      )}
    </>
  );
}

/** On a phone the ones that do not fit are in the More menu. */
function useShownViews(phone: boolean, focus: BoardFocus) {
  const narrow = useMediaQuery("(width < 27rem)");
  const reviewing = focus === "review";
  return { narrow, showReview: !narrow || reviewing, showDecisions: !(phone && focus === "not_in_build") && !(narrow && reviewing) };
}

export function BoardHeaderActions({
  phone,
  viewsBelow = false,
  onFilters,
  filtersOpen,
  focus,
  waitingCount,
  undeployedCount,
  releaseTracked,
  hasUnreadTasks,
  markingAllRead,
  onMarkAllRead,
  onFocus,
  onNewTask,
  newTaskButtonRef,
}: {
  readonly phone: boolean;
  /** The page has its `BoardViews` somewhere else. */
  readonly viewsBelow?: boolean;
  readonly onFilters: (() => void) | undefined;
  readonly filtersOpen: boolean;
  readonly focus: BoardFocus;
  readonly waitingCount: number;
  /** The badge for Not live yet, such as "12+"; empty for none. */
  readonly undeployedCount: string;
  readonly releaseTracked: boolean;
  readonly hasUnreadTasks: boolean;
  readonly markingAllRead: boolean;
  onMarkAllRead(): void;
  onFocus(next: BoardFocus): void;
  onNewTask(): void;
  readonly newTaskButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const onlyNotInBuild = focus === "not_in_build";
  const badge = decisionBadge(waitingCount);
  const count = `${badge.count}${badge.capped ? "+" : ""}`;
  const menu: MenuAction[] = [];
  const { narrow, showReview, showDecisions } = useShownViews(phone, focus);
  const lastInMenu = !narrow && !(phone && (onlyNotInBuild || releaseTracked));
  if (hasUnreadTasks && !markingAllRead) {
    menu.push({
      label: "Mark all read",
      handsOffFocus: lastInMenu,
      onSelect: () => {
        onMarkAllRead();
        // The menu goes as this renders, the item holding focus with it: focus New Task once it has gone.
        if (lastInMenu) requestAnimationFrame(() => newTaskButtonRef.current?.focus());
      },
    });
  }
  if (!showReview) menu.push({ label: "Review", onSelect: () => onFocus("review") });
  if (!showDecisions) {
    menu.push({ label: `Decisions${waitingCount > 0 ? ` (${count})` : ""}`, onSelect: () => onFocus("waiting_on_me") });
  }
  if (phone && !onlyNotInBuild && releaseTracked) {
    menu.push({
      label: `Not live yet${undeployedCount === "" ? "" : ` (${undeployedCount})`}`,
      onSelect: () => onFocus("not_in_build"),
    });
  }

  return (
    <div className={`${viewsBelow ? "" : "ml-auto"} flex flex-wrap items-center justify-end gap-1.5 max-sm:gap-0.5 max-[21rem]:gap-0 max-sm:min-h-11 max-sm:flex-nowrap ${viewsBelow ? "" : "@min-[50rem]:flex-1"}`}>
      {!viewsBelow && <BoardViews phone={phone} focus={focus} waitingCount={waitingCount} undeployedCount={undeployedCount} releaseTracked={releaseTracked} onFocus={onFocus} className="@min-[50rem]:mr-auto" />}
      {phone && onFilters && (
        <button
          type="button"
          aria-label="Filters"
          title="Filters"
          aria-expanded={filtersOpen}
          aria-controls="board-filters"
          onClick={onFilters}
          className={`${filtersOpen ? PRESSED_BUTTON : QUIET_BUTTON} ${PHONE_TARGET} shrink-0 px-1.5`}
        >
          <Icon name="manage" />
        </button>
      )}
      <button ref={newTaskButtonRef} type="button" onClick={onNewTask} title="New Task" className={`${PRIMARY_BUTTON} ${PHONE_TARGET}`}>
        <Icon name="plus" className="my-px size-3.5" />
        <span className="max-sm:sr-only lg:@max-[40rem]:sr-only">New Task</span>
      </button>
      <MoreMenu
        label="More Board actions"
        actions={menu}
        align="end"
        triggerClassName="relative max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2"
      />
    </div>
  );
}
