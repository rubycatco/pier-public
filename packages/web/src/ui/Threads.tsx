import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";

import { BackLink, EMPTY_LIST, GROUP_ROWS, OUTLINE_BUTTON, PAGE_TITLE, PRIMARY_BUTTON, SEGMENT_GROUP, segmentClass } from "@pier/design/bits";

import { activityStepForKey, stepActivityTarget } from "../activityFeed.ts";
import { rememberActivityVisit, returningActivity, returnTarget } from "../activityReturn.ts";
import { openFrom } from "../backTo.ts";
import { buildHarbourWatchLog } from "../harbourWatch.ts";
import { answered } from "../kept/kept.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import {
  allThreadsPage,
  describeThreadsPage,
  liveThreadsPage,
  tasksOfThread,
  threadsForVisit,
  threadsPageQueue,
  type ThreadItem,
  type ThreadsPageItem,
} from "../messages/threadsPage.ts";
import { ALL_THREADS_HASH, isPlainLeftClick, THREADS_HASH, threadsViewHash } from "../routes.ts";
import { KeptPart } from "./KeptPart.tsx";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import { usePane, widePaneLayout } from "./PaneContext.ts";
import { messageOf, useActors, useChannels, useRuns, useSession, useThreadHistory, useThreadInbox } from "./session.ts";
import { useDocsForMe } from "./useDocsForMe.ts";
import { useReadReports } from "./TaskReports.tsx";
import { ThreadRow } from "./ThreadRow.tsx";
import { preloadNextFromThreads } from "./NextUnread.tsx";
import { useThreadRoots, useThreadsPageTasks } from "./useThreadsPageData.ts";
import { MAX_AVATARS, WorkingAgents } from "./WorkingAgents.tsx";

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

/** How many threads of the kept list are drawn: more than the tallest first screen shows (`KEPT_ROWS` in `kept/parts.ts`). */
const KEPT_SHOWN = 20;

/** Unread or All (T-1241): links, so either can be bookmarked; what is open beside the list stays open. */
function ThreadsViews({ all }: { readonly all: boolean }) {
  const here = typeof location === "undefined" ? THREADS_HASH : location.hash;
  return (
    <nav aria-label="Which threads to list" className={`${SEGMENT_GROUP} shrink-0 flex-nowrap`}>
      {[false, true].map((view) => (
        <a key={String(view)} href={threadsViewHash(here, view)} aria-current={view === all ? "page" : undefined} className={segmentClass(view === all)}>
          {view ? "All" : "Unread"}
        </a>
      ))}
    </nav>
  );
}

preloadNextFromThreads();

/**
 * Every thread with unread replies (T-1213) and every Doc with something unread for the reader (T-2172), the sidebar's
 * first entry: a list on the left and, on a wide screen, the
 * thread being read beside it, opened on the first one when the page opens. A thread read here stays in the list, as
 * read, until the page is opened again, and its foot offers the next unread one. j and k (or the arrows) move through
 * the list. On a phone a thread opens as a page whose back control returns here, where the list stood. `all` lists
 * every thread the reader follows instead, read ones too, the latest first, older ones a page at a time (T-1241); it has
 * no Docs.
 */
