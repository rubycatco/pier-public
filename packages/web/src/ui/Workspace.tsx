import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";

import {
  DOC_REF_PATTERN,
  inboxAttention,
  type ActorsResponse,
  type ChannelsResponse,
  type DocContentResponse,
  type DocsResponse,
  type MeResponse,
} from "@pier/shared/protocol";

import type { SignOutReason } from "../App.tsx";
import { ApiError, createApi, type Api } from "../api/client.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import { createDocCommentDraftStore, type DocCommentDraftStore } from "../docs/docCommentDrafts.ts";
import {
  createDocEditDraftStore,
  type DocEditDraftStore,
} from "../docs/docEditDrafts.ts";
import { createDraftStore, draftStorageKey, type DraftStore } from "../messages/drafts.ts";
import { PierRefsContext } from "../messages/Markdown.tsx";
import { channelNamesFromList } from "../messages/pierRefs.ts";
import type { Timeline } from "../messages/timeline.ts";
import { refreshEverything, timelineKey } from "../messages/timelineStore.ts";
import { CausedQueryCache } from "../sync/queryRefresh.ts";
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
import { DECISIONS_HASH, hashForTarget, isImplicitRootHash, landAt, navigateHash, streamOf } from "../routes.ts";
import { boardNavigation } from "../tasks/boardNavigation.ts";
import { firstScreen } from "../firstScreen.ts";
import { loadSessionKey, saveSessionActor } from "../session.ts";
import {
  createChannelPinController,
  createSidebarCollapsedStore,
  resolveMobileDefaultLanding,
  sidebarCollapsedStorageKey,
  type ChannelPinController,
  type SidebarCollapsedStore,
} from "../sidebar.ts";
import { withPinnedAt } from "../sidebarOrder.ts";
import { useLiveSync } from "../sync/useLiveSync.ts";
import {
  createBoardViewStore,
  INITIAL_BOARD_VIEW,
  createTaskFormDraftStore,
  taskFormDraftStorageKey,
  type BoardViewStore,
  type TaskFormDraftStore,
} from "../tasks/taskFormDrafts.ts";
import { WorkspacePanes } from "./WorkspacePanes.tsx";
import { Activity } from "./Activity.tsx";
import { useCommandSurfaces } from "./CommandHost.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { Conversation } from "./Conversation.tsx";
import { ImagePreviewProvider } from "./ImagePreview.tsx";
import { KeyboardShortcutsProvider, ShortcutsDialog } from "./KeyboardShortcuts.tsx";
import { KitProvider, reportFailure } from "./kit.tsx";
import { LazyPlaceView, LazyThreadsPage } from "./LazyRoutes.tsx";
import { MobileBottomNav } from "./MobileBottomNav.tsx";
import { useDeviceNotifications } from "./PushSettings.tsx";
import { LazySignInNotices } from "./LazyPanels.tsx";
import { DecisionContextHost } from "./decisionContextOpen.tsx";
import { followSignInElsewhere, type SignedInPage } from "./signInElsewhere.ts";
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
import { updateBadge } from "../pwa/pushBinding.ts";
import { Sidebar } from "./Sidebar.tsx";

export interface WorkspaceProps {
  readonly initialActor: MeResponse["actor"];
  readonly sessionKey?: string | undefined;
  readonly sessionExpiresAt?: string | undefined;
  onActorChanged(actor: MeResponse["actor"]): void;
  onSignOut(reason: SignOutReason): void;
}

/** What the server refused will be refused again; anything else is worth two more tries. */
const retryUnlessRefused = (failures: number, error: unknown): boolean =>
  failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500);

const newQueryClient = (actor: MeResponse["actor"], ends: string | undefined): QueryClient => {
  const client = new QueryClient({ queryCache: new CausedQueryCache(), defaultOptions: { queries: { retry: retryUnlessRefused, staleTime: 5_000 } } });
  client.setQueryData<MeResponse>(["me"], { actor, session_expires_at: ends });
  return client;
};

