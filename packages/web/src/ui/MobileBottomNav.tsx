import { Menu } from "@base-ui/react/menu";
import { useEffect, useMemo, useRef, useState, type MouseEventHandler, type ReactNode, type Ref } from "react";

import { sidebarActionIndicator, type SidebarActionIndicator } from "../messages/inboxSummary.ts";
import { describeThreadUnreadMark, threadsEntryMark } from "../messages/threadInbox.ts";
import { describeMobileUnread, mobileThreadsUnread } from "../mobileSidebar.ts";
import { BOARD_HASH, CHANNELS_HASH, DOCS_HASH, THREADS_HASH, type Place } from "../routes.ts";
import {
  activeSidebarFooterPlace,
  buildChannelWorkingLabels,
  buildDmInboxSummaryByTarget,
  mobileNavActiveTab,
  sidebarFooterPlaces,
  summarizeMobileChannelsTab,
} from "../sidebar.ts";
import { savedFooterPlace } from "../saved/saved.ts";
import { isArchived } from "../agents/archived.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import type { BoardLink } from "../tasks/boardNavigation.ts";
import { Avatar, Icon } from "./bits.tsx";
import { MobileCount, MobileUnreadBadge } from "./MobileCount.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { useReleaseState } from "./ReleaseInfo.tsx";
import {
  useActors,
  useChannelPins,
  useDesktopSidebarLayout,
  useInbox,
  useRuns,
  useSession,
  useThreadInbox,
} from "./session.ts";
import { AccountMenuItems, LIVENESS } from "./Sidebar.tsx";

function describeActionIndicator(indicator: SidebarActionIndicator): string | undefined {
  if (indicator.kind === "none") return undefined;
  if (indicator.kind === "dot") return "unread activity";
  return `${indicator.count}${indicator.capped ? " or more" : ""} ${
    indicator.count === 1 ? "item needs" : "items need"
  } your attention`;
}

const TAB = "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 overflow-hidden pt-[min(var(--safe-bottom),0.25rem)] transition-colors select-none focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset focus-visible:outline-none";

function tabTone(open: boolean): string {
  if (open) return "font-bold text-signal-700 dark:text-signal-300";
  return "font-medium text-ink-500 hover:text-ink-800 dark:text-ink-400 dark:hover:text-ink-200";
}

function CompactActionPill({ indicator }: { readonly indicator: SidebarActionIndicator }) {
  if (indicator.kind === "none") return null;
  if (indicator.kind === "dot") {
    return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-ink-400 dark:bg-ink-500" />;
  }
  return <MobileCount tone="action" count={indicator.count} capped={indicator.capped} />;
}

function MobileTabContents({
  open,
  sigil,
  label,
  children,
}: {
  readonly open: boolean;
  readonly sigil: "thread" | "hash" | "board" | "docs" | "more";
  readonly label: string;
  readonly children?: ReactNode;
}) {
  return (
    <>
      {open && <span data-tab-indicator aria-hidden="true" className="absolute inset-x-3 top-0 h-0.5 rounded-b-full bg-signal-500" />}
      <span aria-hidden="true" className="@container/tab relative flex h-4 w-full items-center justify-center">
        <Icon name={sigil} className={`size-4 ${open ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`} />
        {/* Only the space before a wide count shrinks. The icon stays over the middle of its label. */}
        <span className="absolute inset-x-0 -top-1 flex items-center before:w-[calc(50%+0.5rem)]">
          {children}
        </span>
      </span>
      <span aria-hidden="true" className="max-w-full truncate text-[11px] leading-3">
        {label}
      </span>
    </>
  );
}

function MobileNavLink({
  navId,
  href,
  label,
  ariaLabel,
  action,
  onClick,
  open,
  current,
  badge,
}: {
  readonly navId: "threads" | "channels" | "board" | "docs";
  readonly href: string;
  readonly label: string;
  readonly ariaLabel?: string | undefined;
  readonly action?: SidebarActionIndicator;
  readonly onClick?: MouseEventHandler<HTMLAnchorElement>;
  readonly open: boolean;
  readonly current: boolean;
  readonly badge?: ReactNode;
}) {
  const detail = action === undefined ? undefined : describeActionIndicator(action);
  return (
    <a
      href={href}
      onClick={onClick}
      data-mobile-nav={navId}
      aria-label={ariaLabel ?? (detail === undefined ? label : `${label}, ${detail}`)}
      aria-current={current ? "page" : undefined}
      className={`${TAB} ${tabTone(open)}`}
    >
      <MobileTabContents open={open} sigil={navId === "channels" ? "hash" : navId === "threads" ? "thread" : navId} label={label}>
        {action === undefined ? badge : <CompactActionPill indicator={action} />}
      </MobileTabContents>
    </a>
  );
}

