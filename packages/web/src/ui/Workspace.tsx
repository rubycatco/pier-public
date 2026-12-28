import { QueryClientProvider, useQuery, useQueryClient, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";

import {
  DOC_REF_PATTERN,
  inboxAttention,
  type ActorsResponse,
  type ChannelsResponse,
  type MeResponse,
} from "@pier/shared/protocol";
import { ALERT, NOTICE_BAR, PRIMARY_BUTTON, QUIET_BUTTON } from "@pier/design/bits";
import { KitProvider, reportFailure } from "@pier/design/kit";

import type { LeavePage, SignOutReason } from "../App.tsx";
import { createApi, type Api } from "../api/client.ts";
import { rememberSignIn } from "../api/signIn.ts";
import { signedInAgainSince } from "../api/signInLock.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import { createDocCommentDraftStore, type DocCommentDraftStore } from "../docs/docCommentDrafts.ts";
import { createNewDocDraftStore, type NewDocDraftStore } from "../docs/newDocDrafts.ts";
import {
  createDocEditDraftStore,
  type DocEditDraftStore,
} from "../docs/docEditDrafts.ts";
import { createDraftStore, draftStorageKey, type DraftStore } from "../messages/drafts.ts";
import { PierRefsContext } from "../messages/Markdown.tsx";
import type { RefMarks } from "../tasks/refMarks.ts";
import { channelNamesFromList } from "../messages/pierRefs.ts";
import type { Timeline } from "../messages/timeline.ts";
import { refreshEverything, timelineKey } from "../messages/timelineStore.ts";
import { createPageQueryClient, patchQueryData, queryPrefix } from "../sync/queryRefresh.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import {
  applyBeaconFavicon,
  deriveBeaconFaviconState,
  restoreStaticFavicon,
} from "../pwa/beaconFavicon.ts";
import {
  createConnectivityController,
  installForegroundResume,
  type ConnectivityController,
} from "../pwa/connectivity.ts";
import { createHarbourChimeTracker, harbourChimePlayer } from "../pwa/harbourChime.ts";
import { serverClock } from "../serverClock.ts";
import { renamedHash, renamedTarget } from "../channels/renamed.ts";
import { useFollowRenamedAgents } from "./followRenamedAgents.ts";
import { navigateHash, streamOf } from "../routes.ts";
import { asksOfMe } from "../tasks/board.ts";
import { boardNavigation } from "../tasks/boardNavigation.ts";
import { answered, keepLists, type Kept } from "../kept/kept.ts";
import { loadSessionKey, SESSION_KEY } from "../session.ts";
import { crewOn } from "../skyCrew.ts";
import { calendarDateParts } from "../time.ts";
import { topBar } from "../topBar.ts";
import { setCrew } from "../windowSky.ts";
import {
  createChannelPinController,
  createSidebarCollapsedStore,
  sidebarCollapsedStorageKey,
  type ChannelPinController,
  type SidebarCollapsedStore,
} from "../sidebar.ts";
import { withPinnedAt } from "../sidebarOrder.ts";
import { applyDocPinSettled, getServerDocPinnedAt, PINNED_DOCS_QUERY_KEY } from "../sync/docQueries.ts";
import { useLiveSync } from "../sync/useLiveSync.ts";
import { createOwnReplies } from "../tasks/ownReplies.ts";
import {
  createBoardViewStore,
  createTaskFormDraftStore,
  taskFormDraftStorageKey,
  type BoardViewStore,
  type TaskFormDraftStore,
} from "../tasks/taskFormDrafts.ts";
import { WorkspacePanes } from "./WorkspacePanes.tsx";
import { useCommandSurfaces } from "./CommandHost.tsx";
import { Conversation } from "./Conversation.tsx";
import { ImagePreviewProvider } from "./ImagePreview.tsx";
import { KeyboardShortcutsProvider, ShortcutsDialog } from "./KeyboardShortcuts.tsx";
import { LazyActivityPage, LazyPlaceView, LazyThreadsPage, preloadActivity } from "./LazyRoutes.tsx";
import { MobileBottomNav } from "./MobileBottomNav.tsx";
import { PageSkyAhead } from "./PageSky.tsx";
import { useDeviceNotifications } from "./PushSettings.tsx";
import { LazyRefMarks, LazySignInNotices } from "./LazyPanels.tsx";
import { RefMarksContext } from "./RefStub.tsx";
import { DecisionContextHost } from "./decisionContextOpen.tsx";
import { useLanding } from "./useLanding.ts";
import { useSessionDeadline } from "./useSessionDeadline.ts";
import { ReleaseDialog, StaleReleaseBanner } from "./ReleaseInfo.tsx";
import {
  messageOf,
  NewTaskContext,
  SessionContext,
  useChannels,
  useDesktopSidebarLayout,
  useDisplayTimeZone,
  useInbox,
  useLocationHash,
  usePageVisible,
  usePlace,
  useRuns,
  useSession,
  useTasksWaitingOnMe,
  type Session,
} from "./session.ts";
import { useNeedsNow } from "./useNeedsNow.ts";
import { updateBadge } from "../pwa/pushBinding.ts";
import { useSameValue } from "./sameValue.ts";
import { Sidebar } from "./Sidebar.tsx";

