import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";

import {
  activityStepForKey,
  DEFAULT_ACTIVITY_FILTER,
  describeActivityHeaderSummary,
  describeEmptyActivityFilter,
  filterActivityRows,
  groupActivityRows,
  isMentionRequest,
  listsUnreadThreads,
  stepActivityTarget,
  UNREAD_THREADS_FILTER,
  unreadThreadRows,
  withReadReports,
  type ActivityFilter,
  type ActivityKindFilter,
} from "../activityFeed.ts";
import { buildHarbourWatchLog, type HarbourWatchLog } from "../harbourWatch.ts";
import { buildActivityRows, canConfirmNoRequests, countRequests } from "../liveActivity.ts";
import { withoutReopenedReports } from "../messages/taskReports.ts";
import { useLiveWork } from "./useLiveWork.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { rememberActivityVisit, returningActivity, returnTarget } from "../activityReturn.ts";
import { openFrom } from "../backTo.ts";
import { ACTIVITY_HASH, INBOX_HASH, isPlainLeftClick, navigateHash, THREADS_HASH } from "../routes.ts";

import {
  Avatar,
  BackLink,
  HEADER,
  Icon,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  PAGE_TITLE,
  SEGMENT_GROUP,
  segmentClass,
  LIST_PANEL,
  EMPTY_LIST,
} from "./bits.tsx";
import "./activity.css";
import { ActivityMentionRow } from "./ActivityMentionRow.tsx";
import { ActivityRequestRow } from "./ActivityRequestRow.tsx";
import { ActivityRow } from "./ActivityRow.tsx";
import { ActivityLaterRowSlot, LaterFoldSlot } from "./LazyLater.tsx";
import { messageOf, useActivity, useDisplayTimeZone, useDocInbox, useNow, useSession, useThreadInbox } from "./session.ts";
import { usePane, widePaneLayout } from "./PaneContext.ts";
import { useReadReports } from "./TaskReports.tsx";

export interface ActivityProps {
  readonly taskRef?: string | undefined;
  /** Opened as the sidebar's Threads entry (`#/activity?kind=thread`): the unread threads, newest reply first. */
  readonly threads?: boolean | undefined;
}

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

const KIND_FILTER_OPTIONS: readonly { readonly value: ActivityKindFilter; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "thread", label: "Threads" },
  { value: "task", label: "Tasks" },
  { value: "doc", label: "Docs" },
];

const MAX_AVATARS = 4;

function WorkingAgents({ log }: { readonly log: HarbourWatchLog }) {
  const overflow = log.atWorkCount - MAX_AVATARS;
  return (
    <ul aria-label="Agents at work" data-harbour-watch-log="banner" className="ml-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
      {log.critters.filter((agent) => agent.state === "at_work").map((agent) => (
        <li
          key={agent.handle}
          title={agent.label}
          data-watch-critter={agent.handle}
          data-watch-state={agent.state}
          className="relative inline-flex rounded-md ring-1 ring-ink-100 dark:ring-ink-800"
        >
          <Avatar handle={agent.handle} agent size="tiny" seed={agent.avatarSeed} />
          <span aria-hidden className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-working ring-2 ring-white dark:ring-ink-950" />
          <span className="sr-only">{agent.label}</span>
        </li>
      ))}
      {overflow > 0 && <li className="pl-2 text-xs text-ink-500 tabular-nums">+{overflow}</li>}
    </ul>
  );
}

/**
 * What waits on the reader comes first; below it, what is new, by calendar day. Where each Task stands is the
 * Board's to show (T-547).
 */
