import { useInfiniteQuery, useQueries, useQuery, useQueryClient, type QueryFilters } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  ActorsResponse,
  ChannelsResponse,
  CredentialLimitDto,
  DocDto,
  MeResponse,
  MentionableActorDto,
  MessageDto,
  TaskDto,
  UsagePeriod,
  WorkspaceUsagePeriod,
} from "@pier/shared/protocol";

import { ACTIVITY_PAGE_SIZE } from "../activityFeed.ts";
import type { Api, DocsQuery } from "../api/client.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import type { DocCommentDraftStore } from "../docs/docCommentDrafts.ts";
import type { NewDocDraftStore } from "../docs/newDocDrafts.ts";
import type { DocEditDraftStore } from "../docs/docEditDrafts.ts";
import { originMessageBatches, timelineTaskRefBatches } from "../messages/activity.ts";
import type { DraftStore } from "../messages/drafts.ts";
import { catchUpLookedOn } from "../messages/timelineStore.ts";
import {
  getKeyboardViewportSnapshot,
  isCoarsePointer,
  isCompactViewport,
  isDesktopSidebarLayout,
  isDocSideCommentsLayout,
  subscribeCoarsePointer,
  subscribeCompactViewport,
  subscribeDesktopSidebarLayout,
  subscribeDocSideCommentsLayout,
  subscribeKeyboardViewport,
  type KeyboardViewportSnapshot,
} from "../pwa/viewport.ts";
import { placeFromHash, type Place } from "../routes.ts";
import {
  pinnedIdsFromServerChannels,
  pinnedIdsFromServerDms,
  type ChannelPinController,
  type ChannelPinTarget,
  type SidebarCollapsedState,
  type SidebarCollapsedStore,
  type SidebarSectionId,
} from "../sidebar.ts";
import { withPinnedAt } from "../sidebarOrder.ts";
import { LIVE_QUERY_STALE_TIME, queryPrefix } from "../sync/queryRefresh.ts";
import {
  applyPinnedDocOverrides,
  cachedDocListTitle,
  findCachedDoc,
  PINNED_DOCS_QUERY_KEY,
  type CachedDocTitle,
} from "../sync/docQueries.ts";
import {
  calendarDayKey,
  detectBrowserTimeZone,
  getDisplayTimeZonePreference,
  setDisplayTimeZonePreference,
  subscribeDisplayTimeZone,
} from "../time.ts";
import { whenStill } from "../scrollHold.ts";
import { hasRenamedActor, rememberFirstHandles } from "../agents/firstHandles.ts";
import { CLOSED_TASKS_FETCHED, OPEN_TASKS_FETCHED } from "../tasks/board.ts";
import { fetchOrder, freshestTasks } from "../tasks/freshest.ts";
import type { TaskOrigin } from "../tasks/newTask.ts";
import type { OwnReplies } from "../tasks/ownReplies.ts";
import type { BoardViewStore, TaskFormDraftStore } from "../tasks/taskFormDrafts.ts";

/** Who is signed in, and how they reach the server. */
export interface Session {
  readonly api: Api;
  readonly me: MeResponse["actor"];
  readonly drafts: DraftStore;
  readonly taskDrafts: TaskFormDraftStore;
  readonly docDrafts: DocEditDraftStore;
  readonly docCommentDrafts: DocCommentDraftStore;
  readonly newDocDrafts: NewDocDraftStore;
  readonly boardView: BoardViewStore;
  /** What was answered, decided or put off through `api`, on any part of the page. */
  readonly ownReplies: OwnReplies;
  readonly sidebarCollapsed: SidebarCollapsedStore;
  readonly channelPins: ChannelPinController;
  /** False while offline or while re-verifying `/api/me` after an outage. */
  readonly canSend: boolean;
  /** This part of the page shows what the browser kept, until the server has answered: it can only be looked at (`KeptPart`). */
  readonly fromKept?: boolean;
  readonly offline: boolean;
  /** Coalesces post-mutation invalidations with live-sync WS echoes (marks dirty only when offline/unverified). */
  refreshAfterMutation(...filters: QueryFilters[]): Promise<void>;
  /** Tells live sync whether the Board (which shows `background[].origin.tasks`) is currently mounted. */
  setBoardVisible(visible: boolean): void;
  reportNetworkFailure(): void;
  signOut(): void;
  /** This page signed in again under a new key: open the workspace anew under it, keeping saved drafts. */
  signedInAgain(): void;
}

