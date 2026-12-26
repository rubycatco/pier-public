import { Menu } from "@base-ui/react/menu";
import { useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";

import type { ActorDto, ChannelsResponse, DocDto, InboxEntry } from "@pier/shared/protocol";
import {
  ChannelIcon,
  type ChannelVisibilityKind,
  CHIP,
  Icon,
  PinIcon,
  TONE,
  type Unread,
  UnreadBadge,
  ICON_BUTTON,
  navRowClass,
  Working,
} from "@pier/design/bits";
import { Wordmark } from "@pier/design/brand";
import { MENU_ITEM, POP, reportFailure, SURFACE } from "@pier/design/kit";

import { marksMention, sidebarActionIndicator } from "../messages/inboxSummary.ts";
import { threadsEntryMark, threadUnreadByParent, type ThreadUnreadMark } from "../messages/threadInbox.ts";
import type { BoardLink } from "../tasks/boardNavigation.ts";
import {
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
  buildChannelWorkingLabels,
  buildDmInboxSummaryByTarget,
  channelBareName,
  sidebarFooterPlaces,
  summarizeCollapsedSection,
  type SidebarFooterPlaceItem,
  type SidebarSectionId,
} from "../sidebar.ts";
import { isApplePlatform } from "../keyboard.ts";
import { useShowShortcuts } from "./KeyboardShortcuts.tsx";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import { SkyStrip } from "./SkyStrip.tsx";
import type { Liveness } from "../sync/eventSocket.ts";
import { Avatar } from "./Avatar.tsx";
import { cliFileName } from "../manage/cliInstall.ts";
import { saveBlobAs } from "./ImagePreview.tsx";
import type { SortableItemProps } from "./useSortableList.ts";
import { SidebarSection } from "./SidebarSection.tsx";
import { SidebarWharf } from "./SidebarWharf.tsx";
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
  connecting: { label: "Connecting…", dot: "bg-ink-400" },
  offline: { label: "Offline, retrying", dot: "bg-amber-500" },
};

type ListedChannel = ChannelsResponse["channels"][number];
const REORDER_KEYS = "Meta+Shift+ArrowUp Meta+Shift+ArrowDown Control+Shift+ArrowUp Control+Shift+ArrowDown";

const unreadOf = (
  entry: Pick<InboxEntry, "unread" | "unread_capped" | "mentioned" | "needs_me" | "later_until"> | undefined,
  isDoc = false,
): Unread | undefined =>
  entry === undefined || entry.unread <= 0
    ? undefined
    : { count: entry.unread, capped: entry.unread_capped, mentioned: marksMention(entry, isDoc) };

const CONVERSATION_ROW = `${navRowClass("item")} flex-1`;
const PIN_BUTTON = `${navRowClass("action")} absolute right-1`;