export interface WorkspaceProps {
  readonly initialMe: MeResponse;
  readonly sessionKey: string;
  readonly onLeave: LeavePage;
  /** What this browser kept, drawn until the server answers. The server has not confirmed `initialMe` then. */
  readonly kept?: Kept | undefined;
  /** Cannot reach the server, and has nothing to show here: the drafts saved on this device, as without anything kept. */
  readonly onShowDrafts: (sessionKey: string) => void;
}

const newQueryClient = (me: MeResponse, kept: Kept | undefined): QueryClient => {
  const client = createPageQueryClient(kept);
  client.setQueryData<MeResponse>(["me"], me);
  return client;
};

/** Everything a signed-in user sees. */
export function Workspace({ initialMe, sessionKey, onLeave, kept, onShowDrafts }: WorkspaceProps) {
  const initialActor = initialMe.actor;
  const sessionExpiresAt = initialMe.session_expires_at;
  const [queries] = useState(() => newQueryClient(initialMe, kept));
  const opening = kept?.opening;
  const [drafts] = useState(() => createDraftStore({ actorId: initialActor.id, sessionKey }));
  const [taskDrafts] = useState(() => createTaskFormDraftStore({ actorId: initialActor.id, sessionKey }));
  const [docDrafts] = useState(() => createDocEditDraftStore({ actorId: initialActor.id, sessionKey }));
  const [docCommentDrafts] = useState(() => createDocCommentDraftStore({ actorId: initialActor.id, sessionKey }));
  const [newDocDrafts] = useState(() => createNewDocDraftStore({ actorId: initialActor.id, sessionKey }));
  const [boardView] = useState(createBoardViewStore);
  const [sidebarCollapsed] = useState(() => createSidebarCollapsedStore({ actorId: initialActor.id }));
  const apiRef = useRef<Api | undefined>(undefined);
  const connectivityRef = useRef<ConnectivityController | undefined>(undefined);
  const liveRefreshRef = useRef<(() => void) | undefined>(undefined);
  const mutationRefreshRef = useRef<((...filters: QueryFilters[]) => Promise<void>) | undefined>(undefined);
  const refreshAfterPin = (...filters: QueryFilters[]): void => {
    const run = mutationRefreshRef.current;
    if (run !== undefined) {
      void run(...filters);
      return;
    }
    const refetchType = connectivityRef.current?.getSnapshot().canSend === false ? "none" : "active";
    for (const filter of filters) void queries.invalidateQueries({ ...filter, refetchType });
  };
  const leftRef = useRef(false);
  // The sign-in this page runs under: a new key when the same person signs in again, here or in another tab.
  const signedInKey = useRef(sessionKey);
  const [deadline, setDeadline] = useState({ key: sessionKey, expiresAt: sessionExpiresAt });
  const [channelPins] = useState(() => {
    const pinKind = (target: { readonly kind?: string | undefined; readonly target: string }): "dm" | "doc" | "channel" =>
      target.kind === "dm" || target.target.startsWith("@")
        ? "dm"
        : target.kind === "doc" || DOC_REF_PATTERN.test(target.target)
          ? "doc"
          : "channel";
    return createChannelPinController({
      getServerPinnedAt: (id, target) => {
        if (pinKind(target) === "dm") {
          return queries.getQueryData<ActorsResponse>(["actors"])?.actors.find((entry) => entry.id === id)?.pinned_at;
        }
        const channel = queries.getQueryData<ChannelsResponse>(["channels"])?.channels.find((entry) => entry.id === id);
        if (channel !== undefined) return channel.pinned_at;
        return getServerDocPinnedAt(queries, id);
      },
      sendPin: (id, pinned, target) => {
        const currentApi = apiRef.current;
        if (currentApi === undefined) throw new Error("Session API is not ready.");
        return currentApi.setChannelPinned(pinKind(target) === "dm" ? target.target : id, { pinned });
      },
      onSettled: async (id, pinnedAt, target) => {
        const kind = pinKind(target);
        const root = kind === "dm" ? "actors" : kind === "doc" ? "docs" : "channels";
        const wasFetching = queries.isFetching({ queryKey: [root] }) > 0;
        if (wasFetching) await queries.cancelQueries({ queryKey: [root] });
        if (kind === "dm") {
          patchQueryData<ActorsResponse>(queries, ["actors"], (prev) =>
            prev && { ...prev, actors: prev.actors.map((entry) => (entry.id === id ? withPinnedAt(entry, pinnedAt) : entry)) },
          );
          refreshAfterPin(...(wasFetching ? [queryPrefix("actors"), queryPrefix("inbox")] : [queryPrefix("inbox")]));
          return;
        }
        if (kind === "doc") {
          const needsPinnedRefresh = applyDocPinSettled(queries, id, pinnedAt);
          refreshAfterPin(
            ...(wasFetching
              ? [queryPrefix("docs"), queryPrefix("inbox")]
              : needsPinnedRefresh
                ? [{ queryKey: PINNED_DOCS_QUERY_KEY, exact: true }, queryPrefix("inbox")]
                : [queryPrefix("inbox")]),
          );
          return;
        }
        patchQueryData<ChannelsResponse>(queries, ["channels"], (prev) =>
          prev && { ...prev, channels: prev.channels.map((entry) => (entry.id === id ? withPinnedAt(entry, pinnedAt) : entry)) },
        );
        if (wasFetching) refreshAfterPin(queryPrefix("channels"));
      },
      onFailed: (target, attemptedPinned, error) => {
        const kind = pinKind(target);
        refreshAfterPin(queryPrefix(kind === "dm" ? "actors" : kind === "doc" ? "docs" : "channels"));
        reportFailure(attemptedPinned ? `Could not pin ${target.target}` : `Could not unpin ${target.target}`, messageOf(error));
      },
    });
  });

  /** False when the page has ended already. What was written stays on this device. */
  const end = useCallback((): boolean => {
    if (leftRef.current) return false;
    leftRef.current = true;
    connectivityRef.current?.dispose();
    for (const store of [drafts, taskDrafts, docDrafts, docCommentDrafts, newDocDrafts]) store.dispose({ clearPersisted: false });
    boardView.dispose();
    channelPins.dispose();
    restoreStaticFavicon(document);
    return true;
  }, [boardView, channelPins, docCommentDrafts, docDrafts, drafts, newDocDrafts, taskDrafts]);
  const leave = useCallback(
    (reason: SignOutReason, key = signedInKey.current) => {
      if (end()) onLeave(reason, key, initialActor.id);
    },
    [end, initialActor.id, onLeave],
  );
  const showDrafts = useCallback(() => {
    if (end()) onShowDrafts(signedInKey.current);
  }, [end, onShowDrafts]);
  const refused = useCallback((key?: string) => leave("refused", key), [leave]);
  const switched = useCallback(() => leave("changed"), [leave]);
  const asked = useCallback(() => leave("asked"), [leave]);
  useSessionDeadline(deadline.key, deadline.expiresAt, refused);

  const verified = useCallback(async (key: string, me: MeResponse): Promise<void> => {
    if (!(await rememberSignIn(key, me))) throw new Error("This sign-in has changed.");
    if (me.actor.id !== initialActor.id) return switched();
    if (me.session_expires_at !== undefined) {
      setDeadline(old => old.key === key && old.expiresAt === me.session_expires_at ? old : { key, expiresAt: me.session_expires_at });
    }
  }, [initialActor.id, switched]);

  // A refusal always belongs to the key the request sent. The page may already be running under its renewal.
  const api = useMemo(() => createApi(undefined, {
    sessionKey,
    actorId: initialActor.id,
    opening,
    onUnauthenticated: refused,
    onSessionChanged: switched,
    onVerified: verified,
  }), [refused, switched, verified, initialActor.id, opening, sessionKey]);
  apiRef.current = api;
  useEffect(() => keepLists(queries, () => {
    const key = api.sessionKey();
    return key === undefined ? undefined : { sessionKey: key, actorId: initialActor.id };
  }, kept), [api, initialActor.id, kept, queries]);

  const signedInAgain = useCallback(() => {
    const key = api.sessionKey();
    if (key === undefined) return switched();
    if (key === signedInKey.current || leftRef.current) return;
    signedInKey.current = key;
    setDeadline({ key, expiresAt: undefined });
    void queries.invalidateQueries({ queryKey: ["me"] });
  }, [api, queries, switched]);

  const [connectivity] = useState(() => {
    let answer: MeResponse | undefined;
    let early = kept?.asked;
    /** The first time it is the answer the page began to ask for before it was drawn. */
    const ask = async (): Promise<MeResponse> => {
      const first = early;
      early = undefined;
      if (first === undefined) return api.me();
      await first.then((me) => verified(sessionKey, me));
      return first;
    };
    return createConnectivityController({
      expectedActorId: initialActor.id,
      initialBrowserOnline: typeof navigator === "undefined" ? true : navigator.onLine !== false,
      unconfirmed: opening !== undefined,
      fetchMe: async () => (answer = await ask()).actor,
      onVerified: (who) => {
        queries.setQueryData<MeResponse>(["me"], (old) => ({ ...old, ...answer, actor: who }));
        // What waited for this now goes, and it is all of what the page shows.
        if (opening?.confirmed()) return;
        if (liveRefreshRef.current !== undefined) {
          liveRefreshRef.current();
        } else {
          void withFetchCause("verified", () => refreshEverything(api, queries)).catch(() => undefined);
        }
      },
      onActorChanged: switched,
      onUnauthenticated: refused,
    });
  });
  connectivityRef.current = connectivity;

  useEffect(() => {
    const onOnline = (): void => connectivity.setBrowserOnline(true);
    const onOffline = (): void => connectivity.setBrowserOnline(false);
    const follow = (): void => {
      const key = signedInKey.current;
      const current = loadSessionKey();
      if (current === key) return;
      if (current === undefined) return switched();
      // The other tab publishes its key and hint under the sign-in lock. Give it time to finish both.
      void signedInAgainSince(key, initialActor.id).then(again => {
        if (leftRef.current || key !== signedInKey.current) return;
        if (again) signedInAgain();
        else switched();
      });
    };
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || (event.key === SESSION_KEY && event.newValue === null)) return switched();
      if (event.key === SESSION_KEY) return follow();
      if (event.key === draftStorageKey(initialActor.id)) {
        drafts.reloadFromStorage();
      } else if (event.key === taskFormDraftStorageKey(initialActor.id)) {
        taskDrafts.reloadFromStorage();
      } else if (event.key === sidebarCollapsedStorageKey(initialActor.id)) {
        sidebarCollapsed.reloadFromStorage();
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("storage", onStorage);
    follow();
    if (opening?.mayWrite() === false) void connectivity.verifyNow();
    const stopResume = installForegroundResume(() => {
      follow();
      if (typeof navigator !== "undefined") {
        connectivity.setBrowserOnline(navigator.onLine !== false);
      }
      void connectivity.verifyNow();
    });
    return () => {
      stopResume();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("storage", onStorage);
    };
  }, [connectivity, drafts, initialActor.id, opening, signedInAgain, switched, sidebarCollapsed, taskDrafts]);

  return (
    <QueryClientProvider client={queries}>
      <SignedIn
        api={api}
        initialActor={initialActor}
        drafts={drafts}
        taskDrafts={taskDrafts}
        docDrafts={docDrafts}
        docCommentDrafts={docCommentDrafts}
        newDocDrafts={newDocDrafts}
        boardView={boardView}
        sidebarCollapsed={sidebarCollapsed}
        channelPins={channelPins}
        connectivity={connectivity}
        liveRefreshRef={liveRefreshRef}
        mutationRefreshRef={mutationRefreshRef}
        kept={kept}
        onShowDrafts={showDrafts}
        onRefused={refused}
        onSignOut={asked}
        onSignedInAgain={signedInAgain}
      />
    </QueryClientProvider>
  );
}

