import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { outcomeLine, outcomeOf, outcomeSummary } from "@pier/shared/protocol";

import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { BOARD_HASH, BY_WORK, hashForBoard, hashForDoc, hashForDocLinks, hashForTarget, navigateHash } from "../routes.ts";
import {
  arrangeBoard,
  boardLanes,
  holdsTasks,
  type BoardColumn,
  CLOSED_TASKS_FETCHED,
  directionForBoardKey,
  hasBoardCard,
  matchesBoardFilters,
  mergeTasksById,
  OPEN_TASKS_FETCHED,
  resolveBoardKeyTarget,
  stepBoardCard,
  type AssigneeFilterValue,
  type BoardColumnId,
  type BoardFocus,
  type HomeFilterValue,
} from "../tasks/board.ts";
import { columnHolding, foldedTaskCount, isBookmarkColumn, isFixedColumn, layOutBoard } from "../tasks/boardBookmarks.ts";
import { outcomeOptionLabel, outcomeOptions } from "../tasks/outcome.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { BackLink, Icon, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { reportFailure, Select, type SelectOption } from "./kit.tsx";
import {
  messageOf,
  useChannels,
  useDisplayTimeZone,
  useDocs,
  useNow,
  useSession,
  useOutcomeTasks,
  useTasks,
  useTasksUndeployed,
} from "./session.ts";
import { usePane } from "./PaneContext.ts";
import { TaskSidebarContext } from "./TaskLink.tsx";
import { BoardBookmarkStrip, focusBookmark, useBoardBookmarks } from "./BoardBookmarks.tsx";
import { Column } from "./BoardColumn.tsx";
import { BoardIcon } from "./BoardIcon.tsx";
import { BOARD_LANE_WIDTH } from "./boardColumnClasses.ts";
import { BoardHeaderActions } from "./BoardHeaderActions.tsx";
import { BoardViewSwitch } from "./BoardViewSwitch.tsx";
import { ChannelViewHeading, ChannelViewPhoneLine } from "./ChannelViewHeading.tsx";
import { BoardByWork } from "./BoardByWork.tsx";
import { useBoardMedia } from "./useBoardMedia.ts";
import { useLiveWork } from "./useLiveWork.ts";
import { useBoardPaneScroll } from "./useBoardPaneScroll.ts";
import { NewTaskDialog } from "./NewTaskDialog.tsx";
import { usePageIntent } from "./pageIntents.ts";
import { isArchived } from "../agents/archived.ts";

const BOARD_FILTER =
  "max-w-full rounded-md px-1.5 py-1 text-xs font-medium text-ink-600 max-[375px]:gap-1 max-[375px]:px-1 hover:bg-ink-100 max-sm:border-ink-200 max-sm:bg-white sm:border-transparent sm:pl-0 sm:pr-3 dark:text-ink-300 dark:hover:bg-ink-800 dark:max-sm:border-ink-700 dark:max-sm:bg-ink-900";

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

/**
 * Every Task the user may see, by how far it is, or only those whose Home is the channel `home` (T-913). Clicking a
 * card opens the Task in the right sidebar.
 */