/** All New Task entry points open the same lazy form. */
export interface TaskDialogRequest {
  readonly start: TaskOrigin;
  readonly finalFocus?: React.RefObject<HTMLElement | null> | undefined;
  onCreated?(ref: string): void;
}
export const NewTaskContext = createContext<(request: TaskDialogRequest) => void>(() => {});

export const SessionContext = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === undefined) throw new Error("Nobody is signed in here.");
  return session;
}

// Lists that change rarely or are announced by the event socket. `useLiveSync` marks them stale by these keys.
export function useServerVersion() {
  const { api } = useSession();
  return useQuery({ queryKey: ["version"], queryFn: () => api.version(), staleTime: LIVE_QUERY_STALE_TIME });
}
export function useChangelog(commit: string | undefined, enabled: boolean) {
  const { api } = useSession();
  return useQuery({
    queryKey: ["changelog", commit ?? null],
    queryFn: () => api.changelog(),
    enabled,
    staleTime: 60_000,
  });
}
export function useActors() {
  const { api, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  return useQuery({
    queryKey: ["actors"],
    queryFn: async () => {
      const response = await api.actors();
      // Avatars of renamed agents are drawn from their first handle (agents/firstHandles.ts).
      rememberFirstHandles(response.actors);
      const previous = queries.getQueryData<ActorsResponse>(["actors"])?.actors;
      // An agent rename emits only `actors:updated`; refresh handle-bearing lists so filters and labels stay in sync.
      if (previous !== undefined && hasRenamedActor(previous, response.actors)) {
        void refreshAfterMutation(
          queryPrefix("tasks"),
          queryPrefix("inbox"),
          queryPrefix("docs"),
          queryPrefix("wakes"),
          queryPrefix("threads"),
        );
      }
      return response;
    },
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
/** Those a mention in the conversation reaches. Under `actors`, so it goes stale with that list. */
export function useActorsIn(target: string, enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["actors", "in", target], queryFn: () => api.actors(target), enabled });
}
/** Keeps default staleTime since channel creation and guide edits emit only `conv:updated`, not `channels:updated`. */
export function useChannels() {
  const { api } = useSession();
  return useQuery({ queryKey: ["channels"], queryFn: () => api.channels() });
}
/** Open and archived visible channels for Manage -> Channels; keeps default staleTime for the same reason. */
export function useManagedChannels() {
  const { api } = useSession();
  return useQuery({ queryKey: ["channels", "manage"], queryFn: () => api.channels({ archived: "include" }) });
}
// An owner's settings: changed only from that page, which marks them stale itself.
export const COMPUTERS_QUERY = ["manage", "runners", "cached"] as const;
export function useRunners({ enabled = true, poll = true, cachedUsage = false } = {}) {
  const { api } = useSession();
  // Whether a computer is online changes without word from the server.
  return useQuery({
    queryKey: cachedUsage ? COMPUTERS_QUERY : ["manage", "runners"],
    queryFn: () => api.runners(cachedUsage ? "cached" : undefined),
    enabled,
    refetchInterval: enabled && poll ? 10_000 : false,
  });
}
/** Keeps default staleTime since admin-agent channel membership changes update `agent.channels` without emitting `actors:updated`. */
export function useManagedAgents(enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["manage", "agents"], queryFn: () => api.managedAgents(), enabled });
}
export function useChannelMembers(name: string, enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["manage", "members", name], queryFn: () => api.channelMembers(name), enabled: enabled && name !== "", staleTime: LIVE_QUERY_STALE_TIME });
}
export function useInbox() {
  const { api } = useSession();
  return useQuery({ queryKey: ["inbox"], queryFn: () => api.inbox(), staleTime: LIVE_QUERY_STALE_TIME });
}
/** Unread Docs for `#/docs` (`GET /api/inbox?kind=doc`), invalidated together with `["inbox"]`. */
export function useDocInbox(enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["inbox", "docs"], queryFn: () => api.inboxDocs(), enabled, staleTime: LIVE_QUERY_STALE_TIME });
}
/**
 * Threads with unread replies (`GET /api/inbox?kind=thread`), invalidated together with `["inbox"]`. The channel's reply
 * bars, the sidebar's thread marks and its Threads entry all read this one list, so they agree (T-655).
 */