interface SignedInProps {
  readonly api: Api;
  readonly initialActor: MeResponse["actor"];
  readonly drafts: DraftStore;
  readonly taskDrafts: TaskFormDraftStore;
  readonly docDrafts: DocEditDraftStore;
  readonly docCommentDrafts: DocCommentDraftStore;
  readonly newDocDrafts: NewDocDraftStore;
  readonly boardView: BoardViewStore;
  readonly sidebarCollapsed: SidebarCollapsedStore;
  readonly channelPins: ChannelPinController;
  readonly connectivity: ConnectivityController;
  readonly liveRefreshRef: MutableRefObject<(() => void) | undefined>;
  readonly mutationRefreshRef: MutableRefObject<((...filters: QueryFilters[]) => Promise<void>) | undefined>;
  readonly kept: Kept | undefined;
  onShowDrafts(): void;
  onRefused(key?: string): void;
  onSignOut(): void;
  onSignedInAgain(): void;
}

function SignedIn({
  api,
  initialActor,
  drafts,
  taskDrafts,
  docDrafts,
  docCommentDrafts,
  newDocDrafts,
  boardView,
  sidebarCollapsed,
  channelPins,
  connectivity,
  liveRefreshRef,
  mutationRefreshRef,
  kept,
  onShowDrafts,
  onRefused,
  onSignOut,
  onSignedInAgain,
}: SignedInProps) {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api.me(),
    initialData: { actor: initialActor },
  });
  const actor = me.data?.actor;

  const subscribeConnectivity = useCallback((notify: () => void) => connectivity.subscribe(notify), [connectivity]);
  const getConnectivity = useCallback(() => connectivity.getSnapshot(), [connectivity]);
  const { canSend, offline } = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const reportNetworkFailure = useCallback(() => connectivity.markServerUnreachable(), [connectivity]);
  const [ownReplies] = useState(createOwnReplies);
  const noted = useMemo(() => ownReplies.note(api), [ownReplies, api]);
  const { liveness, initialSyncReady, invalidateAfterMutation, setBoardVisible } = useLiveSync(noted, onRefused, {
    shouldSync: () => connectivity.getSnapshot().canSend,
    offline,
    refreshRef: liveRefreshRef,
    onLivenessChange: (next) => connectivity.setLiveness(next),
    onInitialSyncReady: () => kept?.opening.connected(),
    onSyncFailed: (what, error) => reportFailure(what, messageOf(error)),
  });
  mutationRefreshRef.current = invalidateAfterMutation;
  // The socket is opened first (`useLiveSync`), and connects while what was kept is drawn: every read waits for both.
  const [socketOpened, setSocketOpened] = useState(false);
  useEffect(() => setSocketOpened(true), []);

  const session = useMemo<Session | undefined>(
    () =>
      actor === undefined || actor.id !== initialActor.id
        ? undefined
        : {
            api: noted,
            me: actor,
            drafts,
            taskDrafts,
            docDrafts,
            docCommentDrafts,
            newDocDrafts,
            boardView,
            ownReplies,
            sidebarCollapsed,
            channelPins,
            canSend,
            offline,
            refreshAfterMutation: invalidateAfterMutation,
            setBoardVisible,
            reportNetworkFailure,
            signOut: onSignOut,
            signedInAgain: onSignedInAgain,
          },
    [actor, noted, boardView, ownReplies, canSend, channelPins, docCommentDrafts, docDrafts, drafts, initialActor.id, invalidateAfterMutation, newDocDrafts, offline, onSignOut, onSignedInAgain, reportNetworkFailure, setBoardVisible, sidebarCollapsed, taskDrafts],
  );

  if (session === undefined || !(kept === undefined ? initialSyncReady : socketOpened)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
        {me.error === null ? (
          <p className="text-sm text-ink-500">Loading…</p>
        ) : (
          <>
            <p role="alert" className={ALERT}>
              {messageOf(me.error)}
            </p>
            <div className="flex gap-2">
              <button type="button" className={PRIMARY_BUTTON} onClick={() => void me.refetch()}>
                Try again
              </button>
              <button type="button" className={QUIET_BUTTON} onClick={onSignOut}>
                Sign out
              </button>
            </div>
          </>
        )}
      </div>
    );
  }
  return (
    <SessionContext value={session}>
      <KitProvider>
        <ImagePreviewProvider>
          <Shell liveness={liveness} kept={kept?.opening.mayWrite() === false ? kept : undefined} onShowDrafts={onShowDrafts} />
        </ImagePreviewProvider>
      </KitProvider>
    </SessionContext>
  );
}