export function Board({
  taskRef,
  outcome,
  byWork = false,
  home,
}: {
  readonly taskRef?: string | undefined;
  readonly outcome?: string | undefined;
  readonly byWork?: boolean | undefined;
  readonly home?: `#${string}` | undefined;
}) {
  const { api, me, boardView, taskDrafts } = useSession();
  const queries = useQueryClient();
  const subscribeView = useCallback((notify: () => void) => boardView.subscribe(notify), [boardView]);
  const getViewSnapshot = useCallback(() => boardView.get(), [boardView]);
  const { focus, assignee, home: homeChoice } = useSyncExternalStore(subscribeView, getViewSnapshot);
  // A channel's Board (T-913) shows its Tasks whatever Home the dropdown last chose.
  const homeFilter: HomeFilterValue = home ?? homeChoice;

  const openTaskRef = taskRef?.toUpperCase();
  const { open: hasRightPane, show } = usePane();
  const { sources, open, inbox: inboxResponse, actors: actorsQuery, agents, waiting } = useLiveWork();
  const { runs } = sources;
  const closed = useTasks("closed");
  const channels = useChannels().data?.channels ?? [];
  const hasUnreadTasks = inboxResponse?.board?.has_unread === true;
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  // `c` and the command palette open this dialog rather than one of their own, so the new card is marked (T-425).
  usePageIntent("new-task", () => setCreatingTask(true));
  const newTaskButtonRef = useRef<HTMLButtonElement>(null);

  const markAllTasksRead = async (): Promise<void> => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await api.markAllRead("task");
      await queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      reportFailure("Could not mark Tasks as read", messageOf(error));
    } finally {
      setMarkingAllRead(false);
    }
  };
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const now = useNow(true);
  const actors = actorsQuery.data?.actors ?? [];
  const waitingOnMe = waiting.data?.tasks ?? [];
  const undeployed = useTasksUndeployed();
  const releaseTracked = undeployed.data?.release_tracked === true;
  const undeployedTasks = undeployed.data?.tasks ?? [];
  // One Doc's work (T-593): all of it, whatever the other filters say, read page by page with its closed Tasks.
  const awaitingUndeployed = outcome === undefined && focus === "not_in_build" && undeployed.isEnabled && undeployed.data === undefined;
  const effectiveFocus: BoardFocus =
    focus === "not_in_build" && !awaitingUndeployed && !releaseTracked ? "all" : focus;
  const outcomeTasks = useOutcomeTasks(outcome ?? "", outcome !== undefined);
  const onlyMine = outcome === undefined && effectiveFocus === "waiting_on_me";
  const onlyNotInBuild = outcome === undefined && effectiveFocus === "not_in_build";
  const failure = open.error ?? closed.error ?? (onlyNotInBuild ? undeployed.error : null) ?? (outcome === undefined ? null : outcomeTasks.error);

  const everyOpenTask = sources.open;
  const allOpenTasks = useMemo(
    () => (home === undefined ? everyOpenTask : everyOpenTask.filter((task) => task.home?.target === home)),
    [everyOpenTask, home],
  );
  const docTitles = useDocs().data?.docs;
  const outcomeChoices = useMemo<readonly SelectOption<string>[]>(() => {
    const titles = new Map((docTitles ?? []).map((doc) => [doc.ref, doc.title]));
    const options = outcomeOptions(allOpenTasks, me.handle);
    const list: SelectOption<string>[] = [
      { value: "all", label: "All work", icon: <Icon name="docs" className="size-3.5 max-[375px]:hidden" /> },
      // One row per piece of work, where the ball is (D-166 ③).
      ...(options.length > 0 || byWork ? [{ value: BY_WORK, label: "By work", icon: <Icon name="toc" className="size-3.5 max-[375px]:hidden" /> }] : []),
      ...options.map((option) => ({ value: option.doc, label: outcomeOptionLabel(option, titles.get(option.doc)) })),
    ];
    if (outcome !== undefined && !options.some((option) => option.doc === outcome)) {
      const title = titles.get(outcome);
      list.push({ value: outcome, label: title === undefined ? outcome : `${outcome} ${title}` });
    }
    return list;
  }, [allOpenTasks, docTitles, me.handle, outcome, byWork]);
  const outcomeProgress = useMemo(
    () => (outcome === undefined || outcomeTasks.data === undefined ? undefined : outcomeSummary(outcomeTasks.data.tasks, me.handle, outcomeTasks.data.truncated === true)),
    [outcome, outcomeTasks.data, me.handle],
  );
  const byWorkSources = useMemo(() => (home === undefined ? sources : { ...sources, open: allOpenTasks }), [home, sources, allOpenTasks]);
  const chooseOutcome = (next: string): void => navigateHash(hashForBoard(openTaskRef, next === "all" ? undefined : next, home));

  const assigneeOptions = useMemo<readonly SelectOption<AssigneeFilterValue>[]>(() => {
    const seen = new Set<string>([me.handle]);
    const list: SelectOption<AssigneeFilterValue>[] = [
      { value: "all", label: "All assignees", icon: <BoardIcon name="person" className="size-3.5 max-[375px]:hidden" /> },
      { value: `@${me.handle}`, label: `@${me.handle} (me)` },
      { value: "none", label: "Nobody's" },
    ];
    for (const actor of actors) {
      // An archived agent is an option only for the Tasks it had, added below.
      if (seen.has(actor.handle) || isArchived(actor)) continue;
      seen.add(actor.handle);
      list.push({
        value: `@${actor.handle}`,
        label: `@${actor.handle}${actor.kind === "agent" ? " (agent)" : ""}`,
      });
    }
    for (const task of [...allOpenTasks, ...(closed.data?.tasks ?? []), ...undeployedTasks]) {
      if (task.assignee !== null && !seen.has(task.assignee)) {
        seen.add(task.assignee);
        list.push({ value: `@${task.assignee}`, label: `@${task.assignee}` });
      }
    }
    return list;
  }, [actors, allOpenTasks, closed.data?.tasks, undeployedTasks, me.handle]);

  const homeOptions = useMemo<readonly SelectOption<HomeFilterValue>[]>(() => {
    const seen = new Set<string>();
    const list: SelectOption<HomeFilterValue>[] = [{ value: "all", label: "All Homes", icon: <Icon name="hash" className="size-3.5 max-[375px]:hidden" /> }];
    for (const channel of channels) {
      if (channel.target.startsWith("#") && !seen.has(channel.target)) {
        seen.add(channel.target);
        list.push({ value: channel.target as `#${string}`, label: channel.target });
      }
    }
    for (const task of [...allOpenTasks, ...(closed.data?.tasks ?? []), ...undeployedTasks]) {
      const target = task.home?.target;
      if (target !== undefined && target.startsWith("#") && !seen.has(target)) {
        seen.add(target);
        list.push({ value: target as `#${string}`, label: target });
      }
    }
    list.push({ value: "none", label: "Everyone (no Home)" });
    return list;
  }, [channels, allOpenTasks, closed.data?.tasks, undeployedTasks]);

  const columns = useMemo(() => {
    if (open.data === undefined || closed.data === undefined || awaitingUndeployed) return undefined;
    if (outcome !== undefined) {
      if (outcomeTasks.data === undefined) return undefined;
      const ofIt = (task: { readonly labels: Readonly<Record<string, string>> }) => outcomeOf(task.labels) === outcome;
      // On a channel's Board (T-913) only the Doc's Tasks whose Home is the channel.
      const itsTasks = home === undefined ? outcomeTasks.data.tasks : outcomeTasks.data.tasks.filter((task) => task.home?.target === home);
      const closedOfIt = itsTasks.filter((task) => task.status === "done" || task.status === "canceled");
      const openOfIt = itsTasks.filter((task) => task.status !== "done" && task.status !== "canceled");
      // The Board's own open list first, as live as it is; then any of the Doc's it did not reach.
      return arrangeBoard({ ...sources, open: mergeTasksById(allOpenTasks.filter(ofIt), openOfIt), closed: closedOfIt });
    }
    const filters = { assignee, home: homeFilter };
    const sourceOpen = (onlyNotInBuild ? [] : onlyMine ? waitingOnMe : allOpenTasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    const sourceClosed = (onlyMine ? [] : onlyNotInBuild ? undeployedTasks : closed.data.tasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    return arrangeBoard({ ...sources, open: sourceOpen, closed: sourceClosed });
  }, [open.data, sources, allOpenTasks, closed.data, awaitingUndeployed, onlyMine, onlyNotInBuild, waitingOnMe, undeployedTasks, assignee, homeFilter, home, outcome, outcomeTasks.data]);

  // On short landscape screens each list needs the whole height to show even one complete row.
  const stack = useBoardMedia("(min-height: 32rem)");
  // One Doc's work shows every column it has: nothing folds there, and the folding kept for All work is left alone.
  const bookmarks = useBoardBookmarks({ actorId: me.id, escapable: outcome === undefined && !byWork && effectiveFocus === "all" && !hasRightPane });
  const { wide, out, reveal } = bookmarks;
  const layout = useMemo(
    () =>
      columns === undefined
        ? undefined
        : outcome === undefined
          ? layOutBoard(columns, effectiveFocus, { wide, out })
          : // One Doc's work shows whole: every column that has some of it, Backlog and Closed included.
            { columns: columns.filter(holdsTasks), bookmarks: [] },
    [columns, effectiveFocus, wide, out, outcome],
  );
  // By work has rows, not cards: the keys that step between cards are left to the page.
  const displayedColumns = useMemo(() => (byWork ? undefined : layout && boardLanes(layout.columns, stack)), [byWork, layout, stack]);
  const backlog = columns?.find((column) => column.id === "backlog")?.cards;
  // The open Task's column shows, found where the Board put it; once per Task and column, so folding it by hand sticks.
  const openHolding = columns === undefined || openTaskRef === undefined ? undefined : columnHolding(columns, openTaskRef);
  const revealedFor = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const key = effectiveFocus !== "all" || openHolding === undefined ? undefined : `${openTaskRef}:${openHolding}`;
    if (key === revealedFor.current) return;
    revealedFor.current = key;
    if (key !== undefined && openHolding !== undefined && isBookmarkColumn(openHolding)) reveal(openHolding, false);
  }, [effectiveFocus, openTaskRef, openHolding, reveal]);
  // A Task just made shows where it landed.
  const [made, setMade] = useState<string>();
  const madeHolding = columns === undefined || made === undefined ? undefined : columnHolding(columns, made);
  useLayoutEffect(() => {
    if (madeHolding === undefined) return;
    setMade(undefined);
    if (effectiveFocus === "all" && isBookmarkColumn(madeHolding)) reveal(madeHolding, true);
  }, [madeHolding, effectiveFocus, reveal]);

  const primaryPaneRef = useRef<HTMLDivElement>(null);
  const boardScroller = useRef<HTMLDivElement>(null);
  const columnScrollers = useRef(new Map<BoardColumnId, HTMLUListElement>());
  const cardElements = useRef(new Map<string, HTMLAnchorElement>());
  const wasShown = useRef(false);

  const restoreScrollPositions = useCallback(() => {
    const scroller = boardScroller.current;
    if (scroller === null || scroller.clientHeight === 0) return;
    scroller.scrollLeft = boardView.getHorizontalScroll();
    for (const [columnId, list] of columnScrollers.current) {
      list.scrollTop = boardView.getColumnScroll(columnId);
    }
  }, [boardView]);

  // Restores saved horizontal and per-column scroll positions on mount and when returning from a full-screen mobile sidebar.
  useLayoutEffect(() => {
    const scroller = boardScroller.current;
    if (scroller === null) return;
    if (scroller.clientHeight > 0 && !wasShown.current) {
      wasShown.current = true;
      restoreScrollPositions();
    } else if (scroller.clientHeight === 0) {
      wasShown.current = false;
    }
  }, [columns !== undefined, hasRightPane, restoreScrollPositions]);

  useEffect(() => {
    const scroller = boardScroller.current;
    if (scroller === null) return;
    const observer = new ResizeObserver(() => {
      if (scroller.clientHeight === 0) {
        wasShown.current = false;
        return;
      }
      if (!wasShown.current) {
        wasShown.current = true;
        restoreScrollPositions();
      }
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [columns !== undefined, restoreScrollPositions]);

  const registerColumnList = useCallback(
    (columnId: BoardColumnId, element: HTMLUListElement | null) => {
      if (element === null) {
        columnScrollers.current.delete(columnId);
      } else {
        columnScrollers.current.set(columnId, element);
        if (element.clientHeight > 0) {
          const saved = boardView.getColumnScroll(columnId);
          if (saved > 0 && element.scrollTop === 0) element.scrollTop = saved;
        }
      }
    },
    [boardView],
  );

  const onColumnScroll = useCallback(
    (columnId: BoardColumnId, element: HTMLUListElement) => {
      if (element.clientHeight > 0) boardView.setColumnScroll(columnId, element.scrollTop);
    },
    [boardView],
  );

  const registerCard = useCallback((ref: string, element: HTMLAnchorElement | null) => {
    const key = ref.toUpperCase();
    if (element === null) cardElements.current.delete(key);
    else cardElements.current.set(key, element);
  }, []);

  /** False when the card is not on screen. */
  const focusCard = useCallback((ref: string | undefined): boolean => {
    const scroller = boardScroller.current;
    const card = ref === undefined ? undefined : cardElements.current.get(ref.toUpperCase());
    if (scroller === null || scroller.clientHeight === 0 || card === undefined) return false;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }, []);

  const lastScrollLeft = useCallback(() => boardView.getHorizontalScroll(), [boardView]);
  // Ready once the open Task's card is drawn: a column shown for it comes a render after the columns.
  const paneCardShown = openTaskRef === undefined || (displayedColumns !== undefined && hasBoardCard(displayedColumns, openTaskRef));
  useBoardPaneScroll({ scroller: boardScroller, cards: cardElements, openTaskRef, ready: displayedColumns !== undefined && paneCardShown, lastScrollLeft });

  const openCardFromClick = useCallback((ref: string, opener?: HTMLElement | null) => {
    show(hashForTarget(ref), opener ?? cardElements.current.get(ref));
  }, [show]);

  const openCardReply = useCallback(
    (ref: string, choice: TaskReplyChoice | undefined, request: string | null) => {
      taskDrafts.chooseDecision(ref, choice, request);
      openCardFromClick(ref);
    },
    [taskDrafts, openCardFromClick],
  );

  const previous = useRef(openTaskRef);
  useLayoutEffect(() => {
    const ref = previous.current;
    previous.current = openTaskRef;
    if (!hasRightPane && ref && !focusCard(ref) && columns) focusBookmark(columnHolding(columns, ref));
  }, [openTaskRef, hasRightPane, columns, focusCard]);

  // Window-level `h`/`j`/`k`/`l` and arrow-key cruising across visible Task cards and columns.
  useEffect(() => {
    if (displayedColumns === undefined) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isImeComposing(event)) return;
      const direction = directionForBoardKey(event.key);
      if (direction === undefined) return;
      const isArrowKey = event.key.startsWith("Arrow");
      if (isArrowKey && event.shiftKey) return;

      const primaryPane = primaryPaneRef.current;
      if (primaryPane === null || primaryPane.clientHeight === 0) return;
      if (document.querySelector(OPEN_BLOCKING_LAYER_SELECTOR) !== null) return;

      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (isEditableTarget(target instanceof HTMLElement ? target : target)) return;

      if (target instanceof Element && target.closest("[data-side-pane], [data-kept-chat]")) {
        // Leave keyboard navigation to the focused panel or chat.
        return;
      }
      if (isArrowKey) {
        const isEntryLink = target instanceof Element && target.getAttribute("href") === BOARD_HASH;
        if (
          target !== null &&
          target !== document.body &&
          target !== document.documentElement &&
          !isEntryLink &&
          !(target instanceof Node && primaryPane.contains(target))
        ) {
          return;
        }
      }

      const activeCard =
        document.activeElement instanceof Element ? document.activeElement.closest("[data-task-card]") : null;
      const focusedCardRef = activeCard?.getAttribute("data-task-card") ?? undefined;

      let nextRef: string | undefined;
      if (focusedCardRef !== undefined) {
        nextRef = resolveBoardKeyTarget(displayedColumns, focusedCardRef, direction);
        if (nextRef === undefined) {
          if (isArrowKey) event.preventDefault();
          return;
        }
      } else if (openTaskRef !== undefined && hasBoardCard(displayedColumns, openTaskRef)) {
        nextRef = stepBoardCard(displayedColumns, openTaskRef, direction) ?? openTaskRef;
      } else {
        nextRef = resolveBoardKeyTarget(displayedColumns, undefined, direction);
      }
      if (nextRef === undefined) return;

      event.preventDefault();
      focusCard(nextRef);
      if (hasRightPane && nextRef.toUpperCase() !== openTaskRef) {
        openCardFromClick(nextRef);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [displayedColumns, focusCard, openTaskRef, hasRightPane, openCardFromClick]);

  // Leaving the channel keeps the rest of what the Board shows: an open Task, By work or one Doc's work.
  const allChannelsHref = hashForBoard(openTaskRef, byWork ? BY_WORK : outcome);
  const hasDropdownFilters = outcome === undefined && !byWork && (assignee !== "all" || (home === undefined && homeChoice !== "all"));
  const closedNote = onlyNotInBuild
    ? undeployed.data?.truncated === true ? `Only the ${OPEN_TASKS_FETCHED} newest matching Tasks are shown.` : undefined
    : outcome !== undefined ? undefined
    : closed.data?.truncated === true ? `Only the ${CLOSED_TASKS_FETCHED} newest closed Tasks are shown.` : undefined;
  const folded = layout === undefined ? 0 : foldedTaskCount(layout, out);
  const emptyBoard =
    folded > 0
      ? `Nothing here needs attention. ${folded === 1 ? "1 Task is" : `${folded} Tasks are`} in the folded columns above.`
      : outcome !== undefined ? `No Task is labelled outcome=${outcome}.`
      : hasDropdownFilters ? "No Task matches these filters."
      : home !== undefined ? `No Task has ${home} as its Home.` : "No Tasks yet.";
  // The fixed columns stay on a wide Board, so when all of them are clear the reason is said above them.
  const quietBoardNote =
    layout !== undefined &&
    layout.bookmarks.length > 0 &&
    layout.columns.every((column) => column.cards.length === 0) &&
    (folded > 0 || hasDropdownFilters);
  const strip = !byWork && layout !== undefined && layout.bookmarks.length > 0 && (
    <BoardBookmarkStrip bookmarks={layout.bookmarks} out={out} closedNote={closedNote} onToggle={bookmarks.toggle} />
  );

  const renderColumn = (column: BoardColumn, stacked: boolean) => {
    const { id } = column;
    const tabbed = wide && outcome === undefined && effectiveFocus === "all";
    const fold = tabbed && isBookmarkColumn(id) ? () => bookmarks.toggle(id) : undefined;
    return (
      <Column
        key={column.id}
        column={column}
        singleColumn={layout?.columns.length === 1 && layout.bookmarks.length === 0}
        stacked={stacked}
        keepPlace={tabbed && isFixedColumn(id)}
        onFold={fold}
        me={me}
        agents={agents}
        runs={runs}
        now={now}
        displayTimeZone={displayTimeZone}
        selectedTaskRef={openTaskRef}
        note={column.id === "closed" ? closedNote : undefined}
        onRegisterList={registerColumnList}
        onColumnScroll={onColumnScroll}
        onRegisterCard={registerCard}
        onSelectCard={openCardFromClick}
        onOpenReply={openCardReply}
      />
    );
  };

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div ref={primaryPaneRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-ink-50 dark:bg-ink-950">
          <header className="shrink-0 border-ink-200 bg-white max-sm:border-b dark:border-ink-800 dark:bg-ink-900">
            <div className="flex min-h-11 flex-wrap items-center gap-x-2 px-3 max-[360px]:gap-x-1 max-[360px]:px-2 sm:px-4">
              <BackLink />
              {home === undefined ? <BoardViewSwitch current="board" /> : <ChannelViewHeading channel={home} current="board" allHref={allChannelsHref} />}
              <BoardHeaderActions
                focus={outcome === undefined && !byWork ? effectiveFocus : "all"}
                waitingCount={waitingOnMe.filter((task) => task.waiting_later_until == null).length}
                undeployedCount={
                  undeployedTasks.length > 0 ? `${undeployedTasks.length}${undeployed.data?.truncated === true ? "+" : ""}` : ""
                }
                releaseTracked={releaseTracked}
                hasUnreadTasks={hasUnreadTasks}
                markingAllRead={markingAllRead}
                onMarkAllRead={() => void markAllTasksRead()}
                onFocus={(next) => {
                  boardView.update({ focus: next });
                  if (outcome !== undefined || byWork) chooseOutcome("all");
                }}
                onNewTask={() => setCreatingTask(true)}
                newTaskButtonRef={newTaskButtonRef}
              />
            </div>
            {home !== undefined && <ChannelViewPhoneLine channel={home} current="board" allHref={allChannelsHref} inHeader />}
            <div className="flex flex-wrap items-center gap-1.5 px-3 max-[360px]:px-2 max-sm:pb-2 sm:border-t sm:border-ink-200 sm:bg-ink-50 sm:px-4 sm:pt-2 dark:sm:border-ink-800 dark:sm:bg-ink-950">
              <div className="flex min-w-0 items-center gap-1.5 max-sm:flex-1 sm:max-w-full">
                {outcomeChoices.length > 1 && (
                  <Select
                    label="Show one Doc's work"
                    compactLabel={outcome ?? (byWork ? "By work" : undefined)}
                    value={outcome ?? (byWork ? BY_WORK : "all")}
                    options={outcomeChoices}
                    onChange={chooseOutcome}
                    indicator="chevronDown"
                    className={BOARD_FILTER}
                  />
                )}
                {outcome === undefined && !byWork && (
                  <>
                    <Select
                      label="Filter Tasks by assignee"
                      value={assignee}
                      options={assigneeOptions}
                      onChange={(next) => boardView.update({ assignee: next })}
                      indicator="chevronDown"
                      className={BOARD_FILTER}
                    />
                    {home === undefined && (
                      <Select
                        label="Filter Tasks by Home channel"
                        value={homeChoice}
                        options={homeOptions}
                        onChange={(next) => boardView.update({ home: next })}
                        indicator="chevronDown"
                        className={BOARD_FILTER}
                      />
                    )}
                  </>
                )}
                {outcome === undefined && !byWork && effectiveFocus === "all" && !wide && backlog !== undefined && backlog.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={out.has("backlog")}
                    onClick={() => bookmarks.toggle("backlog")}
                    className={`${QUIET_BUTTON} ml-auto shrink-0 gap-0.5 px-1 text-xs tabular-nums max-[375px]:px-0.5`}
                  >
                    <Icon name={out.has("backlog") ? "chevronDown" : "next"} className="size-3.5" /> Backlog {backlog.length}
                  </button>
                )}
                {hasDropdownFilters && (
                  <button
                    type="button"
                    className={`${QUIET_BUTTON} shrink-0 text-xs`}
                    onClick={() => boardView.update({ assignee: "all", home: "all" })}
                  >
                    Reset
                  </button>
                )}
              </div>
              {strip}
            </div>
            {outcome !== undefined && (
              <div data-board-outcome={outcome} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 pb-2 text-xs text-ink-600 sm:px-4 dark:text-ink-300">
                <span className="text-sm text-ink-800 dark:text-ink-100">{outcomeProgress === undefined ? "Loading…" : outcomeLine(outcomeProgress)}</span>
                <a href={hashForDoc(outcome)} className="underline underline-offset-2">Open {outcome}</a>
                <a href={hashForDocLinks(outcome)} className="underline underline-offset-2">Map</a>
                <button type="button" className="underline underline-offset-2" onClick={() => chooseOutcome("all")}>Show all work</button>
              </div>
            )}
            {open.data?.truncated === true && (
              <p className="px-3 pb-2 text-xs text-ink-500 sm:px-4">Only the {open.data.tasks.length} newest open Tasks are shown.</p>
            )}
          </header>
          <NewTaskDialog
            open={creatingTask}
            onClose={() => setCreatingTask(false)}
            onCreated={setMade}
            finalFocus={newTaskButtonRef}
          />
          {byWork && open.data !== undefined ? (
            <BoardByWork
              sources={byWorkSources}
              home={home}
              now={now}
              zone={displayTimeZone}
              docs={docTitles}
              onWaitingOnMe={() => {
                boardView.update({ focus: "waiting_on_me" });
                chooseOutcome("all");
              }}
              onAllWork={() => {
                boardView.update({ focus: "all" });
                chooseOutcome("all");
              }}
            />
          ) : layout !== undefined && closed.data !== undefined ? (
            <TaskSidebarContext value={openCardFromClick}>
              <div className="flex min-h-0 flex-1 flex-col">
                {quietBoardNote && <p className="shrink-0 px-3 pt-2.5 text-sm text-ink-500 sm:px-4 dark:text-ink-300">{emptyBoard}</p>}
                <div
                  data-board-scroller
                  ref={boardScroller}
                  onScroll={(event) => {
                    if (event.currentTarget.clientHeight > 0) {
                      boardView.setHorizontalScroll(event.currentTarget.scrollLeft);
                    }
                  }}
                  className="flex min-h-0 min-w-0 flex-1 snap-x items-start gap-3 overflow-x-auto px-3 pt-2.5 pb-4 [scroll-padding:0.75rem] max-sm:snap-mandatory sm:gap-3.5 sm:px-4 sm:[scroll-padding:1rem] lg:snap-none"
                >
                  {displayedColumns?.map(({ top, bottom }) => {
                    if (!stack || (top.id !== "running" && top.id !== "unattended")) return renderColumn(top, false);
                    return (
                      <div key="work" className={`flex h-full shrink-0 snap-start flex-col gap-4 lg:grow ${BOARD_LANE_WIDTH}`}>
                        {renderColumn(top, true)}
                        {bottom && renderColumn(bottom, true)}
                      </div>
                    );
                  })}
                  {layout.columns.length === 0 && <p className="m-auto max-w-sm text-center text-sm text-ink-500">{emptyBoard}</p>}
                </div>
              </div>
            </TaskSidebarContext>
          ) : failure === null ? (
            <p className="m-auto text-sm text-ink-500">Loading…</p>
          ) : (
            <div className="m-auto flex flex-col items-center gap-3 p-4 text-center">
              <p role="alert" className="text-sm text-red-700 dark:text-red-400">
                {messageOf(failure)}
              </p>
              <button
                type="button"
                className={PRIMARY_BUTTON}
                onClick={() =>
                  void Promise.all([
                    open.refetch(),
                    closed.refetch(),
                    ...(onlyNotInBuild ? [undeployed.refetch()] : []),
                    ...(outcome === undefined ? [] : [outcomeTasks.refetch()]),
                  ])
                }
              >
                Try again
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
