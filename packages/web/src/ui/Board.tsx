import type { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import {
  MAX_TASK_TITLE_LENGTH,
  type ActorDto,
  type ChannelsResponse,
  type MeResponse,
  type MessageDto,
  type RunDto,
} from "@pier/shared/protocol";

import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { BOARD_HASH, COLLAB_HASH, hashForBoard, navigateHash } from "../routes.ts";
import {
  arrangeBoard,
  buildCreateTaskBody,
  CLOSED_TASKS_FETCHED,
  directionForBoardKey,
  hasBoardCard,
  matchesBoardFilters,
  mergeTasksById,
  newTaskAssigneeOptions,
  newTaskHomeOptions,
  OPEN_TASKS_FETCHED,
  resolveBoardKeyTarget,
  resolveNewTaskChoice,
  stepBoardCard,
  visibleBoardColumns,
  type AssigneeFilterValue,
  type BoardColumn,
  type BoardColumnId,
  type BoardFocus,
  type HomeFilterValue,
} from "../tasks/board.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import {
  ALERT,
  BackLink,
  FIELD,
  HEADER,
  Icon,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
} from "./bits.tsx";
import { ModalDialog, reportFailure, Select, type SelectOption } from "./kit.tsx";
import { LazyMessageTracePaneSlot, LazyTaskPaneSlot } from "./LazyPanels.tsx";
import type { MessageTraceTarget } from "./MessageTracePane.tsx";
import {
  messageOf,
  useActors,
  useChannels,
  useDisplayTimeZone,
  useInbox,
  useNow,
  useRuns,
  useSession,
  useTasks,
  useTasksUndeployed,
  useTasksWaitingOnMe,
  useWakes,
} from "./session.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { TaskSidebarContext } from "./TaskLink.tsx";
import { Card } from "./BoardCard.tsx";
import { useBoardPaneScroll } from "./useBoardPaneScroll.ts";
import { boardColumnClasses, boardColumnLayout } from "./boardColumnClasses.ts";
import { isArchived } from "../agents/archived.ts";

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

/** Each column's color, as a dot by its title. */
const COLUMN_DOT: Record<BoardColumn["id"], string> = {
  backlog: "border border-dashed border-ink-400",
  todo: "border-[1.5px] border-ink-400",
  in_progress: "bg-sky-600",
  back_later: "border-[1.5px] border-sky-600",
  waiting: "bg-amber-500",
  closed: "bg-emerald-500",
};

function Column({
  column,
  singleColumn,
  me,
  agents,
  runs,
  now,
  displayTimeZone,
  selectedTaskRef,
  note,
  onRegisterList,
  onColumnScroll,
  onRegisterCard,
  onSelectCard,
  onOpenReply,
}: {
  readonly column: BoardColumn;
  readonly singleColumn: boolean;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string>;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selectedTaskRef: string | undefined;
  readonly note?: string | undefined;
  onRegisterList(columnId: BoardColumnId, element: HTMLUListElement | null): void;
  onColumnScroll(columnId: BoardColumnId, element: HTMLUListElement): void;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  onOpenReply(ref: string, choice: TaskReplyChoice, request: string | null): void;
}) {
  const titleId = `board-column-${column.id}`;
  const layout = boardColumnLayout({ id: column.id, singleColumn, empty: column.cards.length === 0, hasNote: note !== undefined });
  const classes = boardColumnClasses(layout);
  return (
    <section
      aria-labelledby={titleId}
      className={`flex max-h-full shrink-0 snap-start flex-col rounded-xl bg-ink-100/70 dark:bg-ink-950/60 ${classes.section}`}
    >
      <h2 id={titleId} className={`flex items-center gap-2 pt-3 text-[13px] font-medium text-ink-700 dark:text-ink-300 ${classes.heading}`}>
        <span aria-hidden="true" className={`size-2.5 shrink-0 rounded-full ${COLUMN_DOT[column.id]}`} />
        <span className={classes.title}>{column.title}</span>
        <span className="font-normal text-ink-400 tabular-nums">{column.cards.length}</span>
      </h2>
      <ul
        ref={(element) => onRegisterList(column.id, element)}
        onScroll={(event) => onColumnScroll(column.id, event.currentTarget)}
        className={`min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-2 ${classes.list}`}
      >
        {column.cards.map((card) => (
          <Card
            key={card.task.id}
            card={card}
            compact={layout === "compact"}
            me={me}
            agents={agents}
            runs={runs}
            now={now}
            displayTimeZone={displayTimeZone}
            selected={selectedTaskRef === card.task.ref}
            onRegisterCard={onRegisterCard}
            onSelectCard={onSelectCard}
            onOpenReply={onOpenReply}
          />
        ))}
        {column.cards.length === 0 && (
          <li className="rounded-lg border border-dashed border-ink-200 py-6 text-center text-xs text-ink-400 dark:border-ink-800">
            Nothing here
          </li>
        )}
      </ul>
      {note !== undefined && <p className="px-3 pb-2.5 text-xs text-ink-400">{note}</p>}
    </section>
  );
}

