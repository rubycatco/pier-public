import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { outcomeLine, outcomeOf, outcomeSummary } from "@pier/shared/protocol";
import { ALERT, Icon, PAGE_TITLE, PRIMARY_BUTTON, QUIET_BUTTON, QUIET_SELECT } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";
import { Select, type SelectOption } from "@pier/design/kitSelect";

import { currentPushedFrom, openFrom } from "../backTo.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { BOARD_HASH, BY_WORK, DECISIONS_HASH, hashForBoard, hashForDoc, hashForTarget, navigateHash } from "../routes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import {
  arrangeBoard,
  type TaskCard,
  CLOSED_TASKS_FETCHED,
  matchesBoardFilters,
  mergeTasksById,
  OPEN_TASKS_FETCHED,
  asksOfMe,
  waitsOnMe,
  type AssigneeFilterValue,
  type BoardFocus,
  type HomeFilterValue,
} from "../tasks/board.ts";
import { directionForBoardKey, hasBoardCard, resolveBoardKeyTarget, stepBoardCard } from "../tasks/boardKeys.ts";
import { BOOKMARK_COLUMNS, columnHolding, foldedTaskCount, isBookmarkColumn, layOutBoard } from "../tasks/boardBookmarks.ts";
import { boardDependencies } from "../tasks/boardDependencies.ts";
import { boardBackground } from "../tasks/boardBackground.ts";
import { boardHome } from "../tasks/newTask.ts";
import { outcomeOptionLabel, outcomeOptions } from "../tasks/outcome.ts";
import { ReturningBackLink } from "./ReturningBackLink.tsx";
import {
  messageOf,
  NewTaskContext,
  useChannels,
  useDisplayTimeZone,
  useDocs,
  useNow,
  useSession,
  useOutcomeTasks,
  useTask,
  useTasks,
  useTasksUndeployed,
} from "./session.ts";
import { usePane } from "./PaneContext.ts";
import { TaskSidebarContext } from "./TaskLink.tsx";
import { BoardBookmarkStrip, focusBookmark, useBoardBookmarks } from "./BoardBookmarks.tsx";
import { BoardHeaderActions, BoardViews } from "./BoardHeaderActions.tsx";
import { useAllClearReady } from "./DecisionsSky.tsx";
import { PageSky } from "./PageSky.tsx";
import { BoardMetrics, useBoardMetrics } from "./BoardMetrics.tsx";
import { waitingFigure } from "../tasks/boardMetrics.ts";
import { CHANNEL_STRIP, ChannelViewHeading, ChannelViewPhoneLine } from "./ChannelViewHeading.tsx";
import { BoardDesk } from "./BoardDesk.tsx";
import { KeptPart } from "./KeptPart.tsx";
import { decisionsWaitingNow } from "../messages/ownerRequests.ts";
import { describeTaskActivity, doingNow } from "../runs/activity.ts";
import { ballOf } from "../tasks/ball.ts";
import { allCards, byWork as workRows } from "../tasks/byWork.ts";
import { arrangeDesk, deskOrder, emptyRequestNote, groupByWork } from "../tasks/desk.ts";
import { useLiveWork } from "./useLiveWork.ts";
import { useMediaQuery } from "./useMediaQuery.ts";
import { useBoardPaneScroll } from "./useBoardPaneScroll.ts";
import { usePageIntent } from "./pageIntents.ts";
import { isArchived } from "../agents/archived.ts";
import "./boardDesktop.css";
import "./boardViews.css";
import { besideCursor, boardDecisions, decisionCursor, decisionPlace, somedayDecisions, type DecisionCursor } from "../tasks/boardDecisions.ts";
import { newestCopy, pickedTask, pickInView, withPicked, type PickedDecision } from "../tasks/pickedDecision.ts";
import { boardOverview } from "../tasks/boardOverview.ts";
import { boardReview } from "../tasks/boardReview.ts";

