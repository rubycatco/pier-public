import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";

import {
  DOC_REF_PATTERN,
  type ActorsResponse,
  type ChannelsResponse,
  type DocContentResponse,
  type DocsResponse,
  type MeResponse,
} from "@pier/shared/protocol";

import type { SignOutReason } from "../App.tsx";
import { ApiError, createApi, type Api } from "../api/client.ts";
import {
  clearPersistedDocEditDrafts,
  createDocEditDraftStore,
  type DocEditDraftStore,
} from "../docs/docEditDrafts.ts";
import { clearPersistedDrafts, createDraftStore, draftStorageKey, type DraftStore } from "../messages/drafts.ts";
import { titleAttentionCount } from "../messages/inboxSummary.ts";
import { PierRefsContext } from "../messages/Markdown.tsx";
import { channelNamesFromList } from "../messages/pierRefs.ts";
import type { Timeline } from "../messages/timeline.ts";
import { refreshEverything, timelineKey } from "../messages/timelineStore.ts";
import {
  applyBeaconFavicon,
  deriveBeaconFaviconState,
  restoreStaticFavicon,
} from "../pwa/beaconFavicon.ts";
import {
  createConnectivityController,
  installForegroundResume,
  isTransientServerError,
  type ConnectivityController,
} from "../pwa/connectivity.ts";
import { createHarbourChimeTracker, harbourChimePlayer, MENTION_PEEK_LIMIT } from "../pwa/harbourChime.ts";
import { renamedHash, renamedTarget } from "../channels/renamed.ts";
import { debugHashFromLocation, hashForTarget, isImplicitRootHash, navigateHash, streamOf } from "../routes.ts";
import { loadSessionKey, saveSessionActor, SESSION_KEY } from "../session.ts";
import {
  createChannelPinController,
  createSidebarCollapsedStore,
  resolveMobileDefaultLanding,
  sidebarCollapsedStorageKey,
  type ChannelPinController,
  type SidebarCollapsedStore,
} from "../sidebar.ts";
import { useLiveSync } from "../sync/useLiveSync.ts";
import {
  clearPersistedTaskFormDrafts,
  createBoardViewStore,
  createTaskFormDraftStore,
  taskFormDraftStorageKey,
  type BoardViewStore,
  type TaskFormDraftStore,
} from "../tasks/taskFormDrafts.ts";
import { Activity } from "./Activity.tsx";
import { AvatarPickerDialog } from "./AvatarPicker.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { Board } from "./Board.tsx";
import { Conversation } from "./Conversation.tsx";
import { Debug } from "./Debug.tsx";
import { DocPage } from "./DocPage.tsx";
import { Docs } from "./Docs.tsx";
import { ImagePreviewProvider } from "./ImagePreview.tsx";
import { KeyboardShortcutsProvider, ShortcutsDialog } from "./KeyboardShortcuts.tsx";
import { KitProvider, reportFailure } from "./kit.tsx";
import { Manage } from "./Manage.tsx";
import { ManageUsage } from "./ManageUsage.tsx";
import { MobileBottomNav } from "./MobileBottomNav.tsx";
import { NotificationTarget } from "./NotificationTarget.tsx";
import { DeviceNotificationsDialog, useDeviceNotifications } from "./PushSettings.tsx";
import { ReleaseDialog, StaleReleaseBanner } from "./ReleaseInfo.tsx";
import { Runs } from "./Runs.tsx";
import {
  messageOf,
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
  onActorChanged(actor: MeResponse["actor"]): void;
  onSignOut(reason: SignOutReason): void;
}

/** What the server refused will be refused again; anything else is worth two more tries. */
const retryUnlessRefused = (failures: number, error: unknown): boolean =>
  failures < 2 && !(error instanceof ApiError && error.status >= 400 && error.status < 500);

const newQueryClient = (initialActor: MeResponse["actor"]): QueryClient => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: retryUnlessRefused, staleTime: 5_000 } } });
  client.setQueryData<MeResponse>(["me"], { actor: initialActor });
  return client;
};

