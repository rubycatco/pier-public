import { GitMerge, SlidersHorizontal } from "lucide-react";
import type { Ref } from "react";
import { COLLAB_HASH, navigateHash } from "../routes.ts";
import type { BoardFocus } from "../tasks/board.ts";
import { Icon, PRIMARY_BUTTON, PRESSED_BUTTON, QUIET_BUTTON, SEGMENT_GROUP, segmentClass } from "./bits.tsx";
import { MoreMenu, type MenuAction } from "./kit.tsx";

/**
 * Mark all read and Collab share the More menu on every screen. The phone menu also holds the release filter.
 */
const PHONE_TARGET = "relative max-[360px]:gap-1 max-[360px]:px-1.5 max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2.5";

export function BoardHeaderActions({
  phone,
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
  readonly onFilters: (() => void) | undefined;
  readonly filtersOpen: boolean;
  readonly focus: BoardFocus;
  readonly waitingCount: number;
  /** The badge for Not listed in this build, such as "12+"; empty for none. */
  readonly undeployedCount: string;
  readonly releaseTracked: boolean;
  readonly hasUnreadTasks: boolean;
  readonly markingAllRead: boolean;
  onMarkAllRead(): void;
  onFocus(next: BoardFocus): void;
  onNewTask(): void;
  readonly newTaskButtonRef: Ref<HTMLButtonElement>;
}) {
  const onlyMine = focus === "waiting_on_me";
  const onlyNotInBuild = focus === "not_in_build";
  const menu: MenuAction[] = [];
  if (hasUnreadTasks && !markingAllRead) menu.push({ label: "Mark all read", onSelect: onMarkAllRead });
  menu.push({ label: "Collab", onSelect: () => navigateHash(COLLAB_HASH, "push") });
  if (phone && onlyNotInBuild) {
    menu.push({ label: `Decisions${waitingCount > 0 ? ` (${waitingCount})` : ""}`, onSelect: () => onFocus("waiting_on_me") });
  } else if (phone && releaseTracked) {
    menu.push({
      label: `Not listed in this build${undeployedCount === "" ? "" : ` (${undeployedCount})`}`,
      onSelect: () => onFocus("not_in_build"),
    });
  }

  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 max-sm:gap-0.5 max-sm:min-h-11 max-sm:flex-nowrap @min-[50rem]:flex-1">
      {!(phone && onlyNotInBuild) && (
        <div className={`${SEGMENT_GROUP} decision-switch shrink-0 @min-[50rem]:mr-auto`} role="group" aria-label="Board view">
          <button type="button" className={`${segmentClass(!onlyMine && !onlyNotInBuild)} ${PHONE_TARGET} max-sm:min-h-6.5`} aria-pressed={!onlyMine && !onlyNotInBuild} onClick={() => onFocus("all")}>
            {phone ? "All" : "Overview"}
          </button>
          <button type="button" className={`${segmentClass(onlyMine)} ${PHONE_TARGET} max-sm:min-h-6.5`} aria-pressed={onlyMine} onClick={() => onFocus("waiting_on_me")}>
            {phone ? "For me" : "Decisions"}
            {waitingCount > 0 && <span className="font-semibold text-signal-700 tabular-nums dark:text-signal-300">{waitingCount}</span>}
          </button>
        </div>
      )}
      {releaseTracked && (!phone || onlyNotInBuild) && (
        <button
          type="button"
          aria-pressed={onlyNotInBuild}
          title="Done Tasks with merged pull requests not listed in this server build"
          onClick={() => onFocus(onlyNotInBuild ? "all" : "not_in_build")}
          className={`${onlyNotInBuild ? PRESSED_BUTTON : `${QUIET_BUTTON} max-sm:hidden`} ${PHONE_TARGET}`}
        >
          {phone ? "Not in build" : (
            <>
              <GitMerge aria-hidden="true" className="size-3.5" />
              Merged but not in this build
            </>
          )}
          {undeployedCount !== "" && (
            <span className="font-semibold text-sky-800 tabular-nums dark:text-sky-300">{undeployedCount}</span>
          )}
        </button>
      )}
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
          <SlidersHorizontal aria-hidden="true" className="size-4" />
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