export function Activity({ taskRef, threads = false }: ActivityProps) {
  const activity = useActivity();
  const { sources, actors: actorsQuery, runs: runsQuery, open, waiting, inbox, inboxError, wakes } = useLiveWork();
  const checkOlderDocs = activity.hasNextPage && (activity.data?.pages[0]?.docs?.needs_me ?? 0) > 0;
  const olderDocs = useDocInbox(checkOlderDocs);
  const unreadDocs = olderDocs.data;
  const nowMs = useNow(true, 60_000);
  const { show, detail, open: hasRightPane } = usePane();
  const selected = taskRef ?? (detail?.kind === "doc" ? detail.ref : detail?.target);
  const baseHash =
    typeof location !== "undefined" && location.hash.startsWith(INBOX_HASH) ? INBOX_HASH : threads ? THREADS_HASH : ACTIVITY_HASH;

  const { api, me } = useSession();
  // Coming back from a page a row opened on a phone: the same filter, scroll position and row.
  const [returning] = useState(() => returningActivity(api));
  const pendingReturn = useRef(returning);
  const [filter, setFilter] = useState<ActivityFilter>(
    pendingReturn.current?.filter ?? (threads ? UNREAD_THREADS_FILTER : DEFAULT_ACTIVITY_FILTER),
  );
  // The sidebar's Threads entry and Activity's own Threads filter name the same view, and the address says which:
  // following the entry selects the filter, and choosing a filter here puts the address in step (T-655).
  useEffect(() => {
    setFilter((current) =>
      threads ? (current.kind === "thread" ? current : UNREAD_THREADS_FILTER) : current.kind === "thread" ? { ...current, kind: "all" } : current,
    );
  }, [threads]);
  const chooseKind = (kind: ActivityKindFilter) => {
    setFilter((current) => ({ ...current, kind }));
    if (baseHash !== INBOX_HASH && (kind === "thread") !== threads) navigateHash(kind === "thread" ? THREADS_HASH : ACTIVITY_HASH, "replace");
  };
  const unreadThreads = listsUnreadThreads(filter);
  const threadInbox = useThreadInbox();
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    listRef.current?.scrollTo(0, 0);
  }, [filter]);
  const primaryPaneRef = useRef<HTMLDivElement>(null);
  const rowElementsRef = useRef(new Map<string, HTMLAnchorElement>());
  const registerRow = useCallback((target: string, element: HTMLAnchorElement | null) => {
    if (element === null) {
      rowElementsRef.current.delete(target);
    } else {
      rowElementsRef.current.set(target, element);
    }
  }, []);

  const focusRow = useCallback((target: string | undefined) => {
    if (target === undefined) return;
    const primaryPane = primaryPaneRef.current;
    if (primaryPane === null || primaryPane.clientHeight === 0) return;
    const rowEl = rowElementsRef.current.get(target);
    if (rowEl === undefined) return;
    rowEl.focus({ preventScroll: true });
    rowEl.scrollIntoView({ block: "nearest" });
  }, []);

  // By the row's own link, so a mention row opens its Task at the message (`?m=`).
  const openTaskFromList = useCallback(
    (href: string, opener: HTMLElement | null) => show(href, opener),
    [show],
  );

  const previous = useRef(selected);
  useLayoutEffect(() => {
    if (!hasRightPane) focusRow(previous.current);
    previous.current = selected;
  }, [selected, hasRightPane, focusRow]);

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const runsNow = sources.runs;
  const timelineRows = useMemo(
    () => buildActivityRows({
      pages: activity.data?.pages ?? [], work: sources,
      unreadDocs: checkOlderDocs ? unreadDocs?.entries : undefined,
      openTaskRef: taskRef, selected, now: nowMs, zone: displayTimeZone,
    }).map((row) => row.target === selected ? { ...row, selected: true } : row),
    [activity.data, sources, checkOlderDocs, unreadDocs, taskRef, selected, nowMs, displayTimeZone],
  );
  const threadRows = useMemo(
    () => unreadThreads ? unreadThreadRows(threadInbox.data?.entries, { myHandle: me.handle, runs: runsNow, timeZone: displayTimeZone }) : undefined,
    [unreadThreads, threadInbox.data, me.handle, runsNow, displayTimeZone],
  );
  const { read: readReports, onSeen: onReportSeen } = useReadReports();
  const rows = useMemo(
    () => withReadReports(
      threadRows?.map((row) => row.target === selected ? { ...row, selected: true } : row) ?? timelineRows,
      withoutReopenedReports(readReports, new Map(open.data?.tasks.map((task) => [task.ref.toUpperCase(), task]))),
      { myHandle: me.handle, workingByConversationId: new Map(), timeZone: displayTimeZone },
    ),
    [threadRows, timelineRows, selected, readReports, open.data, me.handle, displayTimeZone],
  );
  const requestCount = countRequests(rows, filter.kind);
  // Mentions and direct messages arrive through the unread inbox, independently of the history and Tasks.
  const requestsLoaded = activity.data !== undefined && inbox !== undefined && waiting.data !== undefined &&
    (!checkOlderDocs || unreadDocs !== undefined);
  const unconfirmed = requestsLoaded && filter.kind === "all" && requestCount === 0 && !canConfirmNoRequests(inbox);
  const requestError = inboxError || waiting.isError || waiting.data?.truncated === true || (checkOlderDocs && olderDocs.isError) || unconfirmed;
  const requestsReady = requestsLoaded && !requestError && !activity.isError;
  const incomplete = requestError || open.isError || runsQuery.isError || wakes.isError || actorsQuery.isError || open.data?.truncated === true;
  const ready = open.data !== undefined && sources.runs !== undefined && sources.wakes !== undefined && sources.agents !== undefined;
  const latestPage = activity.data?.pages[activity.data.pages.length - 1];
  const headerSummary = useMemo(
    () =>
      activity.data === undefined
        ? undefined
        : describeActivityHeaderSummary(rows, {
            inboxSummary: latestPage,
            hasNextPage: activity.hasNextPage,
          }),
    [activity.data, activity.hasNextPage, latestPage, rows],
  );
  const watchLog = useMemo(
    () => actorsQuery.data && sources.runs
      ? buildHarbourWatchLog({ actors: actorsQuery.data.actors, runs: sources.runs, maxCritters: MAX_AVATARS })
      : undefined,
    [actorsQuery.data, sources.runs],
  );
  const filteredRows = useMemo(
    () => filterActivityRows(rows, filter),
    [rows, filter],
  );
  const dayGroups = useMemo(
    () => groupActivityRows(filteredRows, new Date(nowMs), displayTimeZone),
    [filteredRows, nowMs, displayTimeZone],
  );
  const visibleTargets = useMemo(
    // What is put off is folded away, out of stepping (T-687).
    () => dayGroups.flatMap((group) => group.key === "later" ? [] : group.rows.map((row) => row.target)),
    [dayGroups],
  );

  useLayoutEffect(() => {
    const visit = pendingReturn.current;
    const list = listRef.current;
    // Wait for every part of the list, so the rows stand where they stood when the visit was noted.
    if (visit === undefined || list === null || !(requestsReady || requestError) || !(ready || incomplete)) return;
    pendingReturn.current = undefined;
    list.scrollTop = visit.scrollTop;
    const row = rowElementsRef.current.get(returnTarget(visit, visibleTargets) ?? "");
    if (row !== undefined && document.activeElement === document.body) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
    }
  }, [requestsReady, requestError, ready, incomplete, visibleTargets]);

  // On a phone a row other than a Task's opens a whole page: note where Activity stood, and let that page's
  // back control return here (`backTo.ts`). Task rows open beside the list and need neither.
  const openOutside = (event: MouseEvent<HTMLDivElement>) => {
    if (!isPlainLeftClick(event) || widePaneLayout() || listRef.current === null) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-activity-target]") : null;
    const target = link?.dataset.activityTarget;
    const href = link?.getAttribute("href");
    if (link == null || target === undefined || link.dataset.activityKind === "task" || !href?.startsWith("#/")) return;
    rememberActivityVisit(api, {
      hash: location.hash, filter, target, index: visibleTargets.indexOf(target), scrollTop: listRef.current.scrollTop,
    });
    // A request row opens its Doc itself, with the comments shown and its own way back.
    if (link.closest("[data-request-target]") !== null) return;
    event.preventDefault();
    openFrom(href, baseHash);
  };

  const openRowVisible = selected !== undefined && visibleTargets.includes(selected);
  useEffect(() => {
    if (!openRowVisible || selected === undefined) return;
    const primaryPane = primaryPaneRef.current;
    if (primaryPane === null || primaryPane.clientHeight === 0) return;
    rowElementsRef.current.get(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected, openRowVisible]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (isImeComposing(event)) return;
      const delta = activityStepForKey(event.key);
      if (delta === undefined || visibleTargets.length === 0) return;

      const primaryPane = primaryPaneRef.current;
      if (primaryPane === null || primaryPane.clientHeight === 0) return;
      if (document.querySelector(OPEN_BLOCKING_LAYER_SELECTOR) !== null) return;

      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (isEditableTarget(target instanceof HTMLElement ? target : target)) return;

      if (target instanceof Element && target.closest("[data-side-pane], [data-kept-chat]")) {
        // Leave keyboard navigation to the focused panel or chat.
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const isEntryLink =
          target instanceof Element &&
          (target.getAttribute("href") === ACTIVITY_HASH || target.getAttribute("href") === INBOX_HASH);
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

      const activeRow =
        document.activeElement instanceof Element ? document.activeElement.closest("[data-activity-target], [data-request-target]") : null;
      const focusedTarget = activeRow?.getAttribute("data-activity-target") ?? activeRow?.getAttribute("data-request-target") ?? undefined;
      const currentTarget =
        focusedTarget ??
        (selected !== undefined && visibleTargets.includes(selected) ? selected : undefined);
      const nextTarget = stepActivityTarget(visibleTargets, currentTarget, delta);
      if (nextTarget === undefined) return;
      event.preventDefault();
      focusRow(nextTarget);
      const row = rowElementsRef.current.get(nextTarget);
      if (hasRightPane && row && nextTarget !== selected) show(row.getAttribute("href")!, row);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusRow, selected, visibleTargets, show, hasRightPane]);

  const onlyRequests = filter.onlyRequests === true;
  const toggleRequests = () => setFilter((current) => ({ ...current, onlyRequests: !current.onlyRequests }));
  const hasOlder = activity.hasNextPage && !onlyRequests && !unreadThreads;
  const requests = dayGroups.find((group) => group.key === "requests")?.rows ?? [];
  // Questions and Doc comments, then mentions and messages in a box of their own (T-585); `groupActivityRows` orders
  // them so, which keyboard stepping follows.
  const questions = requests.filter((row) => !isMentionRequest(row));
  const mentions = requests.filter(isMentionRequest);
  const later = dayGroups.find((group) => group.key === "later")?.rows ?? [];
  const showSummary = requestsReady && filter.kind === "all" && !onlyRequests;
  const foldEmpty = showSummary && requestCount === 0 && later.length === 0;
  const timeline = dayGroups.filter((group) => group.key !== "requests" && group.key !== "later");
  // Questions and comments keep their room while there are few of them, however many mentions and messages wait too.
  const compact = !requestsReady || questions.length > 3;
  const senders = useMemo(
    () => new Map(actorsQuery.data?.actors.map((actor) => [actor.handle, { agent: actor.kind !== "human", seed: actor.avatar_seed ?? null }])),
    [actorsQuery.data],
  );
  const senderOf = useCallback((handle: string) => senders.get(handle), [senders]);
  const countText = requestsReady ? String(requestCount) : requestCount > 0 ? `${requestCount}+` : "…";

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div
        ref={primaryPaneRef}
        className="activity flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <header className={HEADER}>
          <BackLink />
          <h1 className={PAGE_TITLE}>Activity</h1>
          {showSummary && (headerSummary || foldEmpty) && (
            <div className="activity-summary min-w-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">
              {headerSummary && <span title="Unread conversations in loaded activity">{headerSummary}</span>}
              {foldEmpty && (
                <button type="button" className="md:hidden" aria-label="Show only Waiting on you (0)" onClick={toggleRequests}>
                  0 waiting on you <Icon name="next" className="size-3" />
                </button>
              )}
            </div>
          )}
          {watchLog && watchLog.atWorkCount > 0 && <WorkingAgents log={watchLog} />}
        </header>

        <div ref={listRef} onClickCapture={openOutside} className="activity-list min-h-0 flex-1 scroll-pt-20 overflow-y-auto px-3 pb-4 sm:px-4">
          <div className="@container">
            <div className="activity-filters sticky top-0 z-10 mb-1 bg-ink-50 py-3 dark:bg-ink-900">
              {incomplete && <p role="status" className="mb-2 text-xs text-amber-700 dark:text-amber-300">Some live information is unavailable.</p>}
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div
                  role="group"
                  aria-label="Filter activity by type"
                  className={SEGMENT_GROUP}
                >
                  {KIND_FILTER_OPTIONS.map((option) => {
                    const active = filter.kind === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => chooseKind(option.value)}
                        className={segmentClass(active)}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  aria-pressed={filter.onlyAttention}
                  title={filter.onlyAttention ? "Also show what you have read" : "Show only unread items and items waiting on your answer, approval, or review"}
                  onClick={() => setFilter((current) => ({ ...current, onlyRequests: false, onlyAttention: !current.onlyAttention }))}
                  className={`inline-flex h-6 items-center justify-center gap-1.5 rounded-lg px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                    filter.onlyAttention
                      ? "bg-ink-900 text-white shadow-xs hover:bg-ink-800 dark:bg-ink-100 dark:text-ink-900 dark:hover:bg-white"
                      : "bg-white text-ink-700 shadow-2xs ring-1 ring-ink-200/90 hover:bg-ink-50 hover:text-ink-900 dark:bg-ink-800/70 dark:text-ink-200 dark:ring-ink-700 dark:hover:bg-ink-800 dark:hover:text-white"
                  }`}
                >
                  <span aria-hidden className="activity-check md:hidden" />
                  <span>Unread &amp; waiting</span>
                </button>
              </div>
            </div>

            {activity.isError && (
              <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                {messageOf(activity.error)}
                <button type="button" className={PRIMARY_BUTTON} onClick={() => void activity.refetch()}>Try again</button>
              </div>
            )}
            {unreadThreads && threadInbox.isError && (
              <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                {messageOf(threadInbox.error)}
                <button type="button" className={PRIMARY_BUTTON} onClick={() => void threadInbox.refetch()}>Try again</button>
              </div>
            )}
            {!unreadThreads && <section aria-label="Waiting on you" data-activity-day="Waiting on you" className={foldEmpty ? "max-md:hidden" : ""}>
              <div className="mb-2 flex flex-wrap items-center gap-2 px-0.5">
                <h2 className="flex items-center gap-2 text-[15px] font-semibold text-ink-900 @[34rem]:text-base dark:text-ink-100">
                  Waiting on you
                  <span className={`rounded-md px-1.5 text-sm leading-[22px] tabular-nums ${requestCount
                    ? "bg-signal-700 text-white dark:bg-signal-300 dark:text-ink-950"
                    : "bg-ink-100 text-ink-600 dark:bg-ink-800 dark:text-ink-300"}`}>
                    {requests.length !== requestCount && requestsReady ? `${requests.length} of ` : ""}{countText}
                  </span>
                </h2>
                <span className="ml-auto text-xs text-ink-500 max-[360px]:hidden dark:text-ink-400">
                  {requests.length > 1 && (requests[0]?.request?.urgent ? "Urgent first" : requests[0]?.request?.age && "Oldest first")}
                </span>
                <button
                  type="button"
                  aria-label={onlyRequests ? "Show all activity" : `Show only Waiting on you (${countText})`}
                  className={`${OUTLINE_BUTTON} max-[360px]:ml-auto`}
                  onClick={toggleRequests}
                >
                  {onlyRequests ? "Show all" : "Show only"}
                </button>
              </div>
              {questions.length > 0 && (
                <ul className={LIST_PANEL}>
                  {questions.map((row) => (
                    <ActivityRequestRow key={row.id} row={row} compact={compact} backHref={baseHash} onRegisterRow={registerRow} onOpenTask={openTaskFromList} />
                  ))}
                </ul>
              )}
              {mentions.length > 0 && (
                <ul aria-label="Mentions and messages" data-activity-mentions className={`${questions.length > 0 ? "mt-3" : ""} ${LIST_PANEL}`}>
                  {mentions.map((row) => (
                    <ActivityMentionRow key={row.id} row={row} senderOf={senderOf} onRegisterRow={registerRow} onOpenTask={openTaskFromList} />
                  ))}
                </ul>
              )}
              <LaterFoldSlot count={later.length} className={questions.length + mentions.length > 0 ? "mt-2" : ""}>
                <ul aria-label="Later" className={`mt-1 ${LIST_PANEL}`}>
                  {later.map((row) => <ActivityLaterRowSlot key={row.id} row={row} now={nowMs} onOpenTask={openTaskFromList} />)}
                </ul>
              </LaterFoldSlot>
            </section>}
            {!onlyRequests && timeline.length === 0 && !(unreadThreads ? threadInbox.isError : activity.isError) && (
              <div className={EMPTY_LIST}>
                {unreadThreads
                  ? threadInbox.data === undefined ? "Loading…" : "No unread threads."
                  : requestError ? "Some requests could not be loaded." : activity.isPending || !requestsReady || (!ready && !incomplete)
                    ? "Loading…" : describeEmptyActivityFilter(filter, filteredRows.length > 0)}
                {(filter.onlyAttention || filter.kind !== "all") && (
                  <div className="mt-3">
                    <button
                      type="button"
                      className={OUTLINE_BUTTON}
                      onClick={() => setFilter((current) => current.onlyAttention ? { ...current, onlyAttention: false } : { ...current, kind: "all" })}
                    >
                      {filter.onlyAttention ? "Show read" : "Show all types"}
                    </button>
                  </div>
                )}
              </div>
            )}
            <div className="activity-timeline space-y-4 md:mt-5 empty:hidden">
              {timeline.map((group) => (
                <section key={group.key} aria-label={group.label} data-activity-day={group.label}>
                  <h2 className="px-1 text-sm font-semibold text-ink-800 select-none dark:text-ink-200">{group.label}</h2>
                  <ul className={`mt-2 ${LIST_PANEL}`}>
                    {group.rows.map((row) => (
                      <ActivityRow key={row.id} row={row} onRegisterRow={registerRow} onOpenTask={openTaskFromList} onReportSeen={onReportSeen} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
            {hasOlder && (
              <div className="flex justify-center py-5">
                <button type="button" className={OUTLINE_BUTTON} disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
                  {activity.isFetchingNextPage ? "Loading…" : "Load older activity"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