export function useThreadInbox() {
  const { api } = useSession();
  return useQuery({ queryKey: ["inbox", "threads"], queryFn: () => api.inboxThreads(), staleTime: LIVE_QUERY_STALE_TIME });
}
/** How many threads the Threads page's All asks for at a time. */
const THREAD_HISTORY_PAGE_SIZE = 50;
/**
 * Every thread the reader follows, read or not, the latest reply first (`include_read=true&kind=thread`): the Threads
 * page's All (T-1241). Invalidated together with `["inbox"]`, so a thread read or replied to moves as it does elsewhere.
 */
export function useThreadHistory(enabled: boolean) {
  const { api } = useSession();
  return useInfiniteQuery({
    queryKey: ["inbox", "thread-history"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.activity({ kind: "thread", before: pageParam, limit: THREAD_HISTORY_PAGE_SIZE }),
    getNextPageParam: (lastPage) => lastPage.next_before ?? undefined,
    enabled,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
/** Participated threads, Tasks, and Docs (`include_read=true`), invalidated together with `["inbox"]`. */
export function useActivity() {
  const { api } = useSession();
  return useInfiniteQuery({
    queryKey: ["inbox", "activity"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.activity({ before: pageParam, limit: ACTIVITY_PAGE_SIZE }),
    getNextPageParam: (lastPage) => lastPage.next_before ?? undefined,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
export function useRuns() {
  const { api } = useSession();
  return useQuery({ queryKey: ["runs"], queryFn: () => api.runs(), staleTime: LIVE_QUERY_STALE_TIME });
}
// Agents' own wakes still to come (all visible conversations when `target` is omitted, or one conversation).
// Under `wakes`: each change to one leaves a line in the conversation, and the server announces that.
export function useWakes(target?: string, enabled = true) {
  const { api } = useSession();
  return useQuery({
    queryKey: target === undefined ? ["wakes", "all"] : ["wakes", target],
    queryFn: () => api.wakes(target),
    enabled,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
// Under `runs`: the server announces a change to either as a Run's.
export function useBackground(enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["runs", "background"], queryFn: () => api.background(), enabled, staleTime: LIVE_QUERY_STALE_TIME });
}

// Under `runs` as well: what an agent has spent and how its Runs stand change when a Run does, and rolling
// 24h/7d windows also age with the clock so these keep time-bounded staleness and resume fallback refresh.
export function useAgent(handle: string) {
  const { api } = useSession();
  return useQuery({ queryKey: ["runs", "agent", handle], queryFn: () => api.agent(handle), enabled: handle !== "" });
}

export function useAgentUsage(handle: string, period: UsagePeriod, group: string | null, enabled = true) {
  const { api } = useSession();
  return useQuery({
    queryKey: ["runs", "agent", handle, "usage", period, group],
    queryFn: () => api.agentUsage(handle, { period, group }),
    enabled: enabled && handle !== "",
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[2] === handle ? previous : undefined),
  });
}

/** Asks the computers to read transcripts, so it is not refreshed with every change of Runs, nor tried again. */
export function useAgentMcp(handle: string, enabled: boolean) {
  const { api } = useSession();
  return useQuery({ queryKey: ["agent-mcp", handle], queryFn: () => api.agentMcp(handle), enabled, retry: false, staleTime: 60_000 });
}

export function useWorkspaceUsage(period: WorkspaceUsagePeriod, timeZone: string, enabled = true) {
  const { api } = useSession();
  const now = useNow(enabled, 60_000);
  const today = calendarDayKey(new Date(now).toISOString(), timeZone) ?? "";
  return useQuery({
    queryKey: ["runs", "workspace-usage", period, timeZone, today],
    queryFn: () => api.workspaceUsage(period, timeZone),
    enabled,
    placeholderData: (previous) => previous,
  });
}

/**
 * Reads what is under `runs` again once the first of these limits has run out. The server announces a change to
 * Runs, and when nothing waited for the account no Run starts at that moment: the note would stay up past its time.
 */
export function useRefreshWhenLimitsEnd(limits: readonly CredentialLimitDto[]): void {
  const queries = useQueryClient();
  const first = Math.min(...limits.map((limit) => Date.parse(limit.until)));
  useEffect(() => {
    if (!Number.isFinite(first)) return;
    // A second late, so that the server has passed the time as well.
    const timer = setTimeout(() => void queries.invalidateQueries({ queryKey: ["runs"] }), Math.max(0, first - Date.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [first, queries]);
}

// Everything about Tasks is under the key `tasks`: a list added here is kept up to date by `tasks/changedRows.ts`.
export function useTasks(which: "open" | "closed") {
  const { api } = useSession();
  return useQuery({
    queryKey: ["tasks", which],
    queryFn: () => api.tasks(which, which === "open" ? OPEN_TASKS_FETCHED : CLOSED_TASKS_FETCHED),
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
/** Asked of the server on its own: the board's lists hold only the newest Tasks. */
export function useTasksWaitingOnMe() {
  const { api } = useSession();
  return useQuery({ queryKey: ["tasks", "waiting on me"], queryFn: () => api.tasksWaitingOnMe(), staleTime: LIVE_QUERY_STALE_TIME });
}
/** Every Task labelled `outcome=<doc>` (T-593), open or closed: the progress of the work the Doc is about. */
export function useOutcomeTasks(doc: string, enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["tasks", "outcome", doc.toUpperCase()], queryFn: () => api.tasksOfOutcome(doc), enabled, staleTime: LIVE_QUERY_STALE_TIME });
}
/**
 * Visible `done` Tasks with merged pull requests not live yet, however old: of this server's build, or of another
 * repository's deployments (T-1305), so asked of a server without a release manifest too. Re-queried when `tasks`
 * change, as when another repository's deployment is read, or the server commit moves.
 */
export function useTasksUndeployed(enabled = true) {
  const { api } = useSession();
  const discovery = useServerVersion().data;
  return useQuery({
    queryKey: ["tasks", "undeployed", discovery?.commit ?? null],
    queryFn: () => api.tasksUndeployed(),
    enabled: enabled && discovery !== undefined,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
export function useTask(ref: string, enabled = true) {
  const { api } = useSession();
  return useQuery({
    queryKey: ["tasks", "one", ref.toUpperCase()],
    queryFn: () => api.task(ref),
    enabled: enabled && ref !== "",
    staleTime: LIVE_QUERY_STALE_TIME,
  });
}
export function useTaskRefQueries(batches: readonly (readonly string[])[]) {
  const { api } = useSession();
  return useQueries({
    queries: batches.map((refs) => ({
      queryKey: ["tasks", "refs", refs.join(",")] as const,
      queryFn: () => api.tasksByRefs(refs),
      staleTime: LIVE_QUERY_STALE_TIME,
      placeholderData: (previousData: Awaited<ReturnType<Api["tasksByRefs"]>> | undefined) => previousData,
    })),
  });
}

/**
 * Visible Tasks tied to `messages` — both those created from a message in the
 * list (`tasksByOrigin`) and those named by projections and releases in it (`tasksByRef`).
 * Kept under the `["tasks", ...]` query key prefix so `task:updated` refreshes
 * every open or closed Task regardless of the board's newest-30 window. For messages the browser kept nothing is asked.
 */
export function useTimelineTasks(messages: readonly MessageDto[], extraRefs?: readonly string[]): {
  readonly tasksByOrigin: ReadonlyMap<string, readonly TaskDto[]>;
  readonly tasksByRef: ReadonlyMap<string, TaskDto>;
  /** False while the open list is loading, and once any list these came from failed to refresh. */
  readonly tasksFresh: boolean;
} {
  const { api, fromKept = false } = useSession();
  const originBatches = useMemo(() => (fromKept ? [] : originMessageBatches(messages)), [fromKept, messages]);
  const refBatches = useMemo(() => (fromKept ? [] : timelineTaskRefBatches(messages, extraRefs)), [fromKept, messages, extraRefs]);
  const open = useTasks("open");
  const waitingOnMe = useTasksWaitingOnMe();
  const closed = useTasks("closed");

  const originResults = useQueries({
    queries: originBatches.map(({ bucket, ids }) => ({
      queryKey: ["tasks", "origin", bucket, ids.join(",")] as const,
      queryFn: () => api.tasksByOrigin(ids),
      staleTime: LIVE_QUERY_STALE_TIME,
      placeholderData: (previousData: Awaited<ReturnType<Api["tasksByOrigin"]>> | undefined) => previousData,
    })),
  });
  const refResults = useTaskRefQueries(refBatches);

  const originStamp = originResults.map((result) => `${result.status}:${result.dataUpdatedAt}`).join(",");
  const refStamp = refResults.map((result) => `${result.status}:${result.dataUpdatedAt}`).join(",");
  const order = fetchOrder([...originResults, ...refResults, waitingOnMe, open, closed]);

  const maps = useMemo(() => {
    const loadedMessageIds = new Set(messages.map((message) => message.id));
    const freshest = freshestTasks([...originResults, ...refResults, waitingOnMe, open, closed]);
    const byRef = new Map<string, TaskDto>();
    const byOrigin = new Map<string, TaskDto[]>();
    const seenPerOrigin = new Map<string, Set<string>>();

    const addTask = (held: TaskDto, fromOriginQuery: boolean): void => {
      const ref = held.ref.toUpperCase();
      const task = freshest.get(ref) ?? held;
      if (!byRef.has(ref)) byRef.set(ref, task);
      if (task.origin_message_id !== null && (fromOriginQuery || loadedMessageIds.has(task.origin_message_id))) {
        let seen = seenPerOrigin.get(task.origin_message_id);
        if (seen === undefined) {
          seen = new Set<string>();
          seenPerOrigin.set(task.origin_message_id, seen);
        }
        if (!seen.has(ref)) {
          seen.add(ref);
          const list = byOrigin.get(task.origin_message_id) ?? [];
          list.push(task);
          byOrigin.set(task.origin_message_id, list);
        }
      }
    };

    for (const result of originResults) {
      for (const task of result.data?.tasks ?? []) addTask(task, true);
    }
    for (const result of refResults) {
      for (const task of result.data?.tasks ?? []) addTask(task, false);
    }
    for (const { data } of [waitingOnMe, open, closed]) {
      for (const task of data?.tasks ?? []) addTask(task, false);
    }

    return { tasksByOrigin: byOrigin, tasksByRef: byRef };
  }, [messages, open.data, waitingOnMe.data, closed.data, originStamp, refStamp, order]);
  return { ...maps, tasksFresh: open.data !== undefined && ![...originResults, ...refResults, waitingOnMe, open].some(({ isError }) => isError) };
}

// Everything about Docs is under the key `docs`: the server says only that some Doc changed.
export function useDocs() {
  const { api } = useSession();
  return useQuery({ queryKey: ["docs", "list"], queryFn: () => api.docs(), staleTime: LIVE_QUERY_STALE_TIME });
}
/** Lightweight pinned Doc list for the sidebar (`GET /api/docs?pinned=true`, omitting `status_line`). */
export function usePinnedDocs() {
  const { api } = useSession();
  return useQuery({ queryKey: PINNED_DOCS_QUERY_KEY, queryFn: () => api.docs({ pinned: true }), staleTime: LIVE_QUERY_STALE_TIME });
}
/** Reads a Doc's title and freshness from already-cached Doc lists (`["docs", "list", ...]`) without fetching. */
export function useCachedDocListTitle(docRef: string): CachedDocTitle | undefined {
  const queries = useQueryClient();
  const snapshotRef = useRef<CachedDocTitle | undefined>(undefined);
  const subscribe = useCallback(
    (onChange: () => void) =>
      queries.getQueryCache().subscribe((event) => {
        const [root, kind] = event.query.queryKey;
        if (root === "docs" && kind === "list") onChange();
      }),
    [queries],
  );
  return useSyncExternalStore(subscribe, () => {
    const next = cachedDocListTitle(queries, docRef);
    const prev = snapshotRef.current;
    if (prev?.title === next?.title && prev?.updatedAt === next?.updatedAt && prev?.fresh === next?.fresh) {
      return prev;
    }
    snapshotRef.current = next;
    return next;
  });
}
/**
 * The Docs of one Home or folder (including subfolders), asked of the server so that Docs older than the newest 200
 * are there too; nothing while `query` is undefined. Pins as `useDocPins` shows them.
 */
export function useFolderDocs(query: DocsQuery | undefined): {
  readonly docs: readonly DocDto[] | undefined;
  /** Asked and not answered yet. */
  readonly pending: boolean;
  readonly error: unknown;
} {
  const { api, channelPins } = useSession();
  const result = useQuery({
    queryKey: ["docs", "list", "folder", query?.folder, query?.home, query?.status],
    queryFn: () => api.docs(query),
    enabled: query !== undefined,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  const docs = result.data?.docs;
  const overrides = useSyncExternalStore(channelPins.subscribe, channelPins.getSnapshot);
  const shown = useMemo(
    () => (query === undefined || docs === undefined ? undefined : withDocPinOverrides(docs, overrides)),
    [docs, overrides, query],
  );
  return { docs: shown, pending: query !== undefined && result.isPending, error: query === undefined ? null : result.error };
}
export function useDoc(ref: string, enabled = true) {
  const { api } = useSession();
  return useQuery({ queryKey: ["docs", "one", ref], queryFn: () => api.doc(ref), enabled, staleTime: LIVE_QUERY_STALE_TIME });
}
/**
 * Reads a Doc's comments without advancing any read cursor (`peek=true`, T-1743). `DocPage` advances the human read
 * cursor once via `POST /api/docs/:ref/read`, avoiding the `peek` → `seen` double fetch. Keeps `staleTime: 0` so
 * revisiting a cached Doc still confirms `isFetchedAfterMount` before deciding wide-screen auto-open.
 */
export function useDocComments(ref: string) {
  const { api } = useSession();
  return useQuery({
    queryKey: ["docs", "comments", ref],
    queryFn: () => api.docComments(ref, { peek: true }),
    enabled: ref !== "",
    staleTime: 0,
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[2] === ref ? previous : undefined),
  });
}

const onHashChange = (notify: () => void): (() => void) => {
  window.addEventListener("hashchange", notify);
  window.addEventListener("popstate", notify);
  return () => {
    window.removeEventListener("hashchange", notify);
    window.removeEventListener("popstate", notify);
  };
};
const currentHash = (): string => location.hash;

export const useLocationHash = (): string => useSyncExternalStore(onHashChange, currentHash);

/** The place the URL names, or undefined. */
export const usePlace = (): Place | undefined => placeFromHash(useLocationHash());

const onVisibilityChange = (notify: () => void): (() => void) => {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
};
const isPageVisible = (): boolean => document.visibilityState === "visible";

/** False while the page is in a background tab or a minimized window. */
export const usePageVisible = (): boolean => useSyncExternalStore(onVisibilityChange, isPageVisible);

/** How often a page the owner looks on at asks for what is new (T-235): the server pushes nothing of it. */
export const LOOK_ON_REFRESH_MS = 15_000;

// Each tick covers all visible conversations, even when the owner has opened more than one pane.
const lookOnTimers = new WeakMap<Api, { users: number; timer: ReturnType<typeof setInterval> }>();

/**
 * While `active` and the page is in view, fetches every `LOOK_ON_REFRESH_MS` what is new in the open direct
 * conversations of two others, and once more whenever the page comes back into view.
 */
export function useLookOnRefresh(active: boolean): void {
  const { api } = useSession();
  const queries = useQueryClient();
  const visible = usePageVisible();
  const wasVisible = useRef(visible);
  useEffect(() => {
    const cameBack = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!active || !visible) return;
    const refresh = (): void =>
      void withFetchCause("poll", () => catchUpLookedOn(api, queries)).catch((error: unknown) => console.error("Fetching what is new failed:", error));
    let shared = lookOnTimers.get(api);
    if (!shared) {
      if (cameBack) refresh();
      shared = { users: 0, timer: setInterval(refresh, LOOK_ON_REFRESH_MS) };
      lookOnTimers.set(api, shared);
    }
    shared.users++;
    return () => {
      if (--shared.users === 0) {
        clearInterval(shared.timer);
        lookOnTimers.delete(api);
      }
    };
  }, [active, visible, api, queries]);
}

/** Current epoch milliseconds, refreshed periodically only while `active` and the page is in view. */
export function useNow(active: boolean, intervalMs = 15_000): number {
  const visible = usePageVisible();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !visible) return;
    setNow(Date.now());
    const timer = setInterval(() => whenStill(() => setNow(Date.now())), intervalMs);
    return () => clearInterval(timer);
  }, [active, visible, intervalMs]);
  return now;
}

/** True when the device's primary pointer is touch (`pointer: coarse`). */
export const useCoarsePointer = (): boolean => useSyncExternalStore(subscribeCoarsePointer, isCoarsePointer);

/** Current mobile software-keyboard state and visual viewport height (updated by `installVisualViewportSync`). */
export const useKeyboardViewport = (): KeyboardViewportSnapshot =>
  useSyncExternalStore(subscribeKeyboardViewport, getKeyboardViewportSnapshot);

/** True when the viewport is phone-width (`< 40rem`, matching Tailwind's `max-sm:`). */
export const useCompactViewport = (): boolean => useSyncExternalStore(subscribeCompactViewport, isCompactViewport);

/** True when the viewport docks the desktop left sidebar beside `<main>` (`>= 48rem`, 768px). */
export const useDesktopSidebarLayout = (): boolean =>
  useSyncExternalStore(subscribeDesktopSidebarLayout, isDesktopSidebarLayout);

/** True when the viewport places `DocPage` Comments in a right-hand column (`>= 72rem`) rather than below the text. */
export const useDocSideCommentsLayout = (): boolean =>
  useSyncExternalStore(subscribeDocSideCommentsLayout, isDocSideCommentsLayout);

/** Reactive browser display time zone preference (`null` = browser default) and effective IANA time zone. */
export function useDisplayTimeZone(): {
  readonly preference: string | null;
  readonly effective: string;
  readonly browser: string;
  setPreference(next: string | null): void;
} {
  const preference = useSyncExternalStore(subscribeDisplayTimeZone, getDisplayTimeZonePreference);
  const browser = detectBrowserTimeZone();
  const effective = preference ?? browser;
  return useMemo(
    () => ({
      preference,
      effective,
      browser,
      setPreference: setDisplayTimeZonePreference,
    }),
    [preference, effective, browser],
  );
}

/** Per-actor collapsible sidebar section state stored in browser `localStorage`. */
export function useSidebarCollapsed(): {
  readonly collapsed: SidebarCollapsedState;
  toggle(section: SidebarSectionId): void;
  setCollapsed(section: SidebarSectionId, next: boolean): void;
} {
  const { sidebarCollapsed } = useSession();
  const collapsed = useSyncExternalStore(sidebarCollapsed.subscribe, sidebarCollapsed.getSnapshot);
  return useMemo(
    () => ({
      collapsed,
      toggle: (section: SidebarSectionId) => sidebarCollapsed.toggle(section),
      setCollapsed: (section: SidebarSectionId, next: boolean) => sidebarCollapsed.setCollapsed(section, next),
    }),
    [collapsed, sidebarCollapsed],
  );
}

export type { ChannelPinTarget } from "../sidebar.ts";

const isPinnedTimestamp = (value: string | null | undefined): value is string =>
  typeof value === "string" && value !== "";

/** Personal pinned channels synchronized via `read_states.pinned_at` (`GET /api/channels` + `POST /api/conversations/:id/pin`). A pin the browser kept may have changed since: it cannot be turned yet. */
export function useChannelPins(): {
  readonly effectiveChannels: ChannelsResponse["channels"];
  readonly pinnedIds: readonly string[];
  isPinned(channelId: string | undefined): boolean;
  togglePin(channel: ChannelPinTarget, nextPinned?: boolean): void;
} {
  const { channelPins } = useSession();
  const { data: { channels } = {}, isPlaceholderData: fromKept } = useChannels();
  const overrides = useSyncExternalStore(channelPins.subscribe, channelPins.getSnapshot);
  const effectiveChannels = useMemo(() => {
    if (channels === undefined) return [];
    if (overrides.size === 0) return channels;
    return channels.map((channel) =>
      overrides.has(channel.id) ? withPinnedAt(channel, overrides.get(channel.id) ?? null) : channel,
    );
  }, [channels, overrides]);
  const pinnedIds = useMemo(() => pinnedIdsFromServerChannels(effectiveChannels), [effectiveChannels]);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  return useMemo(
    () => ({
      effectiveChannels,
      pinnedIds,
      isPinned: (channelId: string | undefined) => channelId !== undefined && pinnedSet.has(channelId),
      togglePin: fromKept ? () => undefined : channelPins.togglePin,
    }),
    [channelPins.togglePin, effectiveChannels, fromKept, pinnedIds, pinnedSet],
  );
}

/** Docs as pinned or unpinned here before the server has said so. */
function withDocPinOverrides(docs: readonly DocDto[], overrides: ReadonlyMap<string, string | null>): readonly DocDto[] {
  if (overrides.size === 0) return docs;
  return docs.map((doc) =>
    overrides.has(doc.conversation_id)
      ? withPinnedAt(doc, doc.status === "archived" ? null : (overrides.get(doc.conversation_id) ?? null))
      : doc,
  );
}

/** Applies optimistic Doc pin overrides from `channelPins` to an already-loaded Doc list without fetching. */
export function useDocPinOverrides(docs: readonly DocDto[] | undefined): readonly DocDto[] {
  const { channelPins } = useSession();
  const overrides = useSyncExternalStore(channelPins.subscribe, channelPins.getSnapshot);
  return useMemo(() => (docs === undefined ? [] : withDocPinOverrides(docs, overrides)), [docs, overrides]);
}

/** Personal pinned Docs synchronized via `read_states.pinned_at` (`GET /api/docs?pinned=true` + `POST /api/conversations/:id/pin`). */
export function useDocPins(): {
  readonly effectiveDocs: readonly DocDto[];
  readonly pinnedDocRefSet: ReadonlySet<string>;
  readonly loaded: boolean;
  isDocPinned(doc: Pick<DocDto, "conversation_id" | "status" | "pinned_at"> | undefined): boolean;
  togglePin(doc: ChannelPinTarget, nextPinned?: boolean): void;
} {
  const { channelPins } = useSession();
  const queries = useQueryClient();
  const pinnedDocs = usePinnedDocs().data?.docs;
  const overrides = useSyncExternalStore(channelPins.subscribe, channelPins.getSnapshot);
  const effectiveDocs = useMemo(
    () =>
      pinnedDocs === undefined
        ? []
        : applyPinnedDocOverrides(pinnedDocs, overrides, (conversationId) => findCachedDoc(queries, conversationId)),
    [pinnedDocs, overrides, queries],
  );
  const pinnedDocRefSet = useMemo(
    () =>
      new Set(
        effectiveDocs
          .filter((doc) => doc.status !== "archived" && isPinnedTimestamp(doc.pinned_at))
          .map((doc) => doc.ref.toUpperCase()),
      ),
    [effectiveDocs],
  );

  return useMemo(
    () => ({
      effectiveDocs,
      pinnedDocRefSet,
      loaded: pinnedDocs !== undefined,
      isDocPinned: (doc) => {
        if (doc === undefined || doc.status === "archived") return false;
        if (overrides.has(doc.conversation_id)) {
          return isPinnedTimestamp(overrides.get(doc.conversation_id));
        }
        return isPinnedTimestamp(doc.pinned_at);
      },
      togglePin: channelPins.togglePin,
    }),
    [channelPins.togglePin, effectiveDocs, overrides, pinnedDocRefSet, pinnedDocs],
  );
}

/** Personal pinned direct messages synchronized via `read_states.pinned_at` (`GET /api/actors` + `POST /api/conversations/:target/pin`). One the browser kept cannot be turned yet. */
export function useDmPins(): {
  readonly effectiveOthers: readonly MentionableActorDto[];
  readonly pinnedActorIds: readonly string[];
  isDmPinned(actorId: string | undefined): boolean;
  togglePin(dm: ChannelPinTarget, nextPinned?: boolean): void;
} {
  const { me, channelPins } = useSession();
  const { data: { actors } = {}, isPlaceholderData: fromKept } = useActors();
  const overrides = useSyncExternalStore(channelPins.subscribe, channelPins.getSnapshot);
  const effectiveOthers = useMemo(() => {
    if (actors === undefined) return [];
    const others = actors.filter((actor) => actor.id !== me.id);
    if (overrides.size === 0) return others;
    return others.map((actor) =>
      overrides.has(actor.id) ? withPinnedAt(actor, overrides.get(actor.id) ?? null) : actor,
    );
  }, [actors, me.id, overrides]);
  const pinnedActorIds = useMemo(() => pinnedIdsFromServerDms(effectiveOthers), [effectiveOthers]);
  const pinnedActorSet = useMemo(() => new Set(pinnedActorIds), [pinnedActorIds]);

  return useMemo(
    () => ({
      effectiveOthers,
      pinnedActorIds,
      isDmPinned: (actorId: string | undefined) => actorId !== undefined && pinnedActorSet.has(actorId),
      togglePin: fromKept ? () => undefined : channelPins.togglePin,
    }),
    [channelPins.togglePin, effectiveOthers, fromKept, pinnedActorIds, pinnedActorSet],
  );
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// An agent's memory, under `memory`: the server does not announce a push to it, so the page reads it again when asked.
// A file or a commit named by its hash never changes.
export function useAgentMemory(handle: string, enabled: boolean) {
  const { api } = useSession();
  return useQuery({ queryKey: ["memory", handle, "tree"], queryFn: () => api.agentMemory(handle), enabled });
}

export function useAgentMemoryFile(handle: string, rev: string, path: string) {
  const { api } = useSession();
  return useQuery({ queryKey: ["memory", handle, "file", rev, path], queryFn: () => api.agentMemoryFile(handle, rev, path), staleTime: Infinity });
}

export function useAgentMemoryLog(handle: string, rev: string) {
  const { api } = useSession();
  return useQuery({ queryKey: ["memory", handle, "log", rev], queryFn: () => api.agentMemoryLog(handle, rev), staleTime: Infinity });
}

export function useAgentMemoryCommit(handle: string, sha: string) {
  const { api } = useSession();
  return useQuery({ queryKey: ["memory", handle, "commit", sha], queryFn: () => api.agentMemoryCommit(handle, sha), staleTime: Infinity });
}