/** Everything a signed-in user sees. */
export function Workspace({ initialActor, sessionKey, onActorChanged, onSignOut }: WorkspaceProps) {
  const [queries] = useState(() => newQueryClient(initialActor));
  const [drafts] = useState(() => createDraftStore({ actorId: initialActor.id, sessionKey }));
  const [taskDrafts] = useState(() => createTaskFormDraftStore({ actorId: initialActor.id, sessionKey }));
  const [docDrafts] = useState(() => createDocEditDraftStore({ actorId: initialActor.id, sessionKey }));
  const [boardView] = useState(createBoardViewStore);
  const [sidebarCollapsed] = useState(() => createSidebarCollapsedStore({ actorId: initialActor.id }));
  const apiRef = useRef<Api | undefined>(undefined);
  const connectivityRef = useRef<ConnectivityController | undefined>(undefined);
  const liveRefreshRef = useRef<(() => void) | undefined>(undefined);
  const leftRef = useRef(false);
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
                    entry.id === id ? { ...entry, pinned_at: pinnedAt } : entry,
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
                      ? { ...entry, pinned_at: entry.status === "archived" ? null : pinnedAt }
                      : entry,
                  ),
                },
          );
          for (const [key, cached] of queries.getQueriesData<DocContentResponse>({ queryKey: ["docs", "one"] })) {
            if (cached?.doc.conversation_id === id) {
              queries.setQueryData<DocContentResponse>(key, {
                ...cached,
                doc: {
                  ...cached.doc,
                  pinned_at: cached.doc.status === "archived" ? null : pinnedAt,
                },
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
                  entry.id === id ? { ...entry, pinned_at: pinnedAt } : entry,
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

  const leave = useCallback(
    (reason: SignOutReason) => {
      if (leftRef.current) return;
      leftRef.current = true;
      connectivityRef.current?.dispose();
      drafts.dispose({ clearPersisted: true });
      taskDrafts.dispose({ clearPersisted: true });
      docDrafts.dispose({ clearPersisted: true });
      boardView.dispose();
      channelPins.dispose();
      restoreStaticFavicon(document);
      onSignOut(reason);
    },
    [drafts, taskDrafts, docDrafts, boardView, channelPins, onSignOut],
  );
  const refused = useCallback(() => leave("refused"), [leave]);
  const asked = useCallback(() => leave("asked"), [leave]);
  // No token: the browser sends the sign-in cookie.
  const api = useMemo(() => createApi(undefined, { onUnauthenticated: refused }), [refused]);
  apiRef.current = api;

  const [connectivity] = useState(() =>
    createConnectivityController({
      expectedActorId: initialActor.id,
      initialBrowserOnline: typeof navigator === "undefined" ? true : navigator.onLine !== false,
      fetchMe: async () => (await api.me()).actor,
      onVerified: (who) => {
        saveSessionActor(who);
        queries.setQueryData<MeResponse>(["me"], { actor: who });
        if (liveRefreshRef.current !== undefined) {
          liveRefreshRef.current();
        } else {
          void refreshEverything(api, queries).catch(() => undefined);
        }
      },
      onActorChanged: (who) => {
        drafts.dispose({ clearPersisted: true });
        taskDrafts.dispose({ clearPersisted: true });
        docDrafts.dispose({ clearPersisted: true });
        boardView.dispose();
        channelPins.dispose();
        saveSessionActor(who);
        onActorChanged(who);
      },
      onUnauthenticated: refused,
    }),
  );
  connectivityRef.current = connectivity;

  useEffect(() => {
    const onOnline = (): void => connectivity.setBrowserOnline(true);
    const onOffline = (): void => connectivity.setBrowserOnline(false);
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === SESSION_KEY) {
        const currentKey = loadSessionKey();
        if (currentKey === undefined) {
          connectivity.dispose();
          refused();
          return;
        }
        if (sessionKey !== undefined && currentKey !== sessionKey) {
          // Detach the old session's stores without deleting persisted drafts until `/api/me` reveals whether the actor changed.
          drafts.dispose({ clearPersisted: false });
          taskDrafts.dispose({ clearPersisted: false });
          docDrafts.dispose({ clearPersisted: false });
          boardView.dispose();
          channelPins.dispose();
          connectivity.dispose();
          void api
            .me()
            .then(({ actor }) => {
              if (actor.id !== initialActor.id) {
                clearPersistedDrafts(initialActor.id);
                clearPersistedTaskFormDrafts(initialActor.id);
                clearPersistedDocEditDrafts(initialActor.id);
              }
              saveSessionActor(actor);
              onActorChanged(actor);
            })
            .catch((error: unknown) => {
              if (isTransientServerError(error)) {
                // Remount under the new session key even while offline so fresh stores bind to `currentKey` and verify on reconnect.
                onActorChanged(initialActor);
                return;
              }
              clearPersistedDrafts(initialActor.id);
              clearPersistedTaskFormDrafts(initialActor.id);
              clearPersistedDocEditDrafts(initialActor.id);
              refused();
            });
        }
        return;
      }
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
  }, [api, boardView, channelPins, connectivity, docDrafts, drafts, initialActor, onActorChanged, refused, sessionKey, sidebarCollapsed, taskDrafts]);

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
        boardView={boardView}
        sidebarCollapsed={sidebarCollapsed}
        channelPins={channelPins}
        connectivity={connectivity}
        liveRefreshRef={liveRefreshRef}
        onActorChanged={onActorChanged}
        onRefused={handleRefused}
        onSignOut={handleSignOut}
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
  readonly boardView: BoardViewStore;
  readonly sidebarCollapsed: SidebarCollapsedStore;
  readonly channelPins: ChannelPinController;
  readonly connectivity: ConnectivityController;
  readonly liveRefreshRef: MutableRefObject<(() => void) | undefined>;
  onActorChanged(actor: MeResponse["actor"]): void;
  onRefused(): void;
  onSignOut(): void;
}

function SignedIn({
  api,
  initialActor,
  drafts,
  taskDrafts,
  docDrafts,
  boardView,
  sidebarCollapsed,
  channelPins,
  connectivity,
  liveRefreshRef,
  onActorChanged,
  onRefused,
  onSignOut,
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
      boardView.dispose();
      channelPins.dispose();
      saveSessionActor(actor);
      onActorChanged(actor);
      return;
    }
    saveSessionActor(actor);
  }, [actor, boardView, channelPins, docDrafts, drafts, initialActor.id, onActorChanged, taskDrafts]);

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
            boardView,
            sidebarCollapsed,
            channelPins,
            canSend,
            offline,
            reportNetworkFailure,
            signOut: onSignOut,
          },
    [actor, api, boardView, canSend, channelPins, docDrafts, drafts, initialActor.id, offline, onSignOut, reportNetworkFailure, sidebarCollapsed, taskDrafts],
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
  const { api, me, offline, drafts } = useSession();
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
  const pageVisible = usePageVisible();
  const unread = titleAttentionCount(inbox);
  const deviceNotifications = useDeviceNotifications();
  const [chimeTracker] = useState(() => createHarbourChimeTracker());
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileMoreTriggerRef = useRef<HTMLButtonElement>(null);
  const [menuFocusOrigin, setMenuFocusOrigin] = useState<"desktop" | "mobile">("desktop");
  const activeMenuTriggerRef = menuFocusOrigin === "mobile" ? mobileMoreTriggerRef : accountTriggerRef;
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [changelogFromMenu, setChangelogFromMenu] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsFromMenu, setShortcutsFromMenu] = useState(false);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);

  // Normalize `/debug` paths opened directly in the address bar to the `#/debug` fragment router.
  useEffect(() => {
    if (location.hash !== "") return;
    const debugHash = debugHashFromLocation(location.pathname, location.search);
    if (debugHash !== undefined) history.replaceState(null, "", `/${debugHash}`);
  }, []);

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

  // A wide window has room for a conversation next to the list: open one instead of an empty half.
  useEffect(() => {
    if (desktopSidebar && nowhere && firstChannel !== undefined) {
      navigateHash(hashForTarget(firstChannel), "replace");
    }
  }, [desktopSidebar, nowhere, firstChannel]);

  // On a phone (`< 768px`), opening `/` without a destination hash lands on Activity when something waits or is
  // unread there, or directly on the primary channel when Activity is caught up; explicit `#/` stays on the list.
  const mobileImplicitEntry = !desktopSidebar && nowhere && isImplicitRootHash(rawHash);
  const mobileLandingHash = useMemo(
    () =>
      mobileImplicitEntry
        ? resolveMobileDefaultLanding({
            inbox,
            inboxSettled: !inboxQuery.isPending,
            channels: channelsList,
            channelsSettled: !channelsQuery.isPending,
          })
        : undefined,
    [mobileImplicitEntry, inbox, inboxQuery.isPending, channelsList, channelsQuery.isPending],
  );
  const resolvingMobileLanding = mobileImplicitEntry && mobileLandingHash === undefined;

  useEffect(() => {
    if (mobileLandingHash !== undefined) {
      navigateHash(mobileLandingHash, "replace");
    }
  }, [mobileLandingHash]);

  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) Pier` : "Pier";
    if (inbox && !offline) void updateBadge(navigator, unread);
  }, [inbox, offline, unread]);

  const hasBeaconData = inbox !== undefined || runsList !== undefined || waitingOnMeTasks !== undefined;
  const beaconState = useMemo(
    () => deriveBeaconFaviconState({ inbox, runs: runsList, waitingOnMeTasks }),
    [inbox, runsList, waitingOnMeTasks],
  );

  useEffect(() => {
    if (hasBeaconData) applyBeaconFavicon(document, beaconState);
  }, [beaconState, hasBeaconData]);

  useEffect(() => () => restoreStaticFavicon(document), []);

  const liveForChime = !offline && liveness === "live";
  const shellMountedRef = useRef(true);
  const chimeLiveStateRef = useRef({ enabled: deviceNotifications.chimeEnabled, live: liveForChime });
  chimeLiveStateRef.current = { enabled: deviceNotifications.chimeEnabled, live: liveForChime };

  useEffect(() => {
    shellMountedRef.current = true;
    return () => {
      shellMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const decision = chimeTracker.observe({
      enabled: deviceNotifications.chimeEnabled,
      hidden: !pageVisible && document.visibilityState === "hidden",
      live: liveForChime,
      inbox,
      inboxUpdatedAt: inboxQuery.dataUpdatedAt,
      waitingOnMeTasks,
      waitingUpdatedAt: waitingOnMeQuery.dataUpdatedAt,
    });
    if (decision.kind === "ring") {
      void harbourChimePlayer.play({ requireHidden: true });
      return;
    }
    if (decision.kind === "inspect_conversations") {
      for (const candidate of decision.candidates) {
        void api
          .messages(candidate.conversationId, { limit: MENTION_PEEK_LIMIT })
          .then((response) => {
            if (!shellMountedRef.current) return;
            const current = chimeLiveStateRef.current;
            const shouldRing = chimeTracker.inspectConversationMessages({
              epoch: decision.epoch,
              actorId: me.id,
              candidate,
              response,
              enabled: current.enabled,
              hidden: document.visibilityState === "hidden",
              live: current.live,
            });
            if (shouldRing) {
              void harbourChimePlayer.play({ requireHidden: true });
            }
          })
          .catch(() => undefined);
      }
    }
  }, [
    api,
    chimeTracker,
    deviceNotifications.chimeEnabled,
    inbox,
    inboxQuery.dataUpdatedAt,
    liveForChime,
    me.id,
    pageVisible,
    waitingOnMeQuery.dataUpdatedAt,
    waitingOnMeTasks,
  ]);

  return (
    <PierRefsContext value={pierRefsContext}>
      <KeyboardShortcutsProvider
        shortcutsOpen={shortcutsOpen}
        onSetShortcutsOpen={(next) => {
          if (next) setShortcutsFromMenu(false);
          setShortcutsOpen(next);
        }}
      >
      <div className="flex h-full flex-col md:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1">
          <Sidebar
            place={place}
            resolvingMobileLanding={resolvingMobileLanding}
            liveness={offline ? "offline" : liveness}
            notificationsEnabled={deviceNotifications.enabled}
            accountTriggerRef={accountTriggerRef}
            onOpenNotifications={() => {
              setMenuFocusOrigin("desktop");
              setNotificationsOpen(true);
            }}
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
            onOpenAvatar={() => {
              setMenuFocusOrigin("desktop");
              setAvatarPickerOpen(true);
            }}
          />
          <main
            className={`min-h-0 min-w-0 flex-1 flex-col pt-[var(--safe-top)] md:pb-[var(--safe-bottom)] ${
              nowhere && !resolvingMobileLanding ? "hidden md:flex" : "flex"
            }`}
          >
            {offline || liveness === "offline" ? (
              <p role="status" className="bg-amber-100 px-4 py-1.5 text-center text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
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
            {place === undefined ? (
              <p className="m-auto text-sm text-ink-400">{resolvingMobileLanding ? "Loading…" : "Pick a conversation."}</p>
            ) : place.kind === "push" ? (
              <NotificationTarget key={`${place.actorId}/${place.ref}`} actorId={place.actorId} taskRef={place.ref} />
            ) : place.kind === "activity" ? (
              <Activity taskRef={place.taskRef} />
            ) : place.kind === "board" ? (
              <Board taskRef={place.taskRef} />
            ) : place.kind === "docs" ? (
              <Docs />
            ) : place.kind === "runs" ? (
              <Runs />
            ) : place.kind === "debug" ? (
              <Debug filters={place.filters} />
            ) : place.kind === "manage" ? (
              <Manage pairCode={place.pairCode} />
            ) : place.kind === "manage_usage" ? (
              <ManageUsage filters={place.filters} />
            ) : place.kind === "doc" ? (
              <DocPage key={place.ref} docRef={place.ref} section={place.section} />
            ) : (
              <Conversation
                key={streamOf(place.target)}
                target={place.target}
                openTask={place.taskRef}
                openDetails={place.details}
              />
            )}
          </main>
        </div>
        <MobileBottomNav
          place={place}
          liveness={offline ? "offline" : liveness}
          notificationsEnabled={deviceNotifications.enabled}
          moreTriggerRef={mobileMoreTriggerRef}
          onOpenNotifications={() => {
            setMenuFocusOrigin("mobile");
            setNotificationsOpen(true);
          }}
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
          onOpenAvatar={() => {
            setMenuFocusOrigin("mobile");
            setAvatarPickerOpen(true);
          }}
        />
        <DeviceNotificationsDialog
          open={notificationsOpen}
          onClose={() => setNotificationsOpen(false)}
          state={deviceNotifications}
          finalFocus={activeMenuTriggerRef}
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
        <AvatarPickerDialog
          open={avatarPickerOpen}
          onClose={() => setAvatarPickerOpen(false)}
          finalFocus={activeMenuTriggerRef}
        />
      </div>
    </KeyboardShortcutsProvider>
    </PierRefsContext>
  );
}