const BOARD_FILTER = `${QUIET_SELECT} max-sm:flex-1`;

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
  decisions = false,
  home,
}: {
  readonly taskRef?: string | undefined;
  readonly outcome?: string | undefined;
  readonly byWork?: boolean | undefined;
  readonly decisions?: boolean | undefined;
  readonly home?: `#${string}` | undefined;
}) {
  const { api, me, boardView, ownReplies, refreshAfterMutation, setBoardVisible } = useSession();
  useEffect(() => {
    setBoardVisible(true);
    return () => setBoardVisible(false);
  }, [setBoardVisible]);
  const subscribeView = useCallback((notify: () => void) => boardView.subscribe(notify), [boardView]);
  const getViewSnapshot = useCallback(() => boardView.get(), [boardView]);
  const { focus, assignee, home: homeChoice } = useSyncExternalStore(subscribeView, getViewSnapshot);
  // A channel's Board (T-913) shows its Tasks whatever Home the dropdown last chose.
  const homeFilter: HomeFilterValue = home ?? homeChoice;

  const phone = useMediaQuery("(width < 40rem)");
  const [revealFilters, setRevealFilters] = useState(false);
  const openTaskRef = taskRef?.toUpperCase();
  const { open: hasRightPane, wide: roomForPane, show } = usePane();
  const { sources, open, inbox, inboxError, inboxFromKept, actors: actorsQuery, waiting, runs: live, wakes } = useLiveWork();
  const { runs } = sources;
  const closed = useTasks("closed");
  const channels = useChannels().data?.channels ?? [];
  const hasUnreadTasks = !inboxFromKept && inbox?.board?.has_unread === true;
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const openTaskDialog = useContext(NewTaskContext);
  const [made, setMade] = useState<string>();
  // Capture the visible filters at opening. Only a single Doc's work hides the Home dropdown.
  const startTask = () => {
    const target = boardHome(home, homeFilter, outcome);
    openTaskDialog({ start: { kind: "board", target, outcome }, finalFocus: newTaskButtonRef, onCreated: setMade });
  };
  usePageIntent("new-task", startTask);
  const newTaskButtonRef = useRef<HTMLButtonElement>(null);

  const markAllTasksRead = async (): Promise<void> => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await api.markAllRead("task");
      await refreshAfterMutation(queryPrefix("inbox"));
    } catch (error) {
      reportFailure("Could not mark Tasks as read", messageOf(error));
    } finally {
      setMarkingAllRead(false);
    }
  };
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const now = useNow(true);
  // Cards move on as a check-in still to come falls due (T-1021): the columns follow the minute, not every tick.
  const minute = Math.floor(now / 60_000) * 60_000;
  const actors = actorsQuery.data?.actors ?? [];
  const waitingOnMe = useMemo(() => {
    const tasks = waiting.data?.tasks ?? [];
    return home === undefined ? tasks : tasks.filter((task) => task.home?.target === home);
  }, [waiting.data, home]);
  // Each thing they ask the reader waits, and counts, on its own.
  const asksOfReader = useMemo(() => waitingOnMe.flatMap((task) => asksOfMe(task, me.handle)), [waitingOnMe, me.handle]);
  const { messages: waitingRequests, count: waitingCount } = useMemo(
    () => decisionsWaitingNow(asksOfReader, home === undefined ? inbox?.requests : undefined),
    [asksOfReader, home, inbox?.requests],
  );
  const undeployed = useTasksUndeployed();
  const releaseTracked = undeployed.data?.release_tracked === true;
  const undeployedTasks = undeployed.data?.tasks ?? [];
  // One Doc's work (T-593): all of it, whatever the other filters say, read page by page with its closed Tasks.
  const awaitingUndeployed = !decisions && !byWork && outcome === undefined && focus === "not_in_build" && undeployed.isEnabled && undeployed.data === undefined;
  const effectiveFocus: BoardFocus =
    decisions ? "waiting_on_me" : byWork || outcome !== undefined ? "all" :
    focus === "not_in_build" && !awaitingUndeployed && !releaseTracked ? "all" : focus;
  const outcomeTasks = useOutcomeTasks(outcome ?? "", outcome !== undefined);
  const onlyMine = effectiveFocus === "waiting_on_me";
  const onlyNotInBuild = effectiveFocus === "not_in_build";
  const onlyReview = effectiveFocus === "review";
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
      { value: "all", label: "All work", triggerLabel: "Work", icon: <Icon name="docs" className="size-3.5 max-[400px]:hidden" /> },
      // One row per piece of work, where the ball is (D-166 ③).
      ...(options.length > 0 || byWork ? [{ value: BY_WORK, label: "By work", icon: <Icon name="toc" className="size-3.5 max-[400px]:hidden" /> }] : []),
      ...options.map((option) => ({ value: option.doc, label: outcomeOptionLabel(option, titles.get(option.doc)) })),
    ];
    if (outcome !== undefined && !options.some((option) => option.doc === outcome)) {
      const title = titles.get(outcome);
      list.push({ value: outcome, label: title === undefined ? outcome : `${outcome} ${title}` });
    }
    return list;
  }, [allOpenTasks, docTitles, me.handle, outcome, byWork]);
  // Keep the progress line, list and diagram on the same channel scope.
  const scopedTasks = useMemo(() => {
    const tasks = outcomeTasks.data?.tasks;
    return home === undefined ? tasks : tasks?.filter((task) => task.home?.target === home);
  }, [home, outcomeTasks.data]);
  const outcomeProgress = useMemo(
    () => scopedTasks && outcomeSummary(scopedTasks, me.handle, outcomeTasks.data?.truncated === true),
    [scopedTasks, outcomeTasks.data, me.handle],
  );
  const chooseOutcome = (next: string): void => {
    if (byWork || next === BY_WORK) boardView.update({ focus: "all" });
    const href = hashForBoard(openTaskRef, next === "all" ? undefined : next, home);
    if (byWork && next !== "all" && next !== BY_WORK) openFrom(href, location.hash);
    else navigateHash(href);
  };
  const overviewScope = byWork ? BY_WORK : undefined;
  const overviewHref = hashForBoard(undefined, overviewScope, home);
  const changeFocus = (next: BoardFocus): void => {
    if (next === "waiting_on_me") {
      if (onlyMine) return;
      const queue = hashForBoard(undefined, overviewScope, home, true);
      if (effectiveFocus === "all" && location.hash === overviewHref) openFrom(queue, overviewHref);
      else navigateHash(queue);
      return;
    }
    boardView.update({ focus: next });
    if (onlyMine && next === "all" && currentPushedFrom() === overviewHref) {
      history.back();
      return;
    }
    navigateHash(hashForBoard(openTaskRef, next === "all" ? overviewScope : undefined, home));
  };

  const assigneeOptions = useMemo<readonly SelectOption<AssigneeFilterValue>[]>(() => {
    const seen = new Set<string>([me.handle]);
    const list: SelectOption<AssigneeFilterValue>[] = [
      { value: "all", label: "All assignees", triggerLabel: "Assignee", icon: <Icon name="person" className="size-3.5 max-[400px]:hidden" /> },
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
    const list: SelectOption<HomeFilterValue>[] = [{ value: "all", label: "All Homes", triggerLabel: "Home", icon: <Icon name="hash" className="size-3.5 max-[400px]:hidden" /> }];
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

  // Where the reader is in Decisions, and the request they chose by name, if they did.
  const [last, setLast] = useState<DecisionCursor>();
  const [pick, setPick] = useState<PickedDecision>();
  const reply = useSyncExternalStore(ownReplies.subscribe, () => ownReplies.get(last?.request));
  const picked = onlyMine && reply !== "sent" ? pick : undefined;
  const chosen = pickedTask(picked);
  // Its own record says whether it still waits: the waiting list may be older than the line they chose.
  const ownRecord = useTask(chosen?.ref ?? "", chosen !== undefined);
  const chosenNow = chosen && newestCopy(chosen, [
    { data: ownRecord.data && { tasks: [ownRecord.data.task] }, dataUpdatedAt: ownRecord.dataUpdatedAt }, waiting, open,
  ]);
  const chosenPlace = picked?.place ?? 0;
  const [seen, setSeen] = useState({ onlyMine, assignee, homeFilter, home });
  const refiltered = seen.assignee !== assignee || seen.homeFilter !== homeFilter || seen.home !== home;
  if (refiltered || seen.onlyMine !== onlyMine) {
    setSeen({ onlyMine, assignee, homeFilter, home });
    if (!onlyMine || (refiltered && !pickInView(chosenNow, { assignee, home: homeFilter }, home !== undefined))) setPick(undefined);
  } else if (onlyMine && pick !== picked) setPick(undefined);

  const columns = useMemo(() => {
    if (open.data === undefined || closed.data === undefined || awaitingUndeployed) return undefined;
    if (outcome !== undefined) {
      if (scopedTasks === undefined) return undefined;
      const ofIt = (task: { readonly labels: Readonly<Record<string, string>> }) => outcomeOf(task.labels) === outcome;
      const closedOfIt = scopedTasks.filter((task) => task.status === "done" || task.status === "canceled");
      const openOfIt = scopedTasks.filter((task) => task.status !== "done" && task.status !== "canceled");
      // The Board's own open list first, as live as it is; then any of the Doc's it did not reach.
      return arrangeBoard({ ...sources, open: mergeTasksById(allOpenTasks.filter(ofIt), openOfIt), closed: closedOfIt, now: minute });
    }
    const filters = { assignee, home: homeFilter };
    // Overview can open a request before the waiting list arrives. Keep it selectable until that list takes over.
    const requests = onlyMine && waiting.data === undefined
      ? allOpenTasks.filter((task) => waitsOnMe(task, sources.me))
      : waitingOnMe;
    const filteredOpen = (onlyNotInBuild ? [] : onlyMine ? requests : allOpenTasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    const sourceOpen = chosenNow ? withPicked(filteredOpen, chosenNow, chosenPlace, sources.me) : filteredOpen;
    const sourceClosed = (onlyMine ? [] : onlyNotInBuild ? undeployedTasks : closed.data.tasks).filter((task) =>
      matchesBoardFilters(task, filters),
    );
    return arrangeBoard({ ...sources, open: sourceOpen, closed: sourceClosed, now: minute });
  }, [minute, open.data, sources, allOpenTasks, closed.data, awaitingUndeployed, onlyMine, onlyNotInBuild, waiting.data, waitingOnMe, undeployedTasks, assignee, homeFilter, outcome, scopedTasks, chosenNow, chosenPlace]);

  // Grouping the overview changes only how it arranges work, not its filters or tabs.
  const tabbed = outcome === undefined && effectiveFocus === "all";
  const bookmarks = useBoardBookmarks({ actorId: me.id, escapable: tabbed && !hasRightPane });
  const { wide, out, reveal } = bookmarks;
  const layout = useMemo(() => (columns === undefined || !tabbed ? undefined : layOutBoard(columns, effectiveFocus, { wide, out })), [columns, tabbed, effectiveFocus, wide, out]);
  const closedTruncated = closed.data?.truncated === true;
  // The desk puts requests before all other work (T-1013, T-1028).
  const desk = useMemo(() => {
    if (columns === undefined) return undefined;
    const ballFor = (card: TaskCard) => {
      const run = card.working || card.handedOffAtWork ? describeTaskActivity(card.task, runs, now) : null;
      return ballOf(card, { now, activity: run && doingNow(run, now), zone: displayTimeZone });
    };
    // Pulled out by hand on All work; on one Doc's work and Not live yet, whatever of them holds a Task.
    const pulledOut = tabbed
      ? [...out].flatMap((id) => columns.find((column) => column.id === id && isBookmarkColumn(id)) ?? [])
      : onlyMine || onlyReview ? []
      : onlyNotInBuild ? columns.filter(({ id }) => id === "closed")
      : columns.filter(({ id, cards }) => (id === "todo" || isBookmarkColumn(id)) && cards.length > 0);
    // Without the toolbar's tabs (a narrow screen), the folded ones are offered under the work.
    const folded = !tabbed || wide ? [] : BOOKMARK_COLUMNS.flatMap((id) => (out.has(id) ? [] : (columns.find((column) => column.id === id && (column.cards.length > 0 || id === "closed")) ?? [])));
    const arranged = arrangeDesk(columns, ballFor, outcome !== undefined || onlyNotInBuild ? [] : waitingRequests);
    const work = tabbed && byWork ? groupByWork(arranged, columns, workRows(allCards(columns), { now, zone: displayTimeZone }).rows, ballFor, out.has("backlog")) : undefined;
    const overview = tabbed ? boardOverview(arranged, columns.find(({ id }) => id === "todo")?.cards ?? [],
      home === undefined ? inbox : undefined, ballFor, { now, zone: displayTimeZone, runOf: (card) => describeTaskActivity(card.task, runs, now), byWork, byHome: phone }) : undefined;
    const review = onlyReview ? boardReview(arranged, columns, ballFor, { now, me: me.handle, closedCapped: closedTruncated ? CLOSED_TASKS_FETCHED : undefined }) : undefined;
    const someday = onlyMine ? somedayDecisions(arranged.later, home === undefined ? inbox?.requests : undefined) : [];
    return { desk: arranged, ballFor, pulledOut, folded, work, overview, review, someday };
  }, [columns, now, runs, displayTimeZone, out, wide, phone, tabbed, byWork, onlyMine, onlyNotInBuild, onlyReview, closedTruncated, me.handle, waitingRequests, outcome, inbox, home]);
  const items = useMemo(() => desk ? boardDecisions(desk.desk) : [], [desk]);
  // What they chose no longer waits. Say so in its place until they go on, rather than open another request there.
  const left = picked && desk && decisionPlace(items, last) < 0 ? picked.decision : undefined;
  const cursor = left ? last : decisionCursor(items, last);
  if (onlyMine && desk && cursor !== last) setLast(cursor);
  const step = useCallback((id: string) => {
    setPick(undefined);
    setLast(decisionCursor(items, cursor, id));
  }, [items, cursor]);
  /** `id` is of one request, or of a Task, for the first it asks. */
  const select = (id: string) => {
    const decision = items.find((item) => item.id === id || item.ref === id);
    if (decision) step(decision.id);
    if (decision) {
      ownReplies.forgetSent(decision.request);
      setPick({ decision, place: "card" in decision ? (desk?.desk.requests.findIndex(({ task }) => task.id === decision.card.task.id) ?? 0) : 0 });
    }
    if (!onlyMine) changeFocus("waiting_on_me");
  };
  const background = useMemo(() => {
    const entries = live.data?.background;
    if (columns === undefined || !entries?.length || live.isError || onlyMine || onlyNotInBuild || onlyReview) return undefined;
    const scope = outcome !== undefined ? home ?? "all" : homeFilter;
    const homeId = scope === "all" ? undefined : scope === "none" ? null : channels.find((channel) => channel.target === scope)?.id;
    if (scope !== "all" && homeId === undefined) return undefined;
    return boardBackground(entries, now, {
      homeId,
      taskRefs: outcome !== undefined || assignee !== "all" ? new Set(allCards(columns).map(({ task }) => task.ref)) : undefined,
    });
  }, [columns, live.data, live.isError, onlyMine, onlyNotInBuild, onlyReview, home, homeFilter, outcome, channels, now, assignee]);
  // One Doc's work always opens as a list. Its Task pane can open and close without losing the diagram.
  const [dependencyDoc, setDependencyDoc] = useState<string>();
  if (dependencyDoc !== undefined && dependencyDoc !== outcome) setDependencyDoc(undefined);
  const dependencies = useMemo(
    () => outcome !== undefined && outcome === dependencyDoc && columns ? boardDependencies(allCards(columns), everyOpenTask) : undefined,
    [columns, everyOpenTask, outcome, dependencyDoc],
  );
  // What the keys step through: the desk is one list, top to bottom.
  const displayedColumns = useMemo(
    () => {
      if (!desk) return undefined;
      if (dependencies) {
        const rest = dependencies.nodes.filter(({ request }) => !request).map(({ card }) => card);
        return [{ cards: [...desk.desk.requests, ...rest] }];
      }
      if (desk.overview) {
        const lines = desk.overview.flatMap(({ id, rows }) => id === "upcoming" ? [] : rows.map(({ card }) => card));
        const work = desk.work?.flatMap((group) => group.lines.map(({ card }) => card)) ?? [];
        const upcoming = desk.overview.find(({ id }) => id === "upcoming")?.rows.map(({ card }) => card) ?? [];
        return [{ cards: [...lines, ...work, ...upcoming, ...desk.pulledOut.flatMap(({ cards }) => cards)] }];
      }
      if (desk.review) return [{ cards: desk.review.sections.flatMap(({ rows }) => rows.map(({ card }) => card)) }];
      return [{ cards: deskOrder(desk.desk, desk.pulledOut) }];
    },
    [desk, dependencies],
  );
  // The open Task's column shows, found where the Board put it; once per Task and column, so folding it by hand sticks.
  const openHolding = columns === undefined || openTaskRef === undefined ? undefined : columnHolding(columns, openTaskRef);
  const revealedFor = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const key = !tabbed || openHolding === undefined ? undefined : `${openTaskRef}:${openHolding}`;
    if (key === revealedFor.current) return;
    revealedFor.current = key;
    if (key !== undefined && openHolding !== undefined && isBookmarkColumn(openHolding)) reveal(openHolding, false);
  }, [tabbed, openTaskRef, openHolding, reveal]);
  // A Task just made shows where it landed.
  const madeHolding = columns === undefined || made === undefined ? undefined : columnHolding(columns, made);
  useLayoutEffect(() => {
    if (madeHolding === undefined) return;
    setMade(undefined);
    if (tabbed && isBookmarkColumn(madeHolding)) reveal(madeHolding, true);
  }, [madeHolding, tabbed, reveal]);

  const primaryPaneRef = useRef<HTMLDivElement>(null);
  const boardScroller = useRef<HTMLDivElement>(null);
  const cardElements = useRef(new Map<string, HTMLAnchorElement>());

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
    // The whole line: in an Upcoming card what comes next and who has it are under the title (T-1336).
    (card.closest("li") ?? card).scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }, []);

  // Ready once the open Task's card is drawn: a column shown for it comes a render after the columns.
  const paneCardShown = openTaskRef === undefined || (displayedColumns !== undefined && hasBoardCard(displayedColumns, openTaskRef));
  // Every list that has a say in where a line stands. One that failed is not waited for.
  const listsToCome = inboxFromKept || (inbox === undefined && !inboxError) ||
    [open, waiting, closed, actorsQuery, live, wakes].some((list) => list.isPending || list.isPlaceholderData);
  const keepOpenTaskInSight = useBoardPaneScroll({
    scroller: boardScroller, cards: cardElements, openTaskRef, ready: displayedColumns !== undefined && paneCardShown, listsToCome,
  });

  const openCardFromClick = useCallback((ref: string, opener?: HTMLElement | null) => {
    show(hashForTarget(ref), opener ?? cardElements.current.get(ref));
  }, [show]);

  const previous = useRef(openTaskRef);
  useLayoutEffect(() => {
    const ref = previous.current;
    previous.current = openTaskRef;
    if (hasRightPane || !ref) return;
    if (!focusCard(ref) && columns) focusBookmark(columnHolding(columns, ref));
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

      if (target instanceof Element && target.closest("[data-side-pane]")) {
        // Leave keyboard navigation to the focused panel or chat.
        return;
      }
      if (isArrowKey) {
        const href = target instanceof Element ? target.getAttribute("href") : null;
        const isEntryLink = href === BOARD_HASH || href === DECISIONS_HASH;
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

      if (onlyMine && cursor !== undefined) {
        if (hasRightPane || event.shiftKey || (isArrowKey && target instanceof Element && target.closest("button, [role=radiogroup]"))) return;
        const beside = besideCursor(items, cursor, left !== undefined);
        const entry = direction === "up" || direction === "left" ? beside.previous : beside.next;
        if (entry !== undefined) {
          event.preventDefault();
          step(entry.id);
        }
        return;
      }

      const activeCard = document.activeElement?.closest("[data-task-card]");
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
  }, [displayedColumns, focusCard, openTaskRef, hasRightPane, openCardFromClick, onlyMine, cursor, items, left, step]);

  // Leaving the channel keeps the rest of what the Board shows: an open Task, By work or one Doc's work.
  const allChannelsHref = hashForBoard(openTaskRef, byWork ? BY_WORK : outcome, undefined, decisions);
  const hasDropdownFilters = outcome === undefined && (assignee !== "all" || (home === undefined && homeChoice !== "all"));
  // Keep active filters visible, including ones restored when returning to the Board.
  const filtersOn = hasDropdownFilters || byWork || outcome !== undefined;
  const showFilters = !phone || filtersOn || revealFilters;
  // The owner's figures for today (T-1192) sit beside all work, not one channel's, one Doc's, a focus or a filter,
  // whose sections would not add up to them.
  const figures = useBoardMetrics(home === undefined && tabbed && !hasDropdownFilters);
  const showClosed = () => {
    if (out.has("closed")) document.getElementById("board-column-closed-list")?.scrollIntoView({ block: "start" });
    else bookmarks.toggle("closed");
  };
  const requestNote = emptyRequestNote({
    scoped: home !== undefined || outcome !== undefined || hasDropdownFilters,
    // What the browser kept shows requests, but never that there is none.
    loading: inbox === undefined || inboxFromKept || waiting.data === undefined || waiting.isPlaceholderData,
    incomplete: inboxError || waiting.isError || open.isError || open.data?.truncated === true || waiting.data?.truncated === true,
    waitingCount,
  });
  // Decisions is then one picture, and its header stands on the sky of it (T-1750).
  const allClear = onlyMine && desk !== undefined && closed.data !== undefined && requestNote === undefined && items.length === 0 && left === undefined;
  useAllClearReady(onlyMine && waitingCount === 1);
  // A channel's own Board has the channel's calm sky, but for what waits.
  const time = allClear ? undefined : onlyMine ? "sunset" : home !== undefined ? "calm" : onlyReview ? "night" : "morning";
  const boats = desk?.overview?.find(({ id }) => id === "running")?.rows.length ?? 0;
  const closedNote = onlyNotInBuild
    ? undeployed.data?.truncated === true ? `Only the ${OPEN_TASKS_FETCHED} newest matching Tasks are shown.` : undefined
    : outcome !== undefined ? undefined
    : closed.data?.truncated === true ? `Only the ${CLOSED_TASKS_FETCHED} newest closed Tasks are shown.` : undefined;
  const folded = layout === undefined ? 0 : foldedTaskCount(layout, out);
  const emptyBoard =
    folded > 0
      ? `Nothing here needs attention. ${folded === 1 ? "1 Task is" : `${folded} Tasks are`} in the folded columns above.`
      : outcome !== undefined ? `No open Task is labelled outcome=${outcome}.`
      : onlyNotInBuild ? "No Task closed here is known not to be live."
      : hasDropdownFilters ? "No Task matches these filters."
      : home !== undefined ? `No Task has ${home} as its Home.` : "No Tasks yet.";
  /** On a wide screen a channel's Board has the channel's strip on top, so what the Board shows goes on its own row below. */
  const ownRow = home !== undefined && !phone;
  const homeChannel = home === undefined ? undefined : channels.find((channel) => channel.target === home);
  const views = {
    phone,
    focus: effectiveFocus,
    waitingCount,
    undeployedCount: undeployedTasks.length > 0 ? `${undeployedTasks.length}${undeployed.data?.truncated === true ? "+" : ""}` : "",
    releaseTracked,
    onFocus: changeFocus,
  };
  const strip = layout !== undefined && layout.bookmarks.length > 0 && (
    <BoardBookmarkStrip bookmarks={layout.bookmarks} out={out} closedNote={closedNote} onToggle={bookmarks.toggle} />
  );

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div ref={primaryPaneRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div data-decisions={allClear ? "clear" : undefined} className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-paper dark:bg-ink-900">
          <header data-scheme={allClear ? "dark" : undefined} className="shrink-0 bg-paper dark:bg-ink-950">
            <div className={home === undefined ? "relative isolate" : "channel-top"}>
              <div className={home !== undefined ? CHANNEL_STRIP : "flex min-h-11 flex-wrap items-center gap-x-2 px-3 max-[360px]:gap-x-1 max-[360px]:px-2 sm:min-h-13 sm:py-1 @min-[40rem]:px-5"}>
                <ReturningBackLink {...(onlyMine ? { href: overviewHref, label: "Back to Overview" } : {})}><Icon name="back" className="size-4.5" /></ReturningBackLink>
                {home === undefined ? <h1 className={`${PAGE_TITLE} ${phone ? "flex-1" : "mr-2 shrink-0"}`}>Board</h1> : <ChannelViewHeading channel={home} current="board" info={homeChannel} allHref={allChannelsHref} />}
                <BoardHeaderActions
                  {...views}
                  viewsBelow={ownRow}
                  onFilters={filtersOn || allClear ? undefined : () => setRevealFilters((current) => !current)}
                  filtersOpen={showFilters}
                  hasUnreadTasks={hasUnreadTasks}
                  markingAllRead={markingAllRead}
                  onMarkAllRead={() => void markAllTasksRead()}
                  onNewTask={startTask}
                  newTaskButtonRef={newTaskButtonRef}
                />
              </div>
              {home !== undefined && <ChannelViewPhoneLine channel={home} current="board" allHref={allChannelsHref} />}
              {time !== undefined && <PageSky time={time} count={time === "sunset" ? waitingCount : boats} />}
            </div>
            <div id="board-filters" className={`${showFilters && !allClear ? "" : "hidden"} px-3 ${home === undefined ? "" : "max-sm:pt-2"} max-sm:pb-2 sm:border-hairline sm:py-1 ${ownRow ? "border-b" : "sm:border-y"} @min-[40rem]:px-5`}>
              <div className="mx-auto flex max-w-[82rem] flex-wrap items-center gap-1.5">
                {ownRow && <BoardViews {...views} />}
                <div className="flex min-w-0 items-center gap-1.5 max-sm:flex-1 sm:max-w-full">
                  {outcomeChoices.length > 1 && (
                    <Select
                      label="Show one Doc's work"
                      compactLabel={outcome}
                      value={outcome ?? (byWork ? BY_WORK : "all")}
                      options={outcomeChoices}
                      onChange={chooseOutcome}
                      indicator="chevronDown"
                      className={BOARD_FILTER}
                    />
                  )}
                  {outcome === undefined && (
                    <>
                      <Select
                        label="Filter Tasks by assignee"
                        compactLabel={assignee === "all" ? undefined : assignee === "none" ? "Nobody" : assignee}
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
                  {hasDropdownFilters && (
                    <button
                      type="button"
                      className={`${QUIET_BUTTON} shrink-0`}
                      onClick={() => {
                        setRevealFilters(false);
                        boardView.update({ assignee: "all", home: "all" });
                        // Reset disappears with the filter row. Return focus to the button that opens it.
                        if (phone) requestAnimationFrame(() => primaryPaneRef.current?.querySelector<HTMLButtonElement>('[aria-controls="board-filters"]')?.focus());
                      }}
                    >
                      Reset
                    </button>
                  )}
                </div>
                {strip}
              </div>
            </div>
            {outcome !== undefined && (
              <div data-board-outcome={outcome} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 pb-2 text-xs text-ink-600 sm:px-4 dark:text-ink-300">
                <span className="text-sm text-ink-800 dark:text-ink-100">{outcomeProgress === undefined ? "Loading…" : outcomeLine(outcomeProgress)}</span>
                <a href={hashForDoc(outcome)} className="underline underline-offset-2">Open {outcome}</a>
                <button type="button" className="underline underline-offset-2" onClick={() => chooseOutcome("all")}>Show all work</button>
              </div>
            )}
            {outcome === undefined && open.data?.truncated === true && (
              <p className="px-3 pb-2 text-xs text-ink-500 sm:px-4">Only the {open.data.tasks.length} newest open Tasks are shown.</p>
            )}
          </header>
          {desk !== undefined && closed.data !== undefined ? (
            <TaskSidebarContext value={openCardFromClick}><KeptPart when={waiting.isPlaceholderData || (!onlyMine && open.isPlaceholderData)}>
              <BoardDesk
                metrics={figures && <BoardMetrics figures={figures} phone={phone} onShowClosed={showClosed} />}
                oldest={figures && waitingFigure(asksOfReader, waitingRequests, now)}
                overview={desk.overview}
                review={desk.review}
                decisions={{ items, cursor, left: left && { decision: left, sending: reply === "sending" }, select, step, someday: desk.someday }}
                background={background}
                phone={phone}
                alone={!roomForPane && !hasRightPane}
                requestNote={requestNote}
                inboxFromKept={inboxFromKept}
                desk={desk.desk}
                work={desk.work}
                filtered={hasDropdownFilters || home !== undefined}
                outcomeView={outcome === undefined ? undefined : {
                  doc: outcome,
                  dependencies,
                  incomplete: outcomeTasks.isError || outcomeTasks.data?.truncated === true || open.isError,
                  toggle: (enabled) => setDependencyDoc(enabled ? outcome : undefined),
                }}
                only={onlyNotInBuild ? "closed" : onlyMine ? "requests" : undefined}
                home={home}
                docs={docTitles}
                ballFor={desk.ballFor}
                pulledOut={desk.pulledOut}
                folded={desk.folded}
                onToggle={tabbed ? bookmarks.toggle : undefined}
                closedNote={closedNote}
                emptyNote={folded > 0 || hasDropdownFilters || outcome !== undefined || onlyNotInBuild ? emptyBoard : undefined}
                scrollerRef={boardScroller}
                chosen={[openTaskRef, assignee, homeFilter, byWork, phone, ...out].join(" ")}
                onDrawn={keepOpenTaskInSight}
                me={me}
                agents={sources.agents}
                runs={runs}
                now={now}
                displayTimeZone={displayTimeZone}
                selectedTaskRef={openTaskRef}
                onRegisterCard={registerCard}
                onSelectCard={openCardFromClick}
              />
            </KeptPart></TaskSidebarContext>
          ) : failure === null ? (
            <p className="m-auto text-sm text-ink-500">Loading…</p>
          ) : (
            <div className="m-auto flex flex-col items-center gap-3 p-4 text-center">
              <p role="alert" className={ALERT}>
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