/** Keep the marks together. With little room, give them a second line even before the pin appears. */
function RowMarks({ threads, open, working, unread }: {
  readonly threads?: ThreadUnreadMark | undefined;
  readonly open: boolean;
  readonly working: string | undefined;
  readonly unread: Unread | undefined;
}) {
  if (!threads && !working && !unread) return null;
  return (
    <span className="ml-auto flex flex-wrap items-center justify-end gap-1 @max-[13rem]:has-[>:nth-child(3)]:basis-full @max-[11.25rem]:has-[>:nth-child(2)]:basis-full">
      <ThreadMark mark={threads} open={open} />
      {working !== undefined && <Working label={working} />}
      <UnreadBadge unread={unread} sidebar />
    </span>
  );
}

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
        className={`${CONVERSATION_ROW} ${rowTone(open, hasAttention || threads !== undefined, !channel.member)}`}
      >
        <ChannelIcon
          kind={kind}
          className={rowIcon(open)}
        />
        <span className="flex-1 truncate" title={channel.target}>{label}</span>
        {kind === "private" && <span className="sr-only"> (private channel)</span>}
        <RowMarks threads={threads} open={open} working={working} unread={unread} />
      </a>
      <button
        type="button"
        data-channel-pin={channel.id}
        aria-label={pinned ? `Unpin ${channel.target}` : `Pin ${channel.target}`}
        aria-pressed={pinned}
        onClick={() => onTogglePin(channel)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned={pinned} />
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
        <span className="flex-1 truncate">{doc.title}</span>
        {isPrivateHome && <span className="sr-only"> (private channel)</span>}
        <RowMarks open={open} working={working} unread={unread} />
      </a>
      <button
        type="button"
        data-doc-pin={doc.conversation_id}
        aria-label={`Unpin ${doc.ref}`}
        aria-pressed={true}
        onClick={() => onUnpin(doc)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned />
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
        className={`${CONVERSATION_ROW} ${rowTone(open, hasAttention || threads !== undefined)}`}
      >
        <Avatar handle={actor.handle} agent={isAgent} size="icon" seed={actor.avatar_seed} runtime={actor.runtime} />
        <span className="flex-1 truncate" title={`@${actor.handle}`}>{actor.handle}</span>
        {isAgent && <span className="sr-only"> (agent)</span>}
        <RowMarks threads={threads} open={open} working={working} unread={unread} />
      </a>
      <button
        type="button"
        data-dm-pin={actor.id}
        aria-label={pinned ? `Unpin @${actor.handle}` : `Pin @${actor.handle}`}
        aria-pressed={pinned}
        onClick={() => onTogglePin(actor)}
        className={PIN_BUTTON}
      >
        <PinIcon pinned={pinned} />
      </button>
    </li>
  );
}

export interface AccountMenuItemsProps {
  /** Whether the containing menu is open (disables live undeployed refetches while closing). */
  readonly open: boolean;
  /** The phone's More menu lists the workspace destinations first; the desktop sidebar shows them on the rail. */
  readonly footerPlaces?: readonly SidebarFooterPlaceItem[] | undefined;
  onWillOpenDialog(): void;
  onOpenReleaseFromMenu(): void;
  onOpenShortcuts(): void;
}