export function Threads({ all = false }: { readonly all?: boolean | undefined }) {
  const { api } = useSession();
  const inbox = useThreadInbox();
  const history = useThreadHistory(all);
  const runs = useRuns().data?.runs;
  const actors = useActors().data?.actors;
  const channels = useChannels().data?.channels;
  const { step, detail, open, wide } = usePane();
  // A Doc's row stands for the Doc and for its Discussion.
  const selected = detail?.kind === "conversation" ? detail.target : detail?.kind === "doc" ? detail.ref.toUpperCase() : undefined;
  const { read: readReports, onSeen: onReportSeen } = useReadReports();
  // Coming back from a thread a row opened on a phone: where the list stood, and that row (or the one in its place).
  const [returning] = useState(() => returningActivity(api));
  const forMe = useDocsForMe();
  // Both together: the rows would shift under the reader if the Docs came after the threads. Until both are there, the
  // threads the browser kept stay, if it kept any: it keeps no Docs.
  const known = answered(inbox) !== undefined && forMe.loaded;
  const queue = useMemo(
    () => (known ? threadsPageQueue(inbox.data?.entries, forMe.docs) : inbox.isPlaceholderData ? threadsPageQueue(inbox.data?.entries) : undefined),
    [known, inbox.data, inbox.isPlaceholderData, forMe.docs],
  );
  // What was shown keeps its place during the visit: the previous list goes into the next (`threadsForVisit`).
  // What the browser kept was not read on this visit: the server's list replaces it.
  const [shown, setShown] = useState<{ readonly queue: typeof queue; readonly items: readonly ThreadsPageItem[]; readonly fromKept: boolean }>({ queue: undefined, items: [], fromKept: false });
  const { fromKept } = shown;
  if (queue !== undefined && shown.queue !== queue) {
    const returnedTarget = wide ? undefined : returning?.target;
    const dropTarget =
      returnedTarget !== undefined && !shown.items.some((item) => item.target === returnedTarget && readReports.has(item.id))
        ? returnedTarget
        : undefined;
    setShown({ queue, fromKept: !known, items: threadsForVisit(fromKept ? [] : shown.items, queue, dropTarget) });
  }
  const everyThread = useMemo(() => allThreadsPage(history.data?.pages), [history.data]);
  // Of the kept list, only what the first screen shows is drawn: that is quick, and the server's list is on its way.
  const listed = useMemo(() => (fromKept ? shown.items.slice(0, KEPT_SHOWN) : shown.items), [fromKept, shown.items]);
  const candidates = all ? everyThread : listed;
  // What is unread, in either view.
  const summary = describeThreadsPage(shown.items);
  const source = all ? history : inbox;
  const loaded = all ? history.data !== undefined && !history.isPlaceholderData : known;
  const docsError = all ? null : forMe.error;
  const pageHash = all ? ALL_THREADS_HASH : THREADS_HASH;
  const privateChannels = useMemo(
    () => new Set((channels ?? []).flatMap((channel) => (channel.kind === "private" ? [channel.target] : []))),
    [channels],
  );
  const channelIds = useMemo(() => (channels === undefined ? undefined : new Map(channels.map((channel) => [channel.target, channel.id]))), [channels]);
  const watchLog = useMemo(
    () => (actors && runs ? buildHarbourWatchLog({ actors, runs, maxCritters: MAX_AVATARS }) : undefined),
    [actors, runs],
  );

  const listRef = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLAnchorElement>());
  // Rows that came near the list's view: only those ask for the message their thread is under.
  const [near, setNear] = useState<ReadonlySet<string>>(() => new Set());
  const watch = useRef<IntersectionObserver | null>(null);
  const register = useCallback((target: string, element: HTMLAnchorElement | null) => {
    const before = rows.current.get(target);
    if (before !== undefined && before !== element) watch.current?.unobserve(before);
    if (element === null) rows.current.delete(target);
    else {
      rows.current.set(target, element);
      watch.current?.observe(element);
    }
  }, []);
  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const observer = new IntersectionObserver((records) => {
      const came = records.flatMap((record) => {
        const target = record.isIntersecting && record.target instanceof HTMLElement ? record.target.dataset.threadRow : undefined;
        return target === undefined ? [] : [target];
      });
      if (came.length > 0) setNear((current) => (came.every((target) => current.has(target)) ? current : new Set([...current, ...came])));
    }, { root: list, rootMargin: "50% 0px" });
    watch.current = observer;
    for (const row of rows.current.values()) observer.observe(row);
    return () => {
      observer.disconnect();
      watch.current = null;
    };
  }, []);
  const [started, setStarted] = useState<{ readonly opening: string | undefined }>();
  // The rows ask for the messages their threads are under only once the thread being read has its own: it goes to
  // the server first, however long the list.
  const reading = selected ?? started?.opening;
  const [letGo, setLetGo] = useState(false);
  const threads = useMemo(() => candidates.filter((item): item is ThreadItem => item.kind === "thread"), [candidates]);
  const { roots, asking } = useThreadRoots(threads, near, !letGo, reading, channelIds);
  // A row read on this visit survives disappearing from the unread inbox. A deleted row must not.
  const items = useMemo(() => candidates.filter((item) => !roots.get(item.target)?.thread_deleted), [candidates, roots]);
  const targets = useMemo(() => items.map((item) => item.target), [items]);

  // On a wide screen the first thread opens once when the page does. The workspace chooses the layout.
  useEffect(() => {
    if (started !== undefined || !loaded) return;
    const first = items[0]?.target;
    const opening = wide && !open && first !== undefined ? first : undefined;
    setStarted({ opening });
    // In place of the page's own entry, so going back leaves Threads rather than closing what nobody opened.
    const link = rows.current.get(opening ?? "");
    if (link !== undefined) step(link.getAttribute("href")!);
  }, [started, wide, loaded, items, open, step]);
  // Let go once the rows near the view are known too, so their Tasks are asked for once, with all of theirs.
  if (!letGo && started !== undefined && (near.size > 0 || targets.length === 0) && (reading === undefined || !threads.some((item) => item.target === reading) || roots.has(reading))) {
    setLetGo(true);
  }
  // Their Tasks are asked for once the rows near the view have their messages, all together.
  const tasks = useThreadsPageTasks(roots, asking || !letGo);
  const shownRows = useMemo(
    () => liveThreadsPage(items, { runs, privateChannels, tasks: tasks.byRef, read: readReports }),
    [items, runs, privateChannels, tasks, readReports],
  );

  const pendingReturn = useRef(returning);
  useLayoutEffect(() => {
    const visit = pendingReturn.current;
    const list = listRef.current;
    if (visit === undefined || list === null || !loaded) return;
    pendingReturn.current = undefined;
    list.scrollTop = visit.scrollTop;
    rows.current.get(returnTarget(visit, targets) ?? "")?.focus({ preventScroll: true });
  }, [loaded, targets]);
  // Each view starts at its top.
  const viewShown = useRef(all);
  useLayoutEffect(() => {
    if (viewShown.current === all) return;
    viewShown.current = all;
    listRef.current?.scrollTo(0, 0);
  }, [all]);

  const openOutside = (event: MouseEvent<HTMLDivElement>) => {
    if (!isPlainLeftClick(event) || widePaneLayout() || listRef.current === null) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-thread-row]") : null;
    const target = link?.dataset.threadRow;
    const href = link?.getAttribute("href");
    if (link == null || target === undefined || !href?.startsWith("#/")) return;
    rememberActivityVisit(api, { hash: location.hash, target, index: targets.indexOf(target), scrollTop: listRef.current.scrollTop });
    event.preventDefault();
    openFrom(href, pageHash);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || isImeComposing(event)) return;
      const delta = activityStepForKey(event.key);
      const list = listRef.current;
      if (delta === undefined || targets.length === 0 || list === null || list.clientHeight === 0) return;
      if (document.querySelector(OPEN_BLOCKING_LAYER_SELECTOR) !== null) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && isEditableTarget(focused)) return;
      // The thread beside the list keeps its own keys; arrows step the list only from within it (or from nowhere).
      if (focused instanceof Element && focused.closest("[data-side-pane]")) return;
      if (event.key.startsWith("Arrow") && focused !== null && focused !== document.body && !list.contains(focused)) return;
      const current = focused instanceof HTMLElement && list.contains(focused) ? focused.dataset.threadRow : selected;
      const next = stepActivityTarget(targets, current, delta);
      const row = next === undefined ? undefined : rows.current.get(next);
      if (row === undefined) return;
      event.preventDefault();
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
      if (open && next !== selected) step(row.getAttribute("href")!);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [targets, selected, open, step]);

  return (
    <div className="@container/page flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <PageHeader>
        <BackLink {...TO_CHANNELS} />
        <h1 className={PAGE_TITLE}>Threads</h1>
        <ThreadsViews all={all} />
        {/* No width of its own on the line: it shortens rather than push who is at work onto a second line on a phone. */}
        {summary && <span className="min-w-0 flex-1 basis-0 truncate text-xs text-ink-500 tabular-nums dark:text-ink-400">{summary}</span>}
        {watchLog && watchLog.atWorkCount > 0 && <WorkingAgents log={watchLog} />}
      </PageHeader>
      <div ref={listRef} onClickCapture={openOutside} className="min-h-0 flex-1 overflow-y-auto px-2 py-2 sm:px-3">
        {source.isError && (
          <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            {messageOf(source.error)}
            <button type="button" className={PRIMARY_BUTTON} onClick={() => void source.refetch()}>Try again</button>
          </div>
        )}
        {docsError !== null && (
          <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            The Docs with something for you did not load. {messageOf(docsError)}
            <button type="button" className={PRIMARY_BUTTON} onClick={() => void forMe.retry()}>Try again</button>
          </div>
        )}
        {items.length === 0 ? (
          !source.isError && docsError === null && <div className={EMPTY_LIST}>{!loaded ? "Loading…" : all ? "No threads yet." : "No unread threads."}</div>
        ) : (
          <KeptPart when={!all && fromKept}><ul aria-label={all ? "All threads" : "Unread threads"} className={GROUP_ROWS}>
            {shownRows.map((row) => {
              const root = roots.get(row.target);
              return (
                <ThreadRow
                  key={row.id}
                  row={row}
                  root={root}
                  tasks={tasksOfThread(root?.id, row.entry.task_reports, tasks)}
                  tasksFresh={tasks.fresh}
                  selected={row.target === selected}
                  onRegister={register}
                  onReportSeen={onReportSeen}
                />
              );
            })}
          </ul></KeptPart>
        )}
        {all && history.hasNextPage && (
          <div className="flex justify-center py-5">
            <button type="button" className={OUTLINE_BUTTON} disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
              {history.isFetchingNextPage ? "Loading…" : "Show older threads"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