function Shell({ liveness, kept, onShowDrafts }: {
  readonly liveness: Liveness;
  /** Until the server has confirmed the reader, what there is to show. */
  readonly kept: Kept | undefined;
  onShowDrafts(): void;
}) {
  // Subscribe at the shell root so changing the display time zone (here or in another tab) re-renders every visible timestamp.
  useDisplayTimeZone();
  const { me, offline, drafts, boardView } = useSession();
  const desktopSidebar = useDesktopSidebarLayout();
  const channelsQuery = useChannels();
  const channelsList = channelsQuery.data?.channels;
  // The list changes with every message sent somewhere. A new set of the same names would parse every text on the page again.
  const knownChannels = useSameValue(useMemo(() => channelNamesFromList(channelsList), [channelsList]));
  const pierRefsContext = useMemo(
    () => ({ knownChannels, myHandle: me.handle }),
    [knownChannels, me.handle],
  );
  const inboxQuery = useInbox();
  const inbox = inboxQuery.data;
  const runsQuery = useRuns();
  const runsList = runsQuery.data?.runs;
  const waitingOnMeQuery = useTasksWaitingOnMe();
  // Each thing a Task asks the reader waits, counts and rings on its own.
  const waitingOnMeTasks = useMemo(() => waitingOnMeQuery.data?.tasks.flatMap((task) => asksOfMe(task, me.handle)), [waitingOnMeQuery.data, me.handle]);
  const { place, hash: placeHash, resolving: resolvingMobileLanding } = useLanding({
    rawHash: useLocationHash(),
    place: usePlace(),
    desktop: desktopSidebar,
    boardView,
    lists: { inbox: inboxQuery, waiting: waitingOnMeQuery, channels: channelsQuery, waitingOnMe: (tasks) => tasks?.flatMap((task) => asksOfMe(task, me.handle)) },
  });
  const boardLink = boardNavigation(boardView, waitingOnMeTasks, inbox);
  const crew = offline || liveness === "offline" ? undefined : crewOn(calendarDateParts(new Date()), runsList, waitingOnMeTasks, inbox);
  useEffect(() => {
    setCrew(crew);
    return () => setCrew(undefined);
  }, [crew?.working, crew?.waiting]);
  const pageVisible = usePageVisible();
  // The title, the badge, the tab's mark and the chime tell of now.
  const needs = useNeedsNow(inboxQuery, waitingOnMeQuery, waitingOnMeTasks);
  const attention = inboxAttention(needs.inbox);
  const deviceNotifications = useDeviceNotifications();
  const [chimeTracker] = useState(() => createHarbourChimeTracker());
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileMoreTriggerRef = useRef<HTMLButtonElement>(null);
  const [menuFocusOrigin, setMenuFocusOrigin] = useState<"desktop" | "mobile">("desktop");
  const activeMenuTriggerRef = menuFocusOrigin === "mobile" ? mobileMoreTriggerRef : accountTriggerRef;
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [changelogFromMenu, setChangelogFromMenu] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsFromMenu, setShortcutsFromMenu] = useState(false);
  const commands = useCommandSurfaces(place, () => (setShortcutsFromMenu(false), setShortcutsOpen(true)));

  useEffect(preloadActivity, []);

  const queries = useQueryClient();
  // A channel was renamed: what is kept under its old name moves to the new one, and so does the page, unless both
  // names hold a draft for the conversation it shows (neither is written over; the old address still works).
  // Never redirect an open tab whose loaded conversation id is no longer in `channelsNow` (e.g. an archived channel
  // whose name was later reused and renamed by another channel).
  const channelsNow = answered(channelsQuery)?.channels;
  useEffect(() => {
    if (channelsNow === undefined) return;
    for (const target of drafts.targets()) {
      const renamed = renamedTarget(target, channelsNow);
      if (renamed !== undefined) drafts.adopt(target, renamed);
    }
    const shown = place?.kind === "conversation" ? place.target : undefined;
    const hash = renamedHash(location.hash, channelsNow);
    if (shown === undefined || hash === undefined) return;
    const heldConversation = queries.getQueryData<Timeline>(timelineKey(streamOf(shown)))?.conversation;
    if (heldConversation !== undefined && !channelsNow.some((channel) => channel.id === heldConversation.id)) {
      return;
    }
    const renamed = renamedTarget(shown, channelsNow);
    const stream = renamedTarget(streamOf(shown), channelsNow);
    const clear = (renamed === undefined || drafts.adopt(shown, renamed)) && (stream === undefined || drafts.adopt(streamOf(shown), stream));
    if (clear) navigateHash(hash, "replace");
  }, [channelsNow, drafts, place, queries]);

  // An agent was renamed (T-752): as a channel above, its drafts and the page move to its handle now.
  useFollowRenamedAgents(drafts, place?.kind === "conversation" ? place.target : undefined);

  // A summary cut at 99 says so (`N+`); the device's badge is set only from a loaded inbox, never cleared for a failure.
  useEffect(() => {
    document.title = attention.count > 0 ? `(${attention.count}${attention.capped ? "+" : ""}) Pier` : "Pier";
    if (needs.inbox && !offline) void updateBadge(navigator, attention.count);
  }, [attention.capped, attention.count, needs.inbox, offline]);

  const hasBeaconData = needs.inbox !== undefined || runsList !== undefined || needs.waitingOnMeTasks !== undefined;
  const beaconState = useMemo(
    () => deriveBeaconFaviconState({ inbox: needs.inbox, runs: runsList, waitingOnMeTasks: needs.waitingOnMeTasks }),
    [needs, runsList],
  );

  useEffect(() => {
    if (hasBeaconData) applyBeaconFavicon(document, beaconState);
  }, [beaconState, hasBeaconData]);

  useEffect(() => () => restoreStaticFavicon(document), []);

  useEffect(() => {
    const decision = chimeTracker.observe({
      enabled: deviceNotifications.chimeEnabled,
      hidden: !pageVisible && document.visibilityState === "hidden",
      live: !offline && liveness === "live",
      ...needs,
      now: serverClock.now(),
    });
    if (decision.kind === "ring") void harbourChimePlayer.play({ requireHidden: true });
  }, [
    chimeTracker,
    deviceNotifications.chimeEnabled,
    liveness,
    needs,
    offline,
    pageVisible,
  ]);

  // Out of reach before the server confirmed the reader: what was kept can be read, and the drafts saved on this
  // device can always be opened. A place with nothing to show opens them itself.
  const stranded = kept !== undefined && offline;
  const [openedAt] = useState(place);
  useEffect(() => {
    if (stranded && (resolvingMobileLanding || !kept.fills(openedAt))) onShowDrafts();
  }, [stranded, resolvingMobileLanding, kept, openedAt, onShowDrafts]);

  const [refMarks, setRefMarks] = useState<RefMarks>();
  const notices = (
    <>
      {offline || liveness === "offline" ? (
        <p role="status" className={`${NOTICE_BAR} px-4 py-2 text-center text-[13px] font-medium`}>
          {stranded
            ? "The server cannot be reached. This is what you saw last here, and it can only be read."
            : "The connection to the server is lost. Your draft stays saved here; sending resumes once the connection is back."}
          {stranded && drafts.targets().length > 0 && (
            <button type="button" className={`${QUIET_BUTTON} ml-2`} onClick={onShowDrafts}>Open saved drafts</button>
          )}
        </p>
      ) : (
        <StaleReleaseBanner
          onOpenChangelog={() => {
            setChangelogFromMenu(false);
            setChangelogOpen(true);
          }}
        />
      )}
      <LazySignInNotices notifications={deviceNotifications} />
    </>
  );
  return (
    <NewTaskContext value={commands.openTaskDialog}>
    <PierRefsContext value={pierRefsContext}>
    <RefMarksContext value={refMarks}>
      <LazyRefMarks onReady={setRefMarks} />
      <KeyboardShortcutsProvider
        shortcutsOpen={shortcutsOpen}
        onSetShortcutsOpen={(next) => {
          if (next) setShortcutsFromMenu(false);
          setShortcutsOpen(next);
        }}
        paletteOpen={commands.paletteOpen}
        onSetPaletteOpen={commands.setPaletteOpen}
        onNewTask={commands.startNewTask}
      >
      <div className="flex h-full flex-col">
        {/* Over the whole window, so that the horizon stays level in the sidebar and the page (T-1781). */}
        {desktopSidebar && <div ref={topBar} data-notices="" className="shrink-0 pt-[var(--safe-top)] empty:hidden [&:not(:empty)+div]:[--safe-top:0px]">{notices}</div>}
        <div className="flex min-h-0 min-w-0 flex-1">
          <Sidebar
            boardLink={boardLink}
            onJump={() => commands.setPaletteOpen(true)}
            place={place}
            resolvingMobileLanding={resolvingMobileLanding}
            liveness={offline ? "offline" : liveness}
            accountTriggerRef={accountTriggerRef}
            onOpenRelease={() => {
              setChangelogFromMenu(false);
              setChangelogOpen(true);
            }}
            onOpenReleaseFromMenu={() => {
              setMenuFocusOrigin("desktop");
              setChangelogFromMenu(true);
              setChangelogOpen(true);
            }}
            onOpenShortcuts={() => {
              setMenuFocusOrigin("desktop");
              setShortcutsFromMenu(true);
              setShortcutsOpen(true);
            }}
          />
          <main
            className={`min-h-0 min-w-0 flex-1 flex-col pt-[var(--safe-top)] md:pb-[var(--safe-bottom)] ${
              place === undefined && !resolvingMobileLanding ? "hidden md:flex" : "flex"
            }`}
          >
            {!desktopSidebar && <div ref={topBar} data-notices="" className="shrink-0">{notices}</div>}
            <DecisionContextHost />
            <WorkspacePanes hash={placeHash}>
              {place === undefined ? (
                <>
                  <PageSkyAhead />
                  <p className="m-auto text-sm text-ink-400">{resolvingMobileLanding ? "Loading…" : "Pick a conversation."}</p>
                </>
              ) : place.kind === "activity" ? (
                place.threads === true ? <LazyThreadsPage all={place.allThreads === true} /> : <LazyActivityPage taskRef={place.taskRef} />
              ) : place.kind === "conversation" ? (
                <Conversation
                  key={streamOf(place.target)}
                  target={place.target}
                  openDetails={place.details}
                  focusMessage={place.message}
                />
              ) : (
                <LazyPlaceView place={place} notifications={deviceNotifications} />
              )}
            </WorkspacePanes>
          </main>
        </div>
        {!desktopSidebar && (
          <MobileBottomNav
            boardLink={boardLink}
            place={place}
            liveness={offline ? "offline" : liveness}
            moreTriggerRef={mobileMoreTriggerRef}
            onOpenReleaseFromMenu={() => {
              setMenuFocusOrigin("mobile");
              setChangelogFromMenu(true);
              setChangelogOpen(true);
            }}
            onOpenShortcuts={() => {
              setMenuFocusOrigin("mobile");
              setShortcutsFromMenu(true);
              setShortcutsOpen(true);
            }}
          />
        )}
        <ReleaseDialog
          open={changelogOpen}
          onClose={() => setChangelogOpen(false)}
          finalFocus={changelogFromMenu ? activeMenuTriggerRef : undefined}
        />
        <ShortcutsDialog
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
          finalFocus={shortcutsFromMenu ? activeMenuTriggerRef : undefined}
        />
        {commands.view}
      </div>
    </KeyboardShortcutsProvider>
    </RefMarksContext>
    </PierRefsContext>
    </NewTaskContext>
  );
}
