import { SlidersHorizontal } from "lucide-react";
import type { Ref } from "react";
import { COLLAB_HASH, navigateHash } from "../routes.ts";
import type { BoardFocus } from "../tasks/board.ts";
import { Icon, PRIMARY_BUTTON, PRESSED_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { MoreMenu, type MenuAction } from "./kit.tsx";

/**
 * Mark all read and Collab share the More menu on every screen. On phones the two focus filters share
 * one place in the header and the other filter moves to the menu.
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
    menu.push({ label: `Waiting on me${waitingCount > 0 ? ` (${waitingCount})` : ""}`, onSelect: () => onFocus("waiting_on_me") });
  } else if (phone && releaseTracked) {
    menu.push({
      label: `Not listed in this build${undeployedCount === "" ? "" : ` (${undeployedCount})`}`,
      onSelect: () => onFocus("not_in_build"),
    });
  }

  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 max-[380px]:gap-0.5 max-sm:min-h-11 max-sm:flex-nowrap">
      {releaseTracked && (
        <button
          type="button"
          aria-pressed={onlyNotInBuild}
          title="Done Tasks with merged pull requests not listed in this server build"
          onClick={() => onFocus(onlyNotInBuild ? "all" : "not_in_build")}
          className={`${onlyNotInBuild ? PRESSED_BUTTON : `${QUIET_BUTTON} max-sm:hidden`} ${PHONE_TARGET}`}
        >
          Not in build
          {undeployedCount !== "" && (
            <span className="font-semibold text-sky-800 tabular-nums dark:text-sky-300">{undeployedCount}</span>
          )}
        </button>
      )}
      <button
        type="button"
        aria-pressed={onlyMine}
        onClick={() => onFocus(onlyMine ? "all" : "waiting_on_me")}
        className={`rounded-md ${onlyMine ? PRESSED_BUTTON : QUIET_BUTTON} ${!onlyMine && waitingCount > 0 ? "bg-signal-50/60 text-signal-700 dark:bg-signal-950/40 dark:text-signal-300" : "text-ink-900 dark:text-ink-100"} ${onlyNotInBuild ? "max-sm:hidden" : ""} ${PHONE_TARGET}`}
      >
        <span className="max-[410px]:hidden">Waiting on me</span>
        <span className="min-[410px]:hidden" title="Waiting on me">For me</span>
        {waitingCount > 0 && (
          <span className="inline-flex min-w-4 items-center justify-center rounded bg-signal-700 px-1 text-center dark:bg-signal-300 dark:text-ink-950 text-[11px] leading-4 font-semibold text-white tabular-nums">
            {waitingCount}
          </span>
        )}
      </button>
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
      <button ref={newTaskButtonRef} type="button" onClick={onNewTask} title="New Task" className={`${PRIMARY_BUTTON} rounded-md font-semibold ${PHONE_TARGET}`}>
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
