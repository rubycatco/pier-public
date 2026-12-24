import { QueryClientProvider, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";

import {
  DOC_REF_PATTERN,
  inboxAttention,
  type ActorsResponse,
  type ChannelsResponse,
  type DocContentResponse,
  type DocsResponse,
  type MeResponse,
} from "@pier/shared/protocol";

import type { LeavePage, SignOutReason } from "../App.tsx";
import { createApi, type Api } from "../api/client.ts";
import { rememberSignIn } from "../api/signIn.ts";
import { signedInAgainSince } from "../api/signInLock.ts";
import { withFetchCause } from "../api/fetchCause.ts";
import { createDocCommentDraftStore, type DocCommentDraftStore } from "../docs/docCommentDrafts.ts";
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
import { createPageQueryClient } from "../sync/queryRefresh.ts";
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
import { asksOfMe } from "../tasks/board.ts";
import { boardNavigation } from "../tasks/boardNavigation.ts";
import { firstScreen } from "../firstScreen.ts";
import { loadSessionKey, SESSION_KEY } from "../session.ts";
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
import { createOwnReplies } from "../tasks/ownReplies.ts";
import {
  createBoardViewStore,
  INITIAL_BOARD_VIEW,
  createTaskFormDraftStore,
  taskFormDraftStorageKey,
  type BoardViewStore,
  type TaskFormDraftStore,
} from "../tasks/taskFormDrafts.ts";
import { WorkspacePanes } from "./WorkspacePanes.tsx";
import { useCommandSurfaces } from "./CommandHost.tsx";
import { ALERT, NOTICE_BAR, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { Conversation } from "./Conversation.tsx";
import { ImagePreviewProvider } from "./ImagePreview.tsx";
import { KeyboardShortcutsProvider, ShortcutsDialog } from "./KeyboardShortcuts.tsx";
import { KitProvider, reportFailure } from "./kit.tsx";
import { LazyActivityPage, LazyPlaceView, LazyThreadsPage, preloadActivity } from "./LazyRoutes.tsx";
import { MobileBottomNav } from "./MobileBottomNav.tsx";
import { PageSkyAhead } from "./PageSky.tsx";
import { useDeviceNotifications } from "./PushSettings.tsx";
import { LazyRefMarks, LazySignInNotices } from "./LazyPanels.tsx";
import { RefMarksContext } from "./RefStub.tsx";
import { DecisionContextHost } from "./decisionContextOpen.tsx";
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
import { updateBadge } from "../pwa/pushBinding.ts";
import { useSameValue } from "./sameValue.ts";
import { Sidebar } from "./Sidebar.tsx";

export interface WorkspaceProps {
  readonly initialActor: MeResponse["actor"];
  readonly sessionKey: string;
  readonly sessionExpiresAt?: string | undefined;
  readonly onLeave: LeavePage;
}

const newQueryClient = (actor: MeResponse["actor"], ends: string | undefined): QueryClient => {
  const client = createPageQueryClient();
  client.setQueryData<MeResponse>(["me"], { actor, session_expires_at: ends });
  return client;
};

/** Everything a signed-in user sees. */
export function Workspace({ initialActor, sessionKey, sessionExpiresAt, onLeave }: WorkspaceProps) {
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
  const [deadline, setDeadline] = useState({ key: sessionKey, expiresAt: sessionExpiresAt });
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

  const leave = useCallback(
    (reason: SignOutReason, key = signedInKey.current) => {
      if (leftRef.current) return;
      leftRef.current = true;
      connectivityRef.current?.dispose();
      for (const store of [drafts, taskDrafts, docDrafts, docCommentDrafts]) store.dispose({ clearPersisted: false });
      boardView.dispose();
      channelPins.dispose();
      restoreStaticFavicon(document);
      onLeave(reason, key, initialActor.id);
    },
    [boardView, channelPins, docCommentDrafts, docDrafts, drafts, initialActor.id, onLeave, taskDrafts],
  );
  const refused = useCallback((key?: string) => leave("refused", key), [leave]);
  const switched = useCallback(() => leave("changed"), [leave]);
  const asked = useCallback(() => leave("asked"), [leave]);
  useSessionDeadline(deadline.key, deadline.expiresAt, refused);

  // A refusal always belongs to the key the request sent. The page may already be running under its renewal.
  const api = useMemo(() => createApi(undefined, {
    sessionKey,
    actorId: initialActor.id,
    onUnauthenticated: refused,
    onSessionChanged: switched,
    onVerified: async (key, me) => {
      if (!(await rememberSignIn(key, me))) throw new Error("This sign-in has changed.");
      if (me.actor.id !== initialActor.id) return switched();
      if (me.session_expires_at !== undefined) {
        setDeadline(old => old.key === key && old.expiresAt === me.session_expires_at ? old : { key, expiresAt: me.session_expires_at });
      }
    },
  }), [refused, switched, initialActor.id, sessionKey]);
  apiRef.current = api;

  const signedInAgain = useCallback(() => {
    const key = api.sessionKey();
    if (key === undefined) return switched();
    if (key === signedInKey.current || leftRef.current) return;
    signedInKey.current = key;
    setDeadline({ key, expiresAt: undefined });
    void queries.invalidateQueries({ queryKey: ["me"] });
  }, [api, queries, switched]);

  const [connectivity] = useState(() =>
    createConnectivityController({
      expectedActorId: initialActor.id,
      initialBrowserOnline: typeof navigator === "undefined" ? true : navigator.onLine !== false,
      fetchMe: async () => (await api.me()).actor,
      onVerified: (who) => {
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
  }, [connectivity, drafts, initialActor.id, signedInAgain, switched, sidebarCollapsed, taskDrafts]);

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
  readonly boardView: BoardViewStore;
  readonly sidebarCollapsed: SidebarCollapsedStore;
  readonly channelPins: ChannelPinController;
  readonly connectivity: ConnectivityController;
  readonly liveRefreshRef: MutableRefObject<(() => void) | undefined>;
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
  boardView,
  sidebarCollapsed,
  channelPins,
  connectivity,
  liveRefreshRef,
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
            boardView,
            ownReplies,
            sidebarCollapsed,
            channelPins,
            canSend,
            offline,
            reportNetworkFailure,
            signOut: onSignOut,
            signedInAgain: onSignedInAgain,
          },
    [actor, noted, boardView, ownReplies, canSend, channelPins, docCommentDrafts, docDrafts, drafts, initialActor.id, offline, onSignOut, onSignedInAgain, reportNetworkFailure, sidebarCollapsed, taskDrafts],
  );

  if (session === undefined) {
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
  onRefused(key?: string): void;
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
  const boardLink = boardNavigation(boardView, waitingOnMeTasks, inbox);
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

  useEffect(preloadActivity, []);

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

  const [refMarks, setRefMarks] = useState<RefMarks>();
  const notices = (
    <>
      {offline || liveness === "offline" ? (
        <p role="status" className={`${NOTICE_BAR} px-4 py-2 text-center text-[13px] font-medium`}>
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
        {desktopSidebar && <div className="shrink-0 pt-[var(--safe-top)] empty:hidden [&:not(:empty)+div]:[--safe-top:0px]">{notices}</div>}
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
            {!desktopSidebar && notices}
            <DecisionContextHost />
            <WorkspacePanes hash={rawHash}>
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
    </RefMarksContext>
    </PierRefsContext>
    </NewTaskContext>
  );
}