/** A Task is made with a title and, if wanted, someone to have it and a Home channel that scopes who sees it. */
function NewTaskDialog({
  open,
  onClose,
  finalFocus,
  actors,
  channels,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly finalFocus: Dialog.Popup.Props["finalFocus"];
  readonly actors: readonly ActorDto[];
  readonly channels: ChannelsResponse["channels"];
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingRefocusTitleRef = useRef(false);
  const [title, setTitle] = useState("");
  const [assignee, setAssignee] = useState<string | null>(null);
  const [home, setHome] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string>();

  useLayoutEffect(() => {
    if (!adding && pendingRefocusTitleRef.current) {
      pendingRefocusTitleRef.current = false;
      titleInputRef.current?.focus({ preventScroll: true });
    }
  }, [adding]);

  const assigneeChoices = useMemo(() => newTaskAssigneeOptions(actors), [actors]);
  const homeChoices = useMemo(() => newTaskHomeOptions(channels), [channels]);
  const effectiveAssignee = resolveNewTaskChoice(assignee, assigneeChoices);
  const effectiveHome = resolveNewTaskChoice(home, homeChoices);
  const requestBody = buildCreateTaskBody({
    title,
    assignee: effectiveAssignee,
    home: effectiveHome,
  });

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (requestBody === undefined || adding) return;
    setAdding(true);
    setProblem(undefined);
    try {
      await api.createTask(requestBody);
      setTitle("");
      onClose();
      void queries.invalidateQueries({ queryKey: ["tasks"] });
    } catch (error) {
      pendingRefocusTitleRef.current = true;
      setProblem(`Not added: ${messageOf(error)}`);
    } finally {
      setAdding(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={() => {
        if (!adding) {
          setProblem(undefined);
          onClose();
        }
      }}
      initialFocus={titleInputRef}
      finalFocus={finalFocus}
      title="New Task"
    >
      <form onSubmit={(event) => void add(event)} className="space-y-3.5 px-4 py-4">
        <div className="space-y-1.5">
          <label htmlFor="new-task-title" className="block text-xs font-medium text-ink-600 dark:text-ink-400">
            Title
          </label>
          <input
            ref={titleInputRef}
            id="new-task-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposing(event.nativeEvent)) {
                event.preventDefault();
              }
            }}
            maxLength={MAX_TASK_TITLE_LENGTH}
            placeholder="What is to be done"
            aria-label="Title of the new Task"
            readOnly={adding}
            className={`${FIELD} block w-full read-only:opacity-60`}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <span className="block text-xs font-medium text-ink-600 dark:text-ink-400">Assignee</span>
            <Select
              label="Who the new Task is for"
              value={effectiveAssignee}
              options={assigneeChoices}
              onChange={setAssignee}
              disabled={adding}
              className={`${FIELD} w-full`}
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <span className="block text-xs font-medium text-ink-600 dark:text-ink-400">Home channel</span>
            <Select
              label="Home channel of the new Task"
              value={effectiveHome}
              options={homeChoices}
              onChange={setHome}
              disabled={adding}
              className={`${FIELD} w-full`}
            />
          </div>
        </div>
        {problem !== undefined && (
          <p role="alert" className={ALERT}>
            {problem}
          </p>
        )}
        <div className="flex justify-end pt-0.5">
          <button type="submit" className={PRIMARY_BUTTON} disabled={requestBody === undefined || adding}>
            {adding ? "Adding…" : "Add Task"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

/** Every Task the user may see, by how far it is. Clicking a card opens the Task in the right sidebar. */
export function Board({ taskRef }: { readonly taskRef?: string | undefined }) {
  const { api, me, boardView, taskDrafts } = useSession();
  const queries = useQueryClient();
  const subscribeView = useCallback((notify: () => void) => boardView.subscribe(notify), [boardView]);
  const getViewSnapshot = useCallback(() => boardView.get(), [boardView]);
  const { focus, assignee, home } = useSyncExternalStore(subscribeView, getViewSnapshot);

  const openTaskRef = taskRef?.toUpperCase();
  const [debugTarget, setDebugTarget] = useState<MessageTraceTarget | undefined>();
  const [prevOpenTaskRef, setPrevOpenTaskRef] = useState(openTaskRef);
  if (openTaskRef !== prevOpenTaskRef) {
    setPrevOpenTaskRef(openTaskRef);
    if (openTaskRef !== undefined && debugTarget !== undefined) setDebugTarget(undefined);
  }

  const hasRightPane = openTaskRef !== undefined || debugTarget !== undefined;
  const [maximized, setMaximized] = useState(false);
  if (!hasRightPane && maximized) setMaximized(false);

  const open = useTasks("open");
  const closed = useTasks("closed");
  const channels = useChannels().data?.channels ?? [];
  const inboxResponse = useInbox().data;
  const inbox = inboxResponse?.entries ?? [];
  const hasUnreadTasks = inboxResponse?.board?.has_unread === true;
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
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
  const runsQuery = useRuns();
  const runs = runsQuery.isError ? undefined : runsQuery.data?.runs;
  const queued = runsQuery.isError ? undefined : runsQuery.data?.queued;
  const wakesQuery = useWakes();
  const wakes = wakesQuery.isError ? undefined : wakesQuery.data?.wakes;
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const hasTimedState =
    (runs?.some((run) => run.status !== "idle" && run.last_activity_at != null) ?? false) ||
    (wakes?.some((wake) => wake.conversation.kind === "task") ?? false);
  const now = useNow(hasTimedState);
  const actorsQuery = useActors();
  const actors = actorsQuery.data?.actors ?? [];
  const agents = useMemo(() => new Set(actors.filter((actor) => actor.kind === "agent").map((actor) => actor.handle)), [actors]);
  const knownAgents = actorsQuery.isError || actorsQuery.data === undefined ? undefined : agents;
  // What waits for the user's answer or approval, however old: the open list holds only the newest.
  const waitingOnMe = useTasksWaitingOnMe().data?.tasks ?? [];
  const undeployed = useTasksUndeployed();
  const releaseTracked = undeployed.data?.release_tracked === true;
  const undeployedTasks = undeployed.data?.tasks ?? [];
  const awaitingUndeployed = focus === "not_in_build" && undeployed.isEnabled && undeployed.data === undefined;
  const effectiveFocus: BoardFocus =
    focus === "not_in_build" && !awaitingUndeployed && !releaseTracked ? "all" : focus;
  const onlyMine = effectiveFocus === "waiting_on_me";
  const onlyNotInBuild = effectiveFocus === "not_in_build";
  const failure = open.error ?? closed.error ?? (onlyNotInBuild ? undeployed.error : null);

  const allOpenTasks = useMemo(
    () => (open.data === undefined ? undefined : mergeTasksById(open.data.tasks, waitingOnMe)),
    [open.data, waitingOnMe],
  );

  const assigneeOptions = useMemo<readonly SelectOption<AssigneeFilterValue>[]>(() => {
    const seen = new Set<string>([me.handle]);
    const list: SelectOption<AssigneeFilterValue>[] = [
      { value: "all", label: "All assignees" },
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
    for (const task of [...(allOpenTasks ?? []), ...(closed.data?.tasks ?? []), ...undeployedTasks]) {
      if (task.assignee !== null && !seen.has(task.assignee)) {
        seen.add(task.assignee);
        list.push({ value: `@${task.assignee}`, label: `@${task.assignee}` });
      }
    }
    return list;
  }, [actors, allOpenTasks, closed.data?.tasks, undeployedTasks, me.handle]);

  const homeOptions = useMemo<readonly SelectOption<HomeFilterValue>[]>(() => {
    const seen = new Set<string>();
    const list: SelectOption<HomeFilterValue>[] = [{ value: "all", label: "All Homes" }];
    for (const channel of channels) {
      if (channel.target.startsWith("#") && !seen.has(channel.target)) {
        seen.add(channel.target);
        list.push({ value: channel.target as `#${string}`, label: channel.target });
      }
    }
    for (const task of [...(allOpenTasks ?? []), ...(closed.data?.tasks ?? []), ...undeployedTasks]) {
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
    if (allOpenTasks === undefined || closed.data === undefined || awaitingUndeployed) return undefined;
    const filters = { assignee, home };
    const sourceOpen = (onlyNotInBuild ? [] : onlyMine ? waitingOnMe : allOpenTasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    const sourceClosed = (onlyMine ? [] : onlyNotInBuild ? undeployedTasks : closed.data.tasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    return arrangeBoard({
      open: sourceOpen,
      closed: sourceClosed,
      inbox,
      runs,
      queued,
      wakes,
      agents: knownAgents,
      viewerKind: me.kind,
      tasksFresh: !open.isError,
      me: me.handle,
      now,
    });
  }, [
    allOpenTasks,
    closed.data,
    awaitingUndeployed,
    onlyMine,
    onlyNotInBuild,
    waitingOnMe,
    undeployedTasks,
    assignee,
    home,
    inbox,
    runs,
    queued,
    wakes,
    knownAgents,
    me.kind,
    open.isError,
    me.handle,
    now,
  ]);

  const displayedColumns = useMemo(
    () => (columns === undefined ? undefined : visibleBoardColumns(columns, effectiveFocus)),
    [columns, effectiveFocus],
  );

  const rootRef = useRef<HTMLDivElement>(null);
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

  const focusCard = useCallback((ref: string | undefined) => {
    if (ref === undefined) return;
    const scroller = boardScroller.current;
    if (scroller === null || scroller.clientHeight === 0) return;
    const card = cardElements.current.get(ref.toUpperCase());
    if (card === undefined) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  const lastScrollLeft = useCallback(() => boardView.getHorizontalScroll(), [boardView]);
  useBoardPaneScroll({ scroller: boardScroller, cards: cardElements, openTaskRef, ready: columns !== undefined, lastScrollLeft });

  const openCardFromClick = useCallback((ref: string) => {
    setDebugTarget(undefined);
    navigateHash(hashForBoard(ref), "push");
  }, []);

  const openCardReply = useCallback(
    (ref: string, choice: TaskReplyChoice, request: string | null) => {
      taskDrafts.chooseDecision(ref, choice, request);
      setDebugTarget(undefined);
      navigateHash(hashForBoard(ref), "push");
    },
    [taskDrafts],
  );

  const pendingFocusCardRef = useRef<string | undefined>(undefined);
  const debugOpenerRef = useRef<HTMLElement | null>(null);
  const pendingFocusDebugRef = useRef(false);

  const closeTaskPane = useCallback(() => {
    if (openTaskRef !== undefined) {
      pendingFocusCardRef.current = openTaskRef;
    }
    navigateHash(BOARD_HASH, "push");
  }, [openTaskRef]);

  useLayoutEffect(() => {
    if (openTaskRef !== undefined || pendingFocusCardRef.current === undefined) return;
    const closingRef = pendingFocusCardRef.current;
    pendingFocusCardRef.current = undefined;
    focusCard(closingRef);
  }, [openTaskRef, columns, focusCard]);

  const closeDebugPane = useCallback(() => {
    pendingFocusDebugRef.current = true;
    setDebugTarget(undefined);
  }, []);

  useLayoutEffect(() => {
    if (debugTarget !== undefined || !pendingFocusDebugRef.current) return;
    pendingFocusDebugRef.current = false;
    if (debugOpenerRef.current?.isConnected === true) {
      debugOpenerRef.current.focus({ preventScroll: true });
    }
  }, [debugTarget]);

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

      const root = rootRef.current;
      if (root !== null && target instanceof Node && root.contains(target) && !primaryPane.contains(target)) {
        // Leave keys untouched when focus lives inside the right-hand TaskPane or trace pane.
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
      if (openTaskRef !== undefined && nextRef.toUpperCase() !== openTaskRef) {
        setDebugTarget(undefined);
        navigateHash(hashForBoard(nextRef), "replace");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [displayedColumns, focusCard, openTaskRef]);

  const onDebugWorkroom = useMemo(
    () =>
      (message: MessageDto, where: string, opener?: HTMLElement | null): void => {
        debugOpenerRef.current = opener ?? null;
        setDebugTarget({
          messageId: message.id,
          preview: message,
          conversationHint: { conversationId: message.conversation_id, target: where },
        });
      },
    [],
  );

  const hasDropdownFilters = assignee !== "all" || home !== "all";

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 overflow-hidden">
      <div ref={primaryPaneRef} className={`min-h-0 min-w-0 flex-col overflow-hidden ${sidePaneMainClass(hasRightPane)}`}>
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
          <header className={HEADER}>
            <BackLink />
            <h1 className="text-[15px] font-semibold">Board</h1>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Select
                label="Filter Tasks by assignee"
                value={assignee}
                options={assigneeOptions}
                onChange={(next) => boardView.update({ assignee: next })}
                className="max-w-full border-ink-200 bg-white px-2.5 py-1 text-xs font-medium text-ink-700 shadow-xs hover:bg-ink-50 hover:text-ink-900 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-white"
              />
              <Select
                label="Filter Tasks by Home channel"
                value={home}
                options={homeOptions}
                onChange={(next) => boardView.update({ home: next })}
                className="max-w-full border-ink-200 bg-white px-2.5 py-1 text-xs font-medium text-ink-700 shadow-xs hover:bg-ink-50 hover:text-ink-900 dark:border-ink-700 dark:bg-ink-800/60 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-white"
              />
              {hasDropdownFilters && (
                <button
                  type="button"
                  className={`${QUIET_BUTTON} text-xs`}
                  onClick={() => boardView.update({ assignee: "all", home: "all" })}
                >
                  Reset
                </button>
              )}
            </div>
            <div className="order-last ml-auto flex flex-wrap items-center gap-1.5">
              {hasUnreadTasks && (
                <button
                  type="button"
                  className={QUIET_BUTTON}
                  title="Mark all read"
                  disabled={markingAllRead}
                  onClick={() => void markAllTasksRead()}
                >
                  <Icon name="check" className="my-px hidden size-3.5 lg:@max-[40rem]:block" />
                  <span className="lg:@max-[40rem]:sr-only">{markingAllRead ? "Marking…" : "Mark all read"}</span>
                </button>
              )}
              {releaseTracked && (
                <button
                  type="button"
                  aria-pressed={onlyNotInBuild}
                  title="Done Tasks with merged pull requests not listed in this server build"
                  onClick={() => boardView.update({ focus: onlyNotInBuild ? "all" : "not_in_build" })}
                  className={onlyNotInBuild ? PRESSED_BUTTON : OUTLINE_BUTTON}
                >
                  <span className="lg:@max-[40rem]:hidden">Not listed in this build</span>
                  <span className="hidden lg:@max-[40rem]:inline">Not in build</span>
                  {undeployedTasks.length > 0 && (
                    <span className="inline-flex min-w-4 items-center justify-center rounded bg-sky-600 px-1 text-center text-[11px] leading-4 font-semibold text-white tabular-nums dark:bg-sky-500">
                      {undeployedTasks.length}
                      {undeployed.data?.truncated === true ? "+" : ""}
                    </span>
                  )}
                </button>
              )}
              <a href={COLLAB_HASH} title="Who reached whom: mentions, direct messages, Tasks given and questions asked" className={OUTLINE_BUTTON}>
                Collab
              </a>
              <button
                type="button"
                aria-pressed={onlyMine}
                onClick={() => boardView.update({ focus: onlyMine ? "all" : "waiting_on_me" })}
                className={onlyMine ? PRESSED_BUTTON : OUTLINE_BUTTON}
              >
                Waiting on me
                {waitingOnMe.length > 0 && (
                  <span className="inline-flex min-w-4 items-center justify-center rounded bg-amber-500 px-1 text-center text-[11px] leading-4 font-semibold text-white tabular-nums">
                    {waitingOnMe.length}
                  </span>
                )}
              </button>
              <button
                ref={newTaskButtonRef}
                type="button"
                onClick={() => setCreatingTask(true)}
                title="New Task"
                className={OUTLINE_BUTTON}
              >
                <Icon name="plus" className="my-px size-3.5" />
                <span className="lg:@max-[40rem]:sr-only">New Task</span>
              </button>
            </div>
            {open.data?.truncated === true && (
              <p className="text-xs text-ink-500">Only the {OPEN_TASKS_FETCHED} newest open Tasks are shown.</p>
            )}
          </header>
          <NewTaskDialog
            open={creatingTask}
            onClose={() => setCreatingTask(false)}
            finalFocus={newTaskButtonRef}
            actors={actors}
            channels={channels}
          />
          {displayedColumns !== undefined && closed.data !== undefined ? (
            <TaskSidebarContext value={openCardFromClick}>
              <div
                ref={boardScroller}
                onScroll={(event) => {
                  if (event.currentTarget.clientHeight > 0) {
                    boardView.setHorizontalScroll(event.currentTarget.scrollLeft);
                  }
                }}
                className="flex min-h-0 flex-1 snap-x items-start gap-3 overflow-x-auto p-4 [scroll-padding:1rem] max-sm:snap-mandatory lg:snap-none"
              >
                {displayedColumns.map((column) => (
                  <Column
                    key={column.id}
                    column={column}
                    singleColumn={displayedColumns.length === 1}
                    me={me}
                    agents={agents}
                    runs={runs}
                    now={now}
                    displayTimeZone={displayTimeZone}
                    selectedTaskRef={openTaskRef}
                    note={
                      column.id === "closed"
                        ? onlyNotInBuild
                          ? undeployed.data?.truncated === true
                            ? `Only the ${OPEN_TASKS_FETCHED} newest matching Tasks are shown.`
                            : undefined
                          : closed.data.truncated
                            ? `Only the ${CLOSED_TASKS_FETCHED} newest closed Tasks are shown.`
                            : undefined
                        : undefined
                    }
                    onRegisterList={registerColumnList}
                    onColumnScroll={onColumnScroll}
                    onRegisterCard={registerCard}
                    onSelectCard={openCardFromClick}
                    onOpenReply={openCardReply}
                  />
                ))}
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
                onClick={() => void Promise.all([open.refetch(), closed.refetch()])}
              >
                Try again
              </button>
            </div>
          )}
        </div>
      </div>
      {openTaskRef !== undefined && (
        <LazyTaskPaneSlot
          key={openTaskRef}
          taskRef={openTaskRef}
          backHref={BOARD_HASH}
          backLabel="Back to Board"
          maximized={maximized}
          hidden={debugTarget !== undefined}
          onOpenTask={openCardFromClick}
          onDebug={onDebugWorkroom}
          debugMessageId={debugTarget?.messageId}
          onToggleMaximize={() => setMaximized((current) => !current)}
          onClose={closeTaskPane}
        />
      )}
      {debugTarget !== undefined && (
        <LazyMessageTracePaneSlot
          key={debugTarget.messageId}
          target={debugTarget}
          maximized={maximized}
          onToggleMaximize={() => setMaximized((current) => !current)}
          onClose={closeDebugPane}
        />
      )}
    </div>
  );
}