export interface MobileBottomNavProps {
  readonly boardLink: BoardLink;
  readonly place: Place | undefined;
  readonly liveness: Liveness;
  readonly moreTriggerRef?: Ref<HTMLButtonElement> | undefined;
  onOpenReleaseFromMenu(): void;
  onOpenShortcuts(): void;
}

/**
 * Single-handed bottom navigation bar (`40px` + `--safe-bottom`) shown on narrow screens (`< 768px`)
 * and hidden automatically while the software keyboard is open (`html[data-keyboard-open="true"]`).
 */
export function MobileBottomNav({
  boardLink,
  place,
  liveness,
  moreTriggerRef,
  onOpenReleaseFromMenu,
  onOpenShortcuts,
}: MobileBottomNavProps) {
  const { me } = useSession();
  const desktopSidebar = useDesktopSidebarLayout();
  const [menuOpen, setMenuOpen] = useState(false);
  const handingFocusToDialogRef = useRef(false);

  useEffect(() => {
    if (desktopSidebar && menuOpen) {
      setMenuOpen(false);
    }
  }, [desktopSidebar, menuOpen]);

  const { effectiveChannels } = useChannelPins();
  const others = (useActors().data?.actors ?? []).filter((actor) => actor.id !== me.id && !isArchived(actor));
  const inboxResponse = useInbox().data;
  const inboxByTarget = useMemo(
    () => new Map(inboxResponse?.entries.map((entry) => [entry.conversation.target, entry])),
    [inboxResponse],
  );
  const atWork = useRuns().data?.runs.filter((run) => run.status !== "idle") ?? [];
  const workingHandles = useMemo(() => new Set(atWork.map((run) => run.agent_handle)), [atWork]);
  const channelWorking = useMemo(() => buildChannelWorkingLabels(atWork), [atWork]);
  const { undeployedSummary } = useReleaseState();

  const openTarget = place?.kind === "conversation" ? place.target : undefined;
  const openSideTask =
    place?.kind === "activity" || place?.kind === "board" || place?.kind === "conversation" ? place.taskRef : undefined;
  const dmInboxByTarget = useMemo(
    () => buildDmInboxSummaryByTarget(inboxResponse?.entries, openTarget),
    [inboxResponse?.entries, openTarget],
  );

  const activeTab = mobileNavActiveTab(place);
  // The same count as the desktop sidebar's Threads entry: threads with unread replies, the one open now left out.
  const threadsMark = threadsEntryMark(useThreadInbox().data?.entries, openTarget);
  const docsAction = sidebarActionIndicator(inboxResponse?.docs, {
    open: place?.kind === "docs" || place?.kind === "doc",
  });
  const channelsSummary = useMemo(
    () =>
      summarizeMobileChannelsTab({
        channels: effectiveChannels,
        others,
        inboxByTarget,
        dmInboxByTarget,
        channelWorking,
        workingHandles,
        openTarget,
        openSideTask,
      }),
    [effectiveChannels, others, inboxByTarget, dmInboxByTarget, channelWorking, workingHandles, openTarget, openSideTask],
  );

  const footerPlaces = useMemo(
    () => [savedFooterPlace(place), ...sidebarFooterPlaces({ place, atWorkCount: atWork.length })],
    [place, atWork.length],
  );
  const activeFooterPlace = activeSidebarFooterPlace(footerPlaces);

  const channelsParts = ["Channels"];
  if (channelsSummary.unread !== undefined && channelsSummary.unread.count > 0) {
    channelsParts.push(describeMobileUnread(channelsSummary.unread));
  }
  if (place !== undefined && channelsSummary.working !== undefined) {
    channelsParts.push(channelsSummary.working);
  }

  // Runs shows the live count inside More. Keep it in the trigger's accessible name as well.
  const showWork = place !== undefined && atWork.length > 0;
  const moreParts = ["More"];
  if (activeFooterPlace !== undefined) moreParts.push(activeFooterPlace.label);
  if (showWork) moreParts.push(`${atWork.length} ${atWork.length === 1 ? "Run" : "Runs"} at work`);

  const moreOpen = activeTab === "more";

  return (
    <nav
      aria-label="Workspace"
      data-mobile-bottom-nav=""
      className="shrink-0 border-t border-ink-200 bg-ink-100/90 pb-[var(--safe-bottom)] backdrop-blur-xs md:hidden dark:border-ink-800 dark:bg-ink-950/95"
    >
      <div className="flex h-10 items-stretch">
        <MobileNavLink
          navId="threads"
          href={THREADS_HASH}
          label="Threads"
          ariaLabel={threadsMark === undefined ? "Threads" : `Threads, ${describeThreadUnreadMark(threadsMark)}`}
          open={activeTab === "threads"}
          current={activeTab === "threads"}
          badge={threadsMark !== undefined && <MobileUnreadBadge unread={mobileThreadsUnread(threadsMark)} compact />}
        />
        <MobileNavLink
          navId="channels"
          href={CHANNELS_HASH}
          label="Channels"
          ariaLabel={channelsParts.join(", ")}
          open={activeTab === "channels"}
          current={place === undefined}
          badge={place !== undefined && <MobileUnreadBadge unread={channelsSummary.unread} compact />}
        />
        <MobileNavLink
          navId="board"
          href={BOARD_HASH}
          label="Board"
          ariaLabel={boardLink.action.kind === "count" ? `Board, Decisions, ${boardLink.action.count}${boardLink.action.capped ? " or more" : ""}` : undefined}
          open={activeTab === "board"}
          current={place?.kind === "board" && activeTab === "board"}
          {...boardLink}
        />
        <MobileNavLink
          navId="docs"
          href={DOCS_HASH}
          label="Docs"
          open={activeTab === "docs"}
          current={place?.kind === "docs" && activeTab === "docs"}
          action={docsAction}
        />
        <Menu.Root
          open={menuOpen}
          onOpenChange={(nextOpen) => {
            if (nextOpen) handingFocusToDialogRef.current = false;
            setMenuOpen(nextOpen);
          }}
        >
          <Menu.Trigger
            ref={moreTriggerRef}
            data-mobile-nav="more"
            data-liveness={liveness}
            aria-label={moreParts.join(", ")}
            className={`${TAB} data-popup-open:bg-ink-200/60 dark:data-popup-open:bg-ink-800/70 ${tabTone(moreOpen)}`}
          >
            <MobileTabContents open={moreOpen} sigil="more" label="More">
              {liveness !== "live" && (
                <span className={`size-1.5 shrink-0 rounded-full ${LIVENESS[liveness].dot}`} />
              )}
              {liveness === "live" && atWork.length === 0 && undeployedSummary !== null && (
                <span className="size-1.5 shrink-0 rounded-full bg-sky-500" />
              )}
            </MobileTabContents>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner
              side="top"
              align="end"
              sideOffset={6}
              collisionPadding={6}
              className="z-50 outline-none md:hidden"
            >
              <Menu.Popup
                finalFocus={() => !handingFocusToDialogRef.current}
                className={`${SURFACE} ${POP} max-h-[calc(var(--available-height)-var(--safe-top))] w-64 max-w-[calc(100vw-0.75rem-var(--safe-left)-var(--safe-right))] overflow-y-auto overscroll-contain p-1`}
              >
                <div className="flex items-center gap-2.5 px-2 py-1.5">
                  <Avatar handle={me.handle} agent={me.kind === "agent"} size="small" seed={me.avatar_seed} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm leading-tight font-medium text-ink-900 dark:text-ink-100">
                      @{me.handle}
                    </p>
                    <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-tight text-ink-500 dark:text-ink-400">
                      <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${LIVENESS[liveness].dot}`} />
                      <span className="truncate">{LIVENESS[liveness].label}</span>
                    </p>
                  </div>
                </div>
                <Menu.Separator className="my-1 h-px bg-ink-200 dark:bg-ink-700/80" />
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
    </nav>
  );
}
