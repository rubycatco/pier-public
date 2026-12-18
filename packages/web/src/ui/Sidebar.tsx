import { Menu } from "@base-ui/react/menu";
import { useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";

import type { ActorDto, ChannelsResponse, DocDto, InboxEntry } from "@pier/shared/protocol";

import {
  sidebarActionIndicator,
  sidebarActivityIndicator,
} from "../messages/inboxSummary.ts";
import { threadsEntryMark, threadUnreadByParent, type ThreadUnreadMark } from "../messages/threadInbox.ts";
import { boardWithRequests } from "../messages/ownerRequests.ts";
import {
  ACTIVITY_HASH,
  BOARD_HASH,
  DOCS_HASH,
  hashForDoc,
  hashForTarget,
  SAVED_HASH,
  SEARCH_HASH,
  streamOf,
  THREADS_HASH,
  type Place,
} from "../routes.ts";
import { buildDmWorkingLabels, type MobileInboxLookupEntry } from "../mobileSidebar.ts";
import {
  activeSidebarFooterPlace,
  buildChannelWorkingLabels,
  buildDmInboxSummaryByTarget,
  channelBareName,
  sidebarFooterPlaces,
  summarizeCollapsedSection,
  type SidebarFooterPlaceItem,
  type SidebarSectionId,
} from "../sidebar.ts";
import { isApplePlatform } from "../keyboard.ts";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import type { Liveness } from "../sync/eventSocket.ts";
import {
  Avatar,
  ChannelIcon,
  type ChannelVisibilityKind,
  CHIP,
  Icon,
  PinIcon,
  TONE,
  type Unread,
  UnreadBadge,
  Wordmark,
  Working,
} from "./bits.tsx";
import { cliFileName } from "../manage/cliInstall.ts";
import { saveBlobAs } from "./ImagePreview.tsx";
import type { SortableItemProps } from "./useSortableList.ts";
import { MENU_ITEM, POP, reportFailure, SURFACE } from "./kit.tsx";
import { SidebarSection } from "./SidebarSection.tsx";
import { DmFoldRow } from "./SidebarDmFold.tsx";
import { dmFoldLabel, foldDirectMessages } from "../dmFold.ts";
import { ThreadMark } from "./ThreadMark.tsx";
import { NavItem, rowIcon, rowTone } from "./SidebarNavItem.tsx";
import { MobileConversationList } from "./MobileConversationList.tsx";
import { StaleReleaseBanner, useReleaseState } from "./ReleaseInfo.tsx";
import { SORTABLE_ROW, SortableRows, useSidebarSections } from "./SidebarOrder.tsx";
import {
  messageOf,
  useDesktopSidebarLayout,
  useInbox,
  useRuns,
  useSession,
  useSidebarCollapsed,
  useThreadInbox,
} from "./session.ts";

export const LIVENESS: Record<Liveness, { readonly label: string; readonly dot: string }> = {
  live: { label: "Live", dot: "bg-emerald-500" },
  connecting: { label: "Connecting…", dot: "bg-amber-500" },
  offline: { label: "Offline, retrying", dot: "bg-red-500" },
};

type ListedChannel = ChannelsResponse["channels"][number];
const REORDER_KEYS = "Meta+Shift+ArrowUp Meta+Shift+ArrowDown Control+Shift+ArrowUp Control+Shift+ArrowDown";

const unreadOf = (
  entry: Pick<InboxEntry, "unread" | "unread_capped" | "mentioned"> | undefined,
): Unread | undefined =>
  entry === undefined || entry.unread <= 0
    ? undefined
    : { count: entry.unread, capped: entry.unread_capped, mentioned: entry.mentioned };

const CONVERSATION_ROW =
  "peer flex min-h-8 focus-visible:-outline-offset-2 min-w-0 flex-1 items-center gap-2.5 rounded-[7px] px-2.25 py-1 text-sm transition-colors pointer-coarse:min-h-11 pointer-fine:group-hover:pr-8 pointer-fine:group-focus-within:pr-8";

const PIN_BUTTON =
  "pointer-coarse:hidden absolute right-1 inline-flex size-6 items-center justify-center rounded text-ink-400 opacity-0 transition-[opacity,color,background-color] group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-ink-200 hover:text-ink-800 focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:outline-none peer-data-sidebar-open:bg-ink-100 dark:text-ink-500 dark:hover:bg-ink-700 dark:hover:text-ink-100 dark:peer-data-sidebar-open:bg-ink-900";

function ChannelSidebarItem({
  channel,
  open,
  current,
  pinned,
  working,
  unread: all,
  threads,
  sortable,
  onTogglePin,
}: {
  readonly channel: ListedChannel;
  readonly open: boolean;
  readonly current: boolean;
  readonly pinned: boolean;
  readonly working?: string | undefined;
  readonly unread?: Unread | undefined;
  readonly threads?: ThreadUnreadMark | undefined;
  readonly sortable?: SortableItemProps | undefined;
  onTogglePin(channel: ListedChannel): void;
}) {
  // The open conversation is being read: its count would only flash.
  const unread = current ? undefined : all;
  const hasAttention = (unread?.count ?? 0) > 0;
  const kind: ChannelVisibilityKind = channel.kind === "private" ? "private" : "channel";
  const label = channelBareName(channel);
  return (
    <li {...sortable} className={`group relative flex items-center ${sortable === undefined ? "" : SORTABLE_ROW}`}>
      <a
        href={hashForTarget(channel.target)} data-sidebar-row="" data-sidebar-open={open || undefined} data-sidebar-unread={hasAttention || undefined}
        aria-current={current ? "page" : undefined}
        aria-keyshortcuts={sortable === undefined ? undefined : REORDER_KEYS}
        className={`${CONVERSATION_ROW} ${rowTone(open, hasAttention, !channel.member)}`}
      >
        <ChannelIcon
          kind={kind}
          className={rowIcon(open)}
        />
        <span className="truncate" title={channel.target}>{label}</span>
        {kind === "private" && <span className="sr-only"> (private channel)</span>}
        <ThreadMark mark={threads} open={open} />
        {working !== undefined && <Working label={working} />}
        <UnreadBadge unread={unread} className="ml-auto" sidebar />
      </a>
      <button
        type="button"
        data-channel-pin={channel.id}
        aria-label={pinned ? `Unpin ${channel.target}` : `Pin ${channel.target}`}
        aria-pressed={pinned}
        onClick={() => onTogglePin(channel)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned={pinned} className={`size-3.5 ${pinned ? "text-signal-600 dark:text-signal-400" : ""}`} />
      </button>
    </li>
  );
}

function DocSidebarItem({
  doc,
  open,
  current,
  discussionCurrent,
  working,
  unread: all,
  sortable,
  onUnpin,
}: {
  readonly doc: DocDto;
  readonly open: boolean;
  readonly current: boolean;
  readonly discussionCurrent: boolean;
  readonly working?: string | undefined;
  readonly unread?: Unread | undefined;
  readonly sortable?: SortableItemProps | undefined;
  onUnpin(doc: DocDto): void;
}) {
  // Unlike a channel, opening `DocPage` (`#/d/D-34`) only clears Doc body/comment activity; any remaining
  // unread Discussion chat (`#/c/D-34`) must stay visible even while the Doc row is selected.
  const unread = discussionCurrent ? undefined : all;
  const hasAttention = (unread?.count ?? 0) > 0;
  const isPrivateHome = doc.home?.kind === "private";
  return (
    <li {...sortable} className={`group relative flex items-center ${sortable === undefined ? "" : SORTABLE_ROW}`}>
      <a
        href={hashForDoc(doc.ref)} data-sidebar-row="" data-sidebar-open={open || undefined} data-sidebar-unread={hasAttention || undefined}
        title={`${doc.ref} · ${doc.title}`}
        aria-current={current ? "page" : undefined}
        aria-keyshortcuts={sortable === undefined ? undefined : REORDER_KEYS}
        className={`${CONVERSATION_ROW} ${rowTone(open, hasAttention)}`}
      >
        <Icon name="docs" className={rowIcon(open)} />
        <span className="sr-only">{doc.ref} </span>
        <span className="truncate">{doc.title}</span>
        {isPrivateHome && <span className="sr-only"> (private channel)</span>}
        {working !== undefined && <Working label={working} />}
        <UnreadBadge unread={unread} className="ml-auto" sidebar />
      </a>
      <button
        type="button"
        data-doc-pin={doc.conversation_id}
        aria-label={`Unpin ${doc.ref}`}
        aria-pressed={true}
        onClick={() => onUnpin(doc)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned className="size-3.5 text-signal-600 dark:text-signal-400" />
      </button>
    </li>
  );
}

function DirectMessageSidebarItem({
  actor,
  open,
  current,
  pinned,
  working,
  unread,
  threads,
  sortable,
  onTogglePin,
}: {
  readonly actor: ActorDto;
  readonly open: boolean;
  readonly current: boolean;
  readonly pinned: boolean;
  readonly working: string | undefined;
  readonly unread: Unread | undefined;
  readonly threads?: ThreadUnreadMark | undefined;
  readonly sortable?: SortableItemProps | undefined;
  onTogglePin(actor: ActorDto): void;
}) {
  const hasAttention = (unread?.count ?? 0) > 0;
  const isAgent = actor.kind === "agent";
  return (
    <li {...sortable} className={`group relative flex items-center ${sortable === undefined ? "" : SORTABLE_ROW}`}>
      <a
        href={hashForTarget(`@${actor.handle}`)} data-sidebar-row="" data-sidebar-open={open || undefined} data-sidebar-unread={hasAttention || undefined}
        aria-current={current ? "page" : undefined}
        aria-keyshortcuts={sortable === undefined ? undefined : REORDER_KEYS}
        className={`${CONVERSATION_ROW} ${rowTone(open, hasAttention)}`}
      >
        <Avatar handle={actor.handle} agent={isAgent} size={pinned ? "icon" : "tiny"} seed={actor.avatar_seed} />
        <span className="truncate" title={`@${actor.handle}`}>{actor.handle}</span>
        {isAgent && <span className="sr-only"> (agent)</span>}
        <ThreadMark mark={threads} open={open} />
        {working !== undefined && <Working label={working} />}
        <UnreadBadge unread={unread} className="ml-auto" sidebar />
      </a>
      <button
        type="button"
        data-dm-pin={actor.id}
        aria-label={pinned ? `Unpin @${actor.handle}` : `Pin @${actor.handle}`}
        aria-pressed={pinned}
        onClick={() => onTogglePin(actor)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned={pinned} className={`size-3.5 ${pinned ? "text-signal-600 dark:text-signal-400" : ""}`} />
      </button>
    </li>
  );
}

export interface AccountMenuItemsProps {
  readonly footerPlaces: readonly SidebarFooterPlaceItem[];
  onWillOpenDialog(): void;
  onOpenReleaseFromMenu(): void;
  onOpenShortcuts(): void;
}

/**
 * Shared role-filtered operational destinations (`Runs`, `Debug`, `Manage`) and account actions
 * rendered inside both the desktop sidebar footer menu and the mobile bottom bar's `More` menu.
 */
export function AccountMenuItems({
  footerPlaces,
  onWillOpenDialog,
  onOpenReleaseFromMenu,
  onOpenShortcuts,
}: AccountMenuItemsProps) {
  const { api, signOut } = useSession();
  const { versionLabel, buildSummary, undeployedSummary } = useReleaseState();
  const releaseAriaLabel = `${versionLabel}${buildSummary === undefined ? "" : `, ${buildSummary}`}${
    undeployedSummary === null ? "" : `, ${undeployedSummary.sentence}`
  } — Changelog`;
  const [downloading, setDownloading] = useState(false);

  async function downloadCli() {
    setDownloading(true);
    try {
      const target = await api.runnerPackage();
      if (target === null) throw new Error("This server has no released package yet.");
      saveBlobAs(await api.downloadRunnerPackage(target), cliFileName(target));
    } catch (error) {
      reportFailure("Could not download Pier CLI", messageOf(error));
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      {footerPlaces.map((item) => (
        <Menu.Item
          key={item.kind}
          label={item.label}
          render={<a href={item.href} aria-current={item.open ? "page" : undefined} />}
          className={`${MENU_ITEM} ${item.open ? "font-medium text-ink-900 dark:text-white" : ""}`}
        >
          <Icon
            name={item.sigil}
            className={`size-4 ${item.open ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`}
          />
          <span className="truncate">{item.label}</span>
          {item.working !== undefined && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <Working label={item.working} />
              <span
                aria-hidden="true"
                className="font-mono text-[11px] leading-4 text-ink-500 tabular-nums dark:text-ink-400"
              >
                {item.workingCount}
              </span>
            </span>
          )}
          {item.open && item.working === undefined && (
            <Icon name="check" className="ml-auto size-3.5 text-signal-600 dark:text-signal-400" />
          )}
        </Menu.Item>
      ))}
      <Menu.Separator className="my-1 h-px bg-ink-200 dark:bg-ink-700/80" />
      <Menu.Item
        onClick={() => {
          onWillOpenDialog();
          onOpenShortcuts();
        }}
        className={`${MENU_ITEM} justify-between`}
      >
        <span className="truncate">Keyboard shortcuts</span>
        <kbd
          aria-hidden="true"
          className="shrink-0 rounded border border-ink-300/80 px-1 font-mono text-[10px] leading-4 text-ink-500 dark:border-ink-700 dark:text-ink-400"
        >
          ?
        </kbd>
      </Menu.Item>
      <Menu.Item disabled={downloading} onClick={() => void downloadCli()} className={MENU_ITEM}>
        <span className="truncate">{downloading ? "Downloading…" : "Download CLI"}</span>
      </Menu.Item>
      <Menu.Separator className="my-1 h-px bg-ink-200 dark:bg-ink-700/80" />
      <Menu.Item
        aria-label={releaseAriaLabel}
        onClick={() => {
          onWillOpenDialog();
          onOpenReleaseFromMenu();
        }}
        className={`${MENU_ITEM} flex-col items-stretch justify-center gap-0.5`}
      >
        <span className="flex w-full items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate font-mono text-xs font-medium text-ink-700 dark:text-ink-200">
              {versionLabel}
            </span>
            {undeployedSummary !== null && (
              <span title={undeployedSummary.sentence} className={`${CHIP} shrink-0 tabular-nums ${TONE.sea}`}>
                {undeployedSummary.badge}
              </span>
            )}
          </span>
          <span className="shrink-0 text-[11px] text-ink-400 dark:text-ink-500">Changelog</span>
        </span>
        {buildSummary !== undefined && (
          <span className="w-full truncate font-mono text-[11px] leading-4 text-ink-500 dark:text-ink-400">
            {buildSummary}
          </span>
        )}
        {undeployedSummary !== null && (
          <span className="w-full truncate text-[11px] leading-4 text-sky-800 dark:text-sky-300">
            {undeployedSummary.sidebarNote}
          </span>
        )}
      </Menu.Item>
      <Menu.Separator className="my-1 h-px bg-ink-200 dark:bg-ink-700/80" />
      <Menu.Item onClick={signOut} className={MENU_ITEM}>
        Sign out
      </Menu.Item>
    </>
  );
}

export interface SidebarProps {
  /** What is shown next to the list, if anything. */
  readonly place: Place | undefined;
  /** True on `< 768px` while resolving the smart initial landing for `/`. */
  readonly resolvingMobileLanding?: boolean | undefined;
  readonly liveness: Liveness;
  readonly accountTriggerRef?: Ref<HTMLButtonElement> | undefined;
  onJump(): void;
  onOpenRelease(): void;
  onOpenReleaseFromMenu(): void;
  onOpenShortcuts(): void;
}

export function Sidebar({
  place,
  resolvingMobileLanding = false,
  liveness,
  accountTriggerRef,
  onJump,
  onOpenRelease,
  onOpenReleaseFromMenu,
  onOpenShortcuts,
}: SidebarProps) {
  const openTarget = place?.kind === "conversation" ? place.target : undefined;
  // A channel's Board or Docs (T-913) is one of its views: its row stays open, not the sidebar's Board or Docs.
  const channelView = (place?.kind === "board" || place?.kind === "docs") && place.home !== undefined ? place.home : undefined;
  const openStream = channelView ?? (openTarget === undefined ? undefined : streamOf(openTarget));
  const openSideTask =
    place?.kind === "activity" || place?.kind === "board" || place?.kind === "conversation" ? place.taskRef : undefined;
  const { me } = useSession();
  const desktopSidebar = useDesktopSidebarLayout();
  const { collapsed, toggle: toggleSection } = useSidebarCollapsed();
  const sections = useSidebarSections();
  const { effectiveChannels, effectiveOthers, pinnedDocRefSet, isPinned, isDmPinned, togglePin } = sections;
  const { pinnedEntries, unpinnedChannels, unpinnedOthers } = sections;
  const navRef = useRef<HTMLElement>(null);
  const handingFocusToDialogRef = useRef(false);
  const pendingFocusPinRef = useRef<{ readonly id: string; readonly kind: "channel" | "doc" | "dm" } | undefined>(undefined);

  const inboxResponse = useInbox().data;
  const inbox = useMemo(
    () => new Map(inboxResponse?.entries.map((entry) => [entry.conversation.target, entry])),
    [inboxResponse],
  );
  const dmInboxByTarget = useMemo(
    () => buildDmInboxSummaryByTarget(inboxResponse?.entries, openTarget),
    [inboxResponse?.entries, openTarget],
  );
  const mobileInboxByTarget = useMemo(() => {
    const merged = new Map<string, MobileInboxLookupEntry>(inbox);
    for (const [target, summary] of buildDmInboxSummaryByTarget(inboxResponse?.entries)) {
      merged.set(target, summary);
    }
    return merged;
  }, [inbox, inboxResponse?.entries]);
  const threadInboxEntries = useThreadInbox().data?.entries;
  const threadMarks = useMemo(() => threadUnreadByParent(threadInboxEntries, openTarget), [threadInboxEntries, openTarget]);
  const threadsMark = threadsEntryMark(threadInboxEntries, openTarget);
  const openDocRef = place?.kind === "doc" ? place.ref.toUpperCase() : undefined;
  const openPinnedDoc = openDocRef !== undefined && pinnedDocRefSet.has(openDocRef);
  const threadsOpen = place?.kind === "activity" && place.threads === true;
  const activityOpen = place?.kind === "activity" && !threadsOpen;
  const boardOpen = (place?.kind === "board" && channelView === undefined) || place?.kind === "today";
  const docsOpen = (place?.kind === "docs" && channelView === undefined) || (place?.kind === "doc" && !openPinnedDoc);
  const activityAction = sidebarActivityIndicator(inboxResponse);
  const boardAction = sidebarActionIndicator(boardWithRequests(inboxResponse), { open: boardOpen });
  const docsAction = sidebarActionIndicator(inboxResponse?.docs, { open: place?.kind === "docs" || place?.kind === "doc" });
  const atWork = useRuns().data?.runs.filter((run) => run.status !== "idle") ?? [];
  const footerPlaces = useMemo(
    () => sidebarFooterPlaces({ place, atWorkCount: atWork.length }),
    [place, atWork.length],
  );
  const activeFooterPlace = activeSidebarFooterPlace(footerPlaces);
  const working = new Set(atWork.map((run) => run.agent_handle));
  const channelWorking = useMemo(() => buildChannelWorkingLabels(atWork), [atWork]);
  const dmWorking = useMemo(() => buildDmWorkingLabels(atWork), [atWork]);

  const pinnedSummary = summarizeCollapsedSection(
    pinnedEntries.map((entry) =>
      entry.kind === "channel"
        ? {
            current: entry.channel.target === openTarget && openSideTask === undefined,
            unread: unreadOf(inbox.get(entry.channel.target)),
            working: channelWorking.get(entry.channel.id),
          }
        : entry.kind === "doc"
          ? {
              current: openTarget?.toUpperCase() === entry.doc.ref && openSideTask === undefined,
              unread: unreadOf(inbox.get(entry.doc.ref)),
              working: channelWorking.get(entry.doc.conversation_id),
            }
          : {
              current: false,
              unread: unreadOf(dmInboxByTarget.get(`@${entry.actor.handle}`)),
              working: working.has(entry.actor.handle) ? `@${entry.actor.handle} is working` : undefined,
            },
    ),
  );
  const channelsSummary = summarizeCollapsedSection(
    unpinnedChannels.map((channel) => ({
      current: channel.target === openTarget && openSideTask === undefined,
      unread: unreadOf(inbox.get(channel.target)),
      working: channelWorking.get(channel.id),
    })),
  );
  const [dmsUnfolded, setDmsUnfolded] = useState(false);
  const dmFold = foldDirectMessages(
    unpinnedOthers,
    (actor) =>
      `@${actor.handle}` === openStream ||
      unreadOf(dmInboxByTarget.get(`@${actor.handle}`)) !== undefined ||
      threadMarks.has(`@${actor.handle}`),
    dmsUnfolded,
  );
  const dmFoldText = dmFoldLabel(dmFold, dmsUnfolded, unpinnedOthers.length);
  const shownDmIds = new Set(dmFold.shown.map((actor) => actor.id));
  const dmsSummary = summarizeCollapsedSection(
    unpinnedOthers.map((actor) => ({
      current: false,
      unread: unreadOf(dmInboxByTarget.get(`@${actor.handle}`)),
      working: working.has(actor.handle) ? `@${actor.handle} is working` : undefined,
    })),
  );
  const pinnedKey = pinnedEntries.map((entry) => entry.key).join(",");
  useLayoutEffect(() => {
    const pending = pendingFocusPinRef.current;
    if (pending === undefined) return;
    pendingFocusPinRef.current = undefined;
    const nav = navRef.current;
    if (nav === null) return;
    const attr =
      pending.kind === "doc" ? "data-doc-pin" : pending.kind === "dm" ? "data-dm-pin" : "data-channel-pin";
    const pinButton = nav.querySelector<HTMLButtonElement>(`[${attr}="${CSS.escape(pending.id)}"]`);
    if (pinButton !== null && pinButton.offsetParent !== null) {
      pinButton.focus({ preventScroll: true });
      return;
    }
    if (pending.kind === "doc") {
      const pinnedHeader = nav.querySelector<HTMLButtonElement>('[data-sidebar-section="pinned"]');
      if (pinnedHeader !== null) {
        pinnedHeader.focus({ preventScroll: true });
        return;
      }
      nav.querySelector<HTMLAnchorElement>(`a[href="${CSS.escape(DOCS_HASH)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const destination: SidebarSectionId =
      pending.kind === "dm"
        ? isDmPinned(pending.id)
          ? "pinned"
          : "dms"
        : isPinned(pending.id)
          ? "pinned"
          : "channels";
    nav.querySelector<HTMLButtonElement>(`[data-sidebar-section="${destination}"]`)?.focus({ preventScroll: true });
  }, [pinnedKey, collapsed, isPinned, isDmPinned]);

  const handleToggleChannelPinFromRow = (channel: ListedChannel): void => {
    pendingFocusPinRef.current = { id: channel.id, kind: "channel" };
    togglePin({ id: channel.id, target: channel.target, kind: "channel" });
  };

  const handleUnpinDocFromRow = (doc: DocDto): void => {
    pendingFocusPinRef.current = { id: doc.conversation_id, kind: "doc" };
    togglePin({ id: doc.conversation_id, target: doc.ref, kind: "doc" }, false);
  };

  const handleToggleDmPinFromRow = (actor: ActorDto): void => {
    pendingFocusPinRef.current = { id: actor.id, kind: "dm" };
    togglePin({ id: actor.id, target: `@${actor.handle}`, kind: "dm" });
  };

  if (!desktopSidebar) {
    return (
      <nav
        ref={navRef}
        aria-label="Conversations"
        className={`w-full shrink-0 flex-col bg-ink-100 pt-[var(--safe-top)] dark:bg-ink-950 ${
          place === undefined && !resolvingMobileLanding ? "flex" : "hidden"
        }`}
      >
        {liveness !== "offline" && <StaleReleaseBanner onOpenChangelog={onOpenRelease} />}
        <MobileConversationList
          hiddenBehindPlace={place !== undefined || resolvingMobileLanding}
          inboxReady={inboxResponse !== undefined}
          liveness={liveness}
          atWorkCount={atWork.length}
          collapsed={collapsed}
          pinnedEntries={pinnedEntries}
          unpinnedChannels={unpinnedChannels}
          totalChannelCount={effectiveChannels.length}
          others={effectiveOthers}
          inboxByTarget={mobileInboxByTarget}
          channelWorking={channelWorking}
          dmWorking={dmWorking}
          workingHandles={working}
          threadMarks={threadMarks}
          threadsMark={threadsMark}
          sections={sections}
          onToggleSection={toggleSection}
        />
      </nav>
    );
  }

  return (
    <DesktopSidebar navRef={navRef}>
      <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex h-11 shrink-0 items-center justify-between pr-3.25 pl-4">
          <Wordmark />
          <button
            type="button"
            onClick={onJump}
            aria-haspopup="dialog"
            className="flex items-center gap-2.25 rounded-md border border-ink-200 bg-white py-1 pr-1.75 pl-2.5 text-[13px] leading-4.25 font-medium text-ink-700 shadow-xs hover:border-ink-300 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200 dark:hover:border-ink-500"
          >
            Jump to…
            <kbd aria-hidden="true" className="border-l border-ink-200 pl-1.75 font-sans text-xs text-ink-500 @max-[14.5rem]:hidden dark:border-ink-700 dark:text-ink-400">
              {isApplePlatform(navigator) ? "⌘ K" : "Ctrl K"}
            </kbd>
          </button>
        </div>
        <div className="shrink-0 border-b border-ink-200 px-2.25 pt-1.25 pb-1.5 dark:border-ink-800">
          <ul>
            <NavItem href={ACTIVITY_HASH} open={activityOpen} sigil="activity" label="Activity" action={activityAction} />
            <NavItem
              href={THREADS_HASH} open={threadsOpen} sigil="thread" label="Threads"
              unread={threadsMark === undefined ? undefined : { count: threadsMark.threads, capped: false, mentioned: threadsMark.mentioned }}
            />
            <NavItem href={BOARD_HASH} open={boardOpen} sigil="board" label="Board" action={boardAction} />
          </ul>
          <ul className="mt-1 flex items-stretch justify-between px-0.5 @max-[17rem]:*:flex-1">
            <NavItem href={DOCS_HASH} open={docsOpen} sigil="docs" label="Docs" action={docsAction} />
            <NavItem href={SAVED_HASH} open={place?.kind === "saved"} sigil="saved" label="Saved" />
            <NavItem href={SEARCH_HASH} open={place?.kind === "search"} sigil="search" label="Search" />
          </ul>
        </div>
        <div className="sidebar-sections mr-2.25 min-h-24 flex-1 scroll-pt-8 overflow-y-auto pl-2.25 pb-4 pointer-coarse:scroll-pt-12 [@media(max-height:24rem)]:flex-none [@media(max-height:24rem)]:overflow-visible">
          {pinnedEntries.length > 0 && (
            <SidebarSection
              id="pinned"
              collapsed={collapsed.pinned}
              summary={pinnedSummary}
              onToggle={toggleSection}
            >
              <SortableRows section="pinned" rows={sections.rows.pinned} enabled={sections.ready.pinned} grab="row" reorder={sections.reorder}>
                {({ itemProps }) => pinnedEntries.map((entry) =>
                  entry.kind === "channel" ? (
                    <ChannelSidebarItem
                      key={entry.key}
                      channel={entry.channel}
                      open={entry.channel.target === openStream}
                      current={entry.channel.target === openTarget && openSideTask === undefined}
                      pinned
                      working={channelWorking.get(entry.channel.id)}
                      unread={unreadOf(inbox.get(entry.channel.target))}
                      threads={threadMarks.get(entry.channel.target)}
                      onTogglePin={handleToggleChannelPinFromRow}
                      sortable={itemProps(entry.key)}
                    />
                  ) : entry.kind === "doc" ? (
                    <DocSidebarItem
                      key={entry.key}
                      doc={entry.doc}
                      open={openDocRef === entry.doc.ref || openStream?.toUpperCase() === entry.doc.ref}
                      current={openDocRef === entry.doc.ref}
                      discussionCurrent={openTarget?.toUpperCase() === entry.doc.ref && openSideTask === undefined}
                      working={channelWorking.get(entry.doc.conversation_id)}
                      unread={unreadOf(inbox.get(entry.doc.ref))}
                      onUnpin={handleUnpinDocFromRow}
                      sortable={itemProps(entry.key)}
                    />
                  ) : (
                    <DirectMessageSidebarItem
                      key={entry.key}
                      actor={entry.actor}
                      open={`@${entry.actor.handle}` === openStream}
                      current={`@${entry.actor.handle}` === openTarget}
                      pinned
                      working={working.has(entry.actor.handle) ? `@${entry.actor.handle} is working` : undefined}
                      unread={unreadOf(dmInboxByTarget.get(`@${entry.actor.handle}`))}
                      threads={threadMarks.get(`@${entry.actor.handle}`)}
                      onTogglePin={handleToggleDmPinFromRow}
                      sortable={itemProps(entry.key)}
                    />
                  ),
                )}
              </SortableRows>
            </SidebarSection>
          )}
          {(unpinnedChannels.length > 0 || effectiveChannels.length === 0) && (
            <SidebarSection
              id="channels"
              collapsed={collapsed.channels}
              summary={channelsSummary}
              onToggle={toggleSection}
            >
              <SortableRows section="channels" rows={sections.rows.channels} enabled={sections.ready.channels} grab="row" reorder={sections.reorder}>
                {({ itemProps }) => unpinnedChannels.map((channel) => (
                  <ChannelSidebarItem
                    key={channel.id}
                    channel={channel}
                    open={channel.target === openStream}
                    current={channel.target === openTarget && openSideTask === undefined}
                    pinned={false}
                    working={channelWorking.get(channel.id)}
                    unread={unreadOf(inbox.get(channel.target))}
                    threads={threadMarks.get(channel.target)}
                    onTogglePin={handleToggleChannelPinFromRow}
                    sortable={itemProps(channel.id)}
                  />
                ))}
              </SortableRows>
            </SidebarSection>
          )}
          {(unpinnedOthers.length > 0 || effectiveOthers.length === 0) && (
            <SidebarSection
              id="dms"
              collapsed={collapsed.dms}
              summary={dmsSummary}
              onToggle={toggleSection}
            >
              <SortableRows
                section="dms"
                rows={dmsUnfolded ? sections.rows.dms : sections.rows.dms.filter((row) => shownDmIds.has(row.key))}
                enabled={sections.ready.dms && dmsUnfolded}
                grab="row"
                reorder={sections.reorder}
              >
                {({ itemProps }) => dmFold.shown.map((actor) => (
                  <DirectMessageSidebarItem
                    key={actor.id}
                    actor={actor}
                    open={`@${actor.handle}` === openStream}
                    current={`@${actor.handle}` === openTarget}
                    pinned={false}
                    working={working.has(actor.handle) ? `@${actor.handle} is working` : undefined}
                    unread={unreadOf(dmInboxByTarget.get(`@${actor.handle}`))}
                    threads={threadMarks.get(`@${actor.handle}`)}
                    onTogglePin={handleToggleDmPinFromRow}
                    sortable={itemProps(actor.id)}
                  />
                ))}
              </SortableRows>
              {dmFoldText !== undefined && (
                <DmFoldRow label={dmFoldText} unfolded={dmsUnfolded} onToggle={() => setDmsUnfolded((on) => !on)} />
              )}
            </SidebarSection>
          )}
          <div aria-hidden="true" className="sidebar-harbor hidden" />
        </div>
      </div>
      <div className="shrink-0 border-t border-ink-200 p-1.5 dark:border-ink-800">
        <Menu.Root
          onOpenChange={(open) => {
            if (open) handingFocusToDialogRef.current = false;
          }}
        >
          <Menu.Trigger
            ref={accountTriggerRef}
            className={`flex min-h-10 w-full items-center gap-2.25 rounded-md px-2.5 py-1.5 pointer-coarse:min-h-11 text-left transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-signal-500/50 ${
              activeFooterPlace !== undefined
                ? "bg-white shadow-xs ring-1 ring-ink-200 hover:bg-white data-popup-open:bg-white dark:bg-ink-800 dark:ring-ink-700/60 dark:hover:bg-ink-800 dark:data-popup-open:bg-ink-800"
                : "hover:bg-ink-200/60 data-popup-open:bg-ink-200/70 dark:hover:bg-ink-800/70 dark:data-popup-open:bg-ink-800"
            }`}
          >
            <Avatar handle={me.handle} agent={me.kind === "agent"} size="small" seed={me.avatar_seed} />
            <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2">
              <span className="block truncate text-sm leading-tight font-medium text-ink-900 dark:text-ink-100">
                @{me.handle}
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-xs leading-tight text-ink-500 dark:text-ink-400">
                <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${LIVENESS[liveness].dot}`} />
                <span className="truncate">{LIVENESS[liveness].label}</span>
                {activeFooterPlace !== undefined && (
                  <>
                    <span aria-hidden="true" className="shrink-0 text-ink-400 dark:text-ink-500">
                      ·
                    </span>
                    <span className="shrink-0 font-medium text-ink-700 dark:text-ink-200">
                      {activeFooterPlace.label}
                    </span>
                  </>
                )}
              </span>
            </span>
            <Icon name="updown" className="size-3.5 shrink-0 text-ink-400 dark:text-ink-500" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="top" align="start" sideOffset={6} className="z-50 outline-none">
              <Menu.Popup
                finalFocus={() => !handingFocusToDialogRef.current}
                className={`${SURFACE} ${POP} max-h-[calc(var(--available-height)-var(--safe-top))] w-[var(--anchor-width)] min-w-52 max-w-[calc(100vw-0.75rem-var(--safe-left)-var(--safe-right))] overflow-y-auto overscroll-contain p-1`}
              >
                <AccountMenuItems
                  footerPlaces={footerPlaces}
                  onWillOpenDialog={() => {
                    handingFocusToDialogRef.current = true;
                  }}
                  onOpenReleaseFromMenu={onOpenReleaseFromMenu}
                  onOpenShortcuts={onOpenShortcuts}
                />
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </DesktopSidebar>
  );
}