/** Account actions in the desktop sidebar's account menu and the phone's `More` menu, after `footerPlaces` if any. */
export function AccountMenuItems({
  open,
  footerPlaces = [],
  onWillOpenDialog,
  onOpenReleaseFromMenu,
  onOpenShortcuts,
}: AccountMenuItemsProps) {
  const { api, signOut } = useSession();
  const showShortcuts = useShowShortcuts();
  const { versionLabel, buildSummary, undeployedSummary } = useReleaseState({ includeUndeployed: open });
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
            name={item.kind}
            className={`size-4 ${item.open ? "text-ink-950 dark:text-ink-50" : "text-ink-400 dark:text-ink-500"}`}
          />
          <span className="truncate">{item.label}</span>
          {item.working !== undefined && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <Working label={item.working} />
              <span
                aria-hidden="true"
                className="font-mono text-[11px] leading-4 text-ink-500 tabular-nums dark:text-ink-400"
              >
                <span className="md:hidden">{item.working}</span>
                <span className="max-md:hidden">{item.workingCount}</span>
              </span>
            </span>
          )}
          {item.open && item.working === undefined && (
            <Icon name="check" className="ml-auto size-3.5 text-ink-950 dark:text-ink-50" />
          )}
        </Menu.Item>
      ))}
      {footerPlaces.length > 0 && <Menu.Separator className="my-1 h-px bg-ink-200 dark:bg-ink-700/80" />}
      {showShortcuts && (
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
            className="shrink-0 border border-hairline px-1 font-mono text-[10px] leading-4 text-ink-500 dark:text-ink-400"
          >
            ?
          </kbd>
        </Menu.Item>
      )}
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
              <span title={undeployedSummary.sentence} className={`${CHIP} shrink-0 tabular-nums ${TONE.active}`}>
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
          <span className="w-full truncate text-[11px] leading-4 text-ink-600 dark:text-ink-300">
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
  readonly boardLink: BoardLink;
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
  boardLink,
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
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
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
  const boardOpen = place?.kind === "board" && channelView === undefined;
  const docsOpen = (place?.kind === "docs" && channelView === undefined) || (place?.kind === "doc" && !openPinnedDoc);
  const docsAction = sidebarActionIndicator(inboxResponse?.docs);
  const runs = useRuns().data?.runs;
  const atWork = useMemo(() => runs?.filter((run) => run.status !== "idle") ?? [], [runs]);
  const footerPlaces = useMemo(
    () => sidebarFooterPlaces({ place, atWorkCount: atWork.length }),
    [place, atWork.length],
  );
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
              unread: unreadOf(inbox.get(entry.doc.ref), true),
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
        className={`on-sky mobile-sky w-full shrink-0 flex-col bg-sidebar pt-[var(--safe-top)] ${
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
          sections={sections}
          onToggleSection={toggleSection}
        />
      </nav>
    );
  }

  return (
    <DesktopSidebar navRef={navRef}>
      <div className="sidebar-rail flex w-[57px] shrink-0 flex-col">
        <div className="flex h-13 shrink-0 items-center justify-center pt-1"><Wordmark compact /></div>
        <div className="flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto pb-2">
          <ul className="mt-1 mb-2 w-full space-y-1 px-1">
            <NavItem
              href={THREADS_HASH} open={threadsOpen} sigil="thread" label="Threads"
              unread={threadsMark === undefined ? undefined : { count: threadsMark.threads, capped: false, mentioned: threadsMark.mentioned }}
            />
            <NavItem open={boardOpen} sigil="board" label="Board" {...boardLink} />
            <NavItem href={DOCS_HASH} open={docsOpen} sigil="docs" label="Docs" action={docsAction} />
            <NavItem href={SAVED_HASH} open={place?.kind === "saved"} sigil="saved" label="Saved" />
            <NavItem href={SEARCH_HASH} open={place?.kind === "search"} sigil="search" label="Search" />
          </ul>
          <SidebarWharf places={footerPlaces} />
          <Menu.Root
            open={accountMenuOpen}
            onOpenChange={(open) => {
              if (open) handingFocusToDialogRef.current = false;
              setAccountMenuOpen(open);
            }}
          >
            <Menu.Trigger
              ref={accountTriggerRef}
              className={`${ICON_BUTTON} relative my-2`}
              aria-label={`@${me.handle}, ${LIVENESS[liveness].label}`}
              title={`@${me.handle} · ${LIVENESS[liveness].label}`}
            >
              <Avatar handle={me.handle} agent={me.kind === "agent"} size="small" seed={me.avatar_seed} />
              <span aria-hidden="true" className={`absolute right-0 bottom-0 size-2 rounded-full ring-1 ring-white ${LIVENESS[liveness].dot}`} />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="top" align="start" sideOffset={6} className="z-50 outline-none">
                <Menu.Popup
                  finalFocus={() => !handingFocusToDialogRef.current}
                  className={`${SURFACE} ${POP} max-h-[calc(var(--available-height)-var(--safe-top))] w-[var(--anchor-width)] min-w-52 max-w-[calc(100vw-0.75rem-var(--safe-left)-var(--safe-right))] overflow-y-auto overscroll-contain p-1`}
                >
                  <AccountMenuItems
                    open={accountMenuOpen}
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
      </div>
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        <div className="shrink-0 px-2.5 pt-3 pb-2.5 pointer-coarse:py-1 @max-[11.25rem]:px-1.5">
          <button type="button" onClick={onJump} aria-haspopup="dialog" className={`${navRowClass("jump")} w-full`}>
            <Icon name="search" monochrome className="mx-px size-3.5" />
            Jump to…
            <kbd aria-hidden="true" className="ml-auto font-sans text-[11px] @max-[10rem]:hidden">
              {isApplePlatform(navigator) ? "⌘ K" : "Ctrl K"}
            </kbd>
          </button>
        </div>
        <div className="sidebar-sections flex min-h-24 flex-1 flex-col scroll-pt-8 overflow-y-auto overscroll-contain pointer-coarse:scroll-pt-12">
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
                      unread={unreadOf(inbox.get(entry.doc.ref), true)}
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
                rows={dmFold.hidden.length === 0 ? sections.rows.dms : sections.rows.dms.filter((row) => shownDmIds.has(row.key))}
                enabled={sections.ready.dms && dmFold.hidden.length === 0}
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
      <SkyStrip />
    </DesktopSidebar>
  );
}