/** Everything a signed-in user sees. */
export function Workspace({ initialActor, sessionKey, sessionExpiresAt, onActorChanged, onSignOut }: WorkspaceProps) {
  const [queries] = useState(() => newQueryClient(initialActor, sessionExpiresAt));
  const [drafts] = useState(() => createDraftStore({ actorId: initialActor.id, sessionKey }));
  const [taskDrafts] = useState(() => createTaskFormDraftStore({ actorId: initialActor.id, sessionKey }));
  const [docDrafts] = useState(() => createDocEditDraftStore({ actorId: initialActor.id, sessionKey }));
  const [docCommentDrafts] = useState(() => createDocCommentDraftStore({ actorId: initialActor.id, sessionKey }));
  const [boardView] = useState(createBoardViewStore);
  const [sidebarCollapsed] = useState(() => createSidebarCollapsedStore({ actorId: initialActor.id }));
  const apiRef = useRef<Api | undefined>(undefined);
  const connectivityRef = useRef<ConnectivityController | undefined>(undefined);
  const liveRefreshRef = useRef<(() => void) | undefined>(undefined);
  const leftRef = useRef(false);
  // The sign-in this page runs under: a new key when the same person signs in again, here or in another tab.
  const signedInKey = useRef(sessionKey);
  const [, renewed] = useReducer((n: number) => n + 1, 0);
  const [channelPins] = useState(() =>
    createChannelPinController({
      getServerPinnedAt: (id, target) => {
        if (target.kind === "dm" || target.target.startsWith("@")) {
          return queries
            .getQueryData<ActorsResponse>(["actors"])
            ?.actors.find((entry) => entry.id === id)?.pinned_at;
        }
        const channel = queries
          .getQueryData<ChannelsResponse>(["channels"])
          ?.channels.find((entry) => entry.id === id);
        if (channel !== undefined) return channel.pinned_at;
        const listedDoc = queries
          .getQueryData<DocsResponse>(["docs", "list"])
          ?.docs.find((entry) => entry.conversation_id === id);
        if (listedDoc !== undefined) return listedDoc.status === "archived" ? null : listedDoc.pinned_at;
        for (const [, cached] of queries.getQueriesData<DocContentResponse>({ queryKey: ["docs", "one"] })) {
          if (cached?.doc.conversation_id === id) {
            return cached.doc.status === "archived" ? null : cached.doc.pinned_at;
          }
        }
        return undefined;
      },
      sendPin: (id, pinned, target) => {
        const currentApi = apiRef.current;
        if (currentApi === undefined) throw new Error("Session API is not ready.");
        const isDm = target.kind === "dm" || target.target.startsWith("@");
        return currentApi.setChannelPinned(isDm ? target.target : id, { pinned });
      },
      onSettled: async (id, pinnedAt, target) => {
        const isDm = target.kind === "dm" || target.target.startsWith("@");
        if (isDm) {
          const wasFetching = queries.isFetching({ queryKey: ["actors"] }) > 0;
          if (wasFetching) {
            await queries.cancelQueries({ queryKey: ["actors"] });
          }
          queries.setQueryData<ActorsResponse>(["actors"], (prev) =>
            prev === undefined
              ? prev
              : {
                  ...prev,
                  actors: prev.actors.map((entry) =>
                    entry.id === id ? withPinnedAt(entry, pinnedAt) : entry,
                  ),
                },
          );
          if (wasFetching) {
            void queries.invalidateQueries({ queryKey: ["actors"] });
          }
          void queries.invalidateQueries({ queryKey: ["inbox"] });
          return;
        }

        const isDoc = target.kind === "doc" || DOC_REF_PATTERN.test(target.target);
        if (isDoc) {
          const wasFetching = queries.isFetching({ queryKey: ["docs"] }) > 0;
          if (wasFetching) {
            await queries.cancelQueries({ queryKey: ["docs"] });
          }
          queries.setQueryData<DocsResponse>(["docs", "list"], (prev) =>
            prev === undefined
              ? prev
              : {
                  ...prev,
                  docs: prev.docs.map((entry) =>
                    entry.conversation_id === id
                      ? withPinnedAt(entry, entry.status === "archived" ? null : pinnedAt)
                      : entry,
                  ),
                },
          );
          for (const [key, cached] of queries.getQueriesData<DocContentResponse>({ queryKey: ["docs", "one"] })) {
            if (cached?.doc.conversation_id === id) {
              queries.setQueryData<DocContentResponse>(key, {
                ...cached,
                doc: withPinnedAt(cached.doc, cached.doc.status === "archived" ? null : pinnedAt),
              });
            }
          }
          if (wasFetching) {
            void queries.invalidateQueries({ queryKey: ["docs"] });
          }
          void queries.invalidateQueries({ queryKey: ["inbox"] });
          return;
        }

        const wasFetching = queries.isFetching({ queryKey: ["channels"] }) > 0;
        if (wasFetching) {
          await queries.cancelQueries({ queryKey: ["channels"] });
        }
        queries.setQueryData<ChannelsResponse>(["channels"], (prev) =>
          prev === undefined
            ? prev
            : {
                ...prev,
                channels: prev.channels.map((entry) =>
                  entry.id === id ? withPinnedAt(entry, pinnedAt) : entry,
                ),
              },
        );
        if (wasFetching) {
          void queries.invalidateQueries({ queryKey: ["channels"] });
        }
      },
      onFailed: (target, attemptedPinned, error) => {
        const isDm = target.kind === "dm" || target.target.startsWith("@");
        const isDoc = !isDm && (target.kind === "doc" || DOC_REF_PATTERN.test(target.target));
        void queries.invalidateQueries({ queryKey: isDm ? ["actors"] : isDoc ? ["docs"] : ["channels"] });
        reportFailure(
          attemptedPinned ? `Could not pin ${target.target}` : `Could not unpin ${target.target}`,
          messageOf(error),
        );
      },
    }),
  );

  const [detachStores] = useState(() => (clearPersisted: boolean): void => {
    for (const store of [drafts, taskDrafts, docDrafts, docCommentDrafts]) store.dispose({ clearPersisted });
    boardView.dispose();
    channelPins.dispose();
  });
  const [switched] = useState(() => (who: MeResponse["actor"]): void => {
    detachStores(true);
    saveSessionActor(who);
    onActorChanged(who);
  });
  const leave = useCallback(
    (reason: SignOutReason) => {
      if (leftRef.current) return;
      leftRef.current = true;
      connectivityRef.current?.dispose();
      detachStores(true);
      restoreStaticFavicon(document);
      onSignOut(reason);
    },
    [detachStores, onSignOut],
  );
  const refused = useCallback(() => leave("refused"), [leave]);
  // The same person: the page stays, drafts and their uploads with it. Another person's token: as `onActorChanged`.
  const signedInAgain = useCallback((who: MeResponse["actor"]) => {
    if (who.id !== initialActor.id) {
      connectivityRef.current?.dispose();
      switched(who);
      return;
    }
    signedInKey.current = loadSessionKey();
    renewed();
    void queries.invalidateQueries({ queryKey: ["me"] });
  }, [initialActor.id, queries, switched]);
  const asked = useCallback(() => leave("asked"), [leave]);
  // No token: the browser sends the sign-in cookie.
  const api = useMemo(() => createApi(undefined, { onUnauthenticated: refused, actorId: initialActor.id }), [refused, initialActor.id]);
  apiRef.current = api;

  const [connectivity] = useState(() =>
    createConnectivityController({
      expectedActorId: initialActor.id,
      initialBrowserOnline: typeof navigator === "undefined" ? true : navigator.onLine !== false,
      fetchMe: async () => (await api.me()).actor,
      onVerified: (who) => {
        saveSessionActor(who);
        queries.setQueryData<MeResponse>(["me"], (old) => ({ ...old, actor: who }));
        if (liveRefreshRef.current !== undefined) {
          liveRefreshRef.current();
        } else {
          void withFetchCause("verified", () => refreshEverything(api, queries)).catch(() => undefined);
        }
      },
      onActorChanged: switched,
      onUnauthenticated: refused,
    }),
  );
  connectivityRef.current = connectivity;

  useEffect(() => {
    const onOnline = (): void => connectivity.setBrowserOnline(true);
    const onOffline = (): void => connectivity.setBrowserOnline(false);
    const page: SignedInPage = {
      actor: initialActor,
      get key() {
        return signedInKey.current;
      },
      api,
      refused,
      remount: onActorChanged,
      stop: () => connectivity.dispose(),
      signedInAgain: () => signedInAgain(initialActor),
      detach: () => detachStores(false),
    };
    const onStorage = (event: StorageEvent): void => {
      if (followSignInElsewhere(event, page)) return;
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
    const stopResume = installForegroundResume(() => {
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
  }, [api, boardView, channelPins, connectivity, docDrafts, drafts, initialActor, onActorChanged, refused, signedInAgain, sidebarCollapsed, taskDrafts]);

  const handleSignOut = useCallback(() => {
    connectivity.dispose();
    asked();
  }, [asked, connectivity]);
  const handleRefused = useCallback(() => {
    connectivity.dispose();
    refused();
  }, [connectivity, refused]);

  return (
    <QueryClientProvider client={queries}>
      <SignedIn
        api={api}
        initialActor={initialActor}
        drafts={drafts}
        taskDrafts={taskDrafts}
        docDrafts={docDrafts}
        docCommentDrafts={docCommentDrafts}
        boardView={boardView}
        sidebarCollapsed={sidebarCollapsed}
        channelPins={channelPins}
        connectivity={connectivity}
        liveRefreshRef={liveRefreshRef}
        onActorChanged={onActorChanged}
        onRefused={handleRefused}
        onSignOut={handleSignOut}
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
  readonly boardView: BoardViewStore;
  readonly sidebarCollapsed: SidebarCollapsedStore;
  readonly channelPins: ChannelPinController;
  readonly connectivity: ConnectivityController;
  readonly liveRefreshRef: MutableRefObject<(() => void) | undefined>;
  onActorChanged(actor: MeResponse["actor"]): void;
  onRefused(): void;
  onSignOut(): void;
  onSignedInAgain(actor: MeResponse["actor"]): void;
}

function SignedIn({
  api,
  initialActor,
  drafts,
  taskDrafts,
  docDrafts,
  docCommentDrafts,
  boardView,
  sidebarCollapsed,
  channelPins,
  connectivity,
  liveRefreshRef,
  onActorChanged,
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

  useEffect(() => {
    if (actor === undefined) return;
    if (actor.id !== initialActor.id) {
      drafts.dispose({ clearPersisted: true });
      taskDrafts.dispose({ clearPersisted: true });
      docDrafts.dispose({ clearPersisted: true });
      docCommentDrafts.dispose({ clearPersisted: true });
      boardView.dispose();
      channelPins.dispose();
      saveSessionActor(actor);
      onActorChanged(actor);
      return;
    }
    saveSessionActor(actor);
  }, [actor, boardView, channelPins, docCommentDrafts, docDrafts, drafts, initialActor.id, onActorChanged, taskDrafts]);

  const subscribeConnectivity = useCallback((notify: () => void) => connectivity.subscribe(notify), [connectivity]);
  const getConnectivity = useCallback(() => connectivity.getSnapshot(), [connectivity]);
  const { canSend, offline } = useSyncExternalStore(subscribeConnectivity, getConnectivity);
  const reportNetworkFailure = useCallback(() => connectivity.markServerUnreachable(), [connectivity]);

  const session = useMemo<Session | undefined>(
    () =>
      actor === undefined || actor.id !== initialActor.id
        ? undefined
        : {
            api,
            me: actor,
            drafts,
            taskDrafts,
            docDrafts,
            docCommentDrafts,
            boardView,
            sidebarCollapsed,
            channelPins,
            canSend,
            offline,
            reportNetworkFailure,
            signOut: onSignOut,
            signedInAgain: onSignedInAgain,
          },
    [actor, api, boardView, canSend, channelPins, docCommentDrafts, docDrafts, drafts, initialActor.id, offline, onSignOut, onSignedInAgain, reportNetworkFailure, sidebarCollapsed, taskDrafts],
  );

  if (session === undefined) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center">
        {me.error === null ? (
          <p className="text-sm text-ink-500">Loading…</p>
        ) : (
          <>
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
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
          <Shell connectivity={connectivity} liveRefreshRef={liveRefreshRef} onRefused={onRefused} />
        </ImagePreviewProvider>
      </KitProvider>
    </SessionContext>
  );
}

function Shell({
  connectivity,
  liveRefreshRef,
  onRefused,
}: {
  readonly connectivity: ConnectivityController;
  readonly liveRefreshRef: MutableRefObject<(() => void) | undefined>;
  onRefused(): void;
}) {
  // Subscribe at the shell root so changing the display time zone (here or in another tab) re-renders every visible timestamp.
  useDisplayTimeZone();
  const { api, me, offline, drafts, boardView } = useSession();
  const liveness = useLiveSync(api, onRefused, {
    shouldSync: () => connectivity.getSnapshot().canSend,
    offline,
    refreshRef: liveRefreshRef,
    onLivenessChange: (next) => connectivity.setLiveness(next),
    onSyncFailed: (what, error) => reportFailure(what, messageOf(error)),
  });
  const rawHash = useLocationHash();
  const place = usePlace();
  const nowhere = place === undefined;
  const desktopSidebar = useDesktopSidebarLayout();
  const channelsQuery = useChannels();
  const channelsList = channelsQuery.data?.channels;
  const firstChannel = channelsList?.at(0)?.target;
  const knownChannels = useMemo(() => channelNamesFromList(channelsList), [channelsList]);
  const pierRefsContext = useMemo(
    () => ({ knownChannels, myHandle: me.handle }),
    [knownChannels, me.handle],
  );
  const inboxQuery = useInbox();
  const inbox = inboxQuery.data;
  const runsQuery = useRuns();
  const runsList = runsQuery.data?.runs;
  const waitingOnMeQuery = useTasksWaitingOnMe();
  const waitingOnMeTasks = waitingOnMeQuery.data?.tasks;
  const boardLink = boardNavigation(boardView, waitingOnMeTasks, inbox, place?.kind === "board" && place.home === undefined);
  const pageVisible = usePageVisible();
  const attention = inboxAttention(inbox);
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

  const queries = useQueryClient();
  // A channel was renamed: what is kept under its old name moves to the new one, and so does the page, unless both
  // names hold a draft for the conversation it shows (neither is written over; the old address still works).
  // Never redirect an open tab whose loaded conversation id is no longer in `channelsList` (e.g. an archived channel
  // whose name was later reused and renamed by another channel).
  useEffect(() => {
    if (channelsList === undefined) return;
    for (const target of drafts.targets()) {
      const renamed = renamedTarget(target, channelsList);
      if (renamed !== undefined) drafts.adopt(target, renamed);
    }
    const shown = place?.kind === "conversation" ? place.target : undefined;
    const hash = renamedHash(location.hash, channelsList);
    if (shown === undefined || hash === undefined) return;
    const heldConversation = queries.getQueryData<Timeline>(timelineKey(streamOf(shown)))?.conversation;
    if (heldConversation !== undefined && !channelsList.some((channel) => channel.id === heldConversation.id)) {
      return;
    }
    const renamed = renamedTarget(shown, channelsList);
    const stream = renamedTarget(streamOf(shown), channelsList);
    const clear = (renamed === undefined || drafts.adopt(shown, renamed)) && (stream === undefined || drafts.adopt(streamOf(shown), stream));
    if (clear) navigateHash(hash, "replace");
  }, [channelsList, drafts, place, queries]);

  // An agent was renamed (T-752): as a channel above, its drafts and the page move to its handle now.
  useFollowRenamedAgents(drafts, place?.kind === "conversation" ? place.target : undefined);

  // Opened with no hash at all: Decisions when a decision waits on the reader (T-1186), once the lists say so. Not
  // when they went elsewhere meanwhile (`landAt` and this check leave the address and the Board's filters alone).
  const implicitEntry = nowhere && isImplicitRootHash(rawHash);
  const opening = useMemo(
    () =>
      implicitEntry
        ? firstScreen({
            requests: inbox?.requests,
            inboxSettled: !inboxQuery.isPending,
            waitingOnMe: waitingOnMeTasks,
            waitingSettled: !waitingOnMeQuery.isPending,
          })
        : undefined,
    [implicitEntry, inbox?.requests, inboxQuery.isPending, waitingOnMeTasks, waitingOnMeQuery.isPending],
  );
  useEffect(() => {
    if (opening !== "decisions" || location.hash !== rawHash) return;
    boardView.update(INITIAL_BOARD_VIEW);
    navigateHash(DECISIONS_HASH, "replace");
  }, [boardView, opening, rawHash]);

  // A wide window has room for a conversation next to the list: open one instead of an empty half.
  useEffect(() => {
    if (desktopSidebar && nowhere && firstChannel !== undefined && (!implicitEntry || opening === "elsewhere")) {
      landAt(hashForTarget(firstChannel), rawHash);
    }
  }, [desktopSidebar, nowhere, firstChannel, rawHash, implicitEntry, opening]);

  // On a phone (`< 768px`), opening `/` without a destination hash and no decision waiting lands on Threads when a
  // followed thread has unread replies, or directly on the primary channel when none has (T-1207); explicit `#/` stays
  // on the list.
  const mobileImplicitEntry = !desktopSidebar && implicitEntry;
  const mobileLandingHash = useMemo(
    () =>
      mobileImplicitEntry && opening === "elsewhere"
        ? resolveMobileDefaultLanding({
            inbox,
            inboxSettled: !inboxQuery.isPending,
            channels: channelsList,
            channelsSettled: !channelsQuery.isPending,
          })
        : undefined,
    [mobileImplicitEntry, opening, inbox, inboxQuery.isPending, channelsList, channelsQuery.isPending],
  );
  const resolvingMobileLanding = mobileImplicitEntry && mobileLandingHash === undefined;

  useEffect(() => {
    if (mobileLandingHash !== undefined) {
      landAt(mobileLandingHash, rawHash);
    }
  }, [mobileLandingHash, rawHash]);

  // A summary cut at 99 says so (`N+`); the device's badge is set only from a loaded inbox, never cleared for a failure.
  useEffect(() => {
    document.title = attention.count > 0 ? `(${attention.count}${attention.capped ? "+" : ""}) Pier` : "Pier";
    if (inbox && !offline) void updateBadge(navigator, attention.count);
  }, [attention.capped, attention.count, inbox, offline]);

  const hasBeaconData = inbox !== undefined || runsList !== undefined || waitingOnMeTasks !== undefined;
  const beaconState = useMemo(
    () => deriveBeaconFaviconState({ inbox, runs: runsList, waitingOnMeTasks }),
    [inbox, runsList, waitingOnMeTasks],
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
      inbox,
      inboxUpdatedAt: inboxQuery.dataUpdatedAt,
      waitingOnMeTasks,
      waitingUpdatedAt: waitingOnMeQuery.dataUpdatedAt,
      now: serverClock.now(),
    });
    if (decision.kind === "ring") void harbourChimePlayer.play({ requireHidden: true });
  }, [
    chimeTracker,
    deviceNotifications.chimeEnabled,
    inbox,
    inboxQuery.dataUpdatedAt,
    liveness,
    offline,
    pageVisible,
    waitingOnMeQuery.dataUpdatedAt,
    waitingOnMeTasks,
  ]);

  return (
    <NewTaskContext value={commands.openTaskDialog}>
    <PierRefsContext value={pierRefsContext}>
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
      <div className="flex h-full flex-col md:flex-row">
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
              nowhere && !resolvingMobileLanding ? "hidden md:flex" : "flex"
            }`}
          >
            {offline || liveness === "offline" ? (
              <p role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-[13px] font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                The connection to the server is lost. Your draft stays saved here; sending resumes once the connection is back.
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
            <DecisionContextHost />
            <WorkspacePanes hash={rawHash}>
              {place === undefined ? (
                <p className="m-auto text-sm text-ink-400">{resolvingMobileLanding ? "Loading…" : "Pick a conversation."}</p>
              ) : place.kind === "activity" ? (
                place.threads === true ? <LazyThreadsPage all={place.allThreads === true} /> : <Activity taskRef={place.taskRef} />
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
    </PierRefsContext>
    </NewTaskContext>
  );
}
