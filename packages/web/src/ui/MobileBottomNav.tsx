import { Menu } from "@base-ui/react/menu";
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";

import {
  sidebarActionIndicator,
  sidebarActivityIndicator,
  type SidebarActionIndicator,
} from "../messages/inboxSummary.ts";
import { ACTIVITY_HASH, BOARD_HASH, CHANNELS_HASH, DOCS_HASH, type Place } from "../routes.ts";
import {
  activeSidebarFooterPlace,
  buildChannelWorkingLabels,
  buildDmInboxSummaryByTarget,
  mobileNavActiveTab,
  sidebarFooterPlaces,
  summarizeMobileChannelsTab,
  type CollapsedSectionSummary,
} from "../sidebar.ts";
import { isArchived } from "../agents/archived.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import { Avatar, Icon, type Unread } from "./bits.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { useReleaseState } from "./ReleaseInfo.tsx";
import {
  useActors,
  useChannelPins,
  useDesktopSidebarLayout,
  useInbox,
  useRuns,
  useSession,
} from "./session.ts";
import { AccountMenuItems, LIVENESS } from "./Sidebar.tsx";

function describeActionIndicator(indicator: SidebarActionIndicator): string | undefined {
  if (indicator.kind === "none") return undefined;
  if (indicator.kind === "dot") return "unread activity";
  return `${indicator.count}${indicator.capped ? " or more" : ""} ${
    indicator.count === 1 ? "item needs" : "items need"
  } your attention`;
}

function describeUnread(unread: Unread): string {
  return `${unread.count}${unread.capped ? " or more" : ""} unread${unread.mentioned ? ", you are mentioned" : ""}`;
}

function tabTone(open: boolean, hasAttention: boolean): string {
  if (open) return "font-semibold text-ink-900 dark:text-white";
  if (hasAttention) return "font-semibold text-ink-900 dark:text-ink-100";
  return "font-medium text-ink-500 hover:text-ink-800 dark:text-ink-400 dark:hover:text-ink-200";
}

function CompactActionPill({ indicator }: { readonly indicator: SidebarActionIndicator }) {
  if (indicator.kind === "none") return null;
  if (indicator.kind === "dot") {
    return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-ink-400 dark:bg-ink-500" />;
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex min-w-4 shrink-0 items-center justify-center rounded-md bg-amber-500 px-1 text-center text-[10px] leading-3.5 font-semibold text-white tabular-nums"
    >
      {indicator.count}
      {indicator.capped ? "+" : ""}
    </span>
  );
}

function CompactChannelsBadges({ summary }: { readonly summary: CollapsedSectionSummary }) {
  const { unread, working } = summary;
  const hasUnread = unread !== undefined && unread.count > 0;
  return (
    <>
      {working !== undefined && (
        <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-0.5">
          <span className="size-1.5 animate-pulse rounded-full bg-signal-500" />
          {!hasUnread && (
            <>
              <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:200ms]" />
              <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:400ms]" />
            </>
          )}
        </span>
      )}
      {hasUnread && (
        <span
          aria-hidden="true"
          className={`inline-flex min-w-4 shrink-0 items-center justify-center rounded-md px-1 text-center text-[10px] leading-3.5 font-semibold tabular-nums ${
            unread.mentioned
              ? "bg-red-600 text-white"
              : "bg-ink-200 text-ink-700 dark:bg-ink-700 dark:text-ink-100"
          }`}
        >
          {unread.mentioned ? "@" : ""}
          {unread.count}
          {unread.capped ? "+" : ""}
        </span>
      )}
    </>
  );
}

function MobileNavLink({
  navId,
  href,
  label,
  ariaLabel,
  sigil,
  open,
  current,
  hasAttention,
  badge,
}: {
  readonly navId: "activity" | "channels" | "board" | "docs";
  readonly href: string;
  readonly label: string;
  readonly ariaLabel: string;
  readonly sigil: "activity" | "hash" | "board" | "docs";
  readonly open: boolean;
  readonly current: boolean;
  readonly hasAttention: boolean;
  readonly badge?: ReactNode;
}) {
  return (
    <a
      href={href}
      data-mobile-nav={navId}
      aria-label={ariaLabel}
      aria-current={current ? "page" : undefined}
      className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 overflow-hidden px-1 transition-colors select-none focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset focus-visible:outline-none ${tabTone(open, hasAttention)}`}
    >
      {open && <span aria-hidden="true" className="absolute inset-x-3 top-0 h-0.5 rounded-b-full bg-signal-500" />}
      <span aria-hidden="true" className="flex h-4 max-w-full items-center justify-center gap-1">
        <Icon
          name={sigil}
          className={`size-4 ${
            open
              ? "text-signal-600 dark:text-signal-400"
              : hasAttention
                ? "text-ink-700 dark:text-ink-200"
                : "text-ink-400 dark:text-ink-500"
          }`}
        />
        {badge}
      </span>
      <span aria-hidden="true" className="max-w-full truncate text-[10px] leading-3">
        {label}
      </span>
    </a>
  );
}

export interface MobileBottomNavProps {
  readonly place: Place | undefined;
  readonly liveness: Liveness;
  readonly notificationsEnabled: boolean;
  readonly moreTriggerRef?: Ref<HTMLButtonElement> | undefined;
  onOpenNotifications(): void;
  onOpenReleaseFromMenu(): void;
  onOpenShortcuts(): void;
  onOpenAvatar(): void;
}

/**
 * Single-handed bottom navigation bar (`40px` + `--safe-bottom`) shown on narrow screens (`< 768px`)
 * and hidden automatically while the software keyboard is open (`html[data-keyboard-open="true"]`).
 */
export function MobileBottomNav({
  place,
  liveness,
  notificationsEnabled,
  moreTriggerRef,
  onOpenNotifications,
  onOpenReleaseFromMenu,
  onOpenShortcuts,
  onOpenAvatar,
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
  const activityAction = sidebarActivityIndicator(inboxResponse);
  const boardAction = sidebarActionIndicator(inboxResponse?.board, { open: place?.kind === "board" });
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
    () => sidebarFooterPlaces({ place, atWorkCount: atWork.length }),
    [place, atWork.length],
  );
  const activeFooterPlace = activeSidebarFooterPlace(footerPlaces);

  const activityDetail = describeActionIndicator(activityAction);
  const boardDetail = describeActionIndicator(boardAction);
  const docsDetail = describeActionIndicator(docsAction);
  const channelsParts = ["Channels"];
  if (channelsSummary.unread !== undefined && channelsSummary.unread.count > 0) {
    channelsParts.push(describeUnread(channelsSummary.unread));
  }
  if (channelsSummary.working !== undefined) {
    channelsParts.push(channelsSummary.working);
  }

  const moreParts = ["More"];
  if (activeFooterPlace !== undefined) moreParts.push(activeFooterPlace.label);
  if (atWork.length > 0) moreParts.push(`${atWork.length} at work`);

  const moreOpen = activeTab === "more";
  const moreAttention = liveness === "offline" || atWork.length > 0;

  return (
    <nav
      aria-label="Workspace"
      data-mobile-bottom-nav=""
      className="shrink-0 border-t border-ink-200 bg-ink-100/90 pb-[var(--safe-bottom)] backdrop-blur-xs md:hidden dark:border-ink-800 dark:bg-ink-950/95"
    >
      <div className="flex h-10 items-stretch">
        <MobileNavLink
          navId="activity"
          href={ACTIVITY_HASH}
          label="Activity"
          ariaLabel={activityDetail === undefined ? "Activity" : `Activity, ${activityDetail}`}
          sigil="activity"
          open={activeTab === "activity"}
          current={place?.kind === "activity"}
          hasAttention={activityAction.kind === "count"}
          badge={<CompactActionPill indicator={activityAction} />}
        />
        <MobileNavLink
          navId="channels"
          href={CHANNELS_HASH}
          label="Channels"
          ariaLabel={channelsParts.join(", ")}
          sigil="hash"
          open={activeTab === "channels"}
          current={place === undefined}
          hasAttention={(channelsSummary.unread?.count ?? 0) > 0}
          badge={<CompactChannelsBadges summary={channelsSummary} />}
        />
        <MobileNavLink
          navId="board"
          href={BOARD_HASH}
          label="Board"
          ariaLabel={boardDetail === undefined ? "Board" : `Board, ${boardDetail}`}
          sigil="board"
          open={activeTab === "board"}
          current={place?.kind === "board"}
          hasAttention={boardAction.kind === "count"}
          badge={<CompactActionPill indicator={boardAction} />}
        />
        <MobileNavLink
          navId="docs"
          href={DOCS_HASH}
          label="Docs"
          ariaLabel={docsDetail === undefined ? "Docs" : `Docs, ${docsDetail}`}
          sigil="docs"
          open={activeTab === "docs"}
          current={place?.kind === "docs"}
          hasAttention={docsAction.kind === "count"}
          badge={<CompactActionPill indicator={docsAction} />}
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
            className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 overflow-hidden px-1 transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset data-popup-open:bg-ink-200/60 dark:data-popup-open:bg-ink-800/70 ${tabTone(moreOpen, moreAttention)}`}
          >
            {moreOpen && (
              <span aria-hidden="true" className="absolute inset-x-3 top-0 h-0.5 rounded-b-full bg-signal-500" />
            )}
            <span aria-hidden="true" className="flex h-4 max-w-full items-center justify-center gap-1">
              <Icon
                name="more"
                className={`size-4 ${
                  moreOpen
                    ? "text-signal-600 dark:text-signal-400"
                    : moreAttention
                      ? "text-ink-700 dark:text-ink-200"
                      : "text-ink-400 dark:text-ink-500"
                }`}
              />
              {liveness !== "live" && (
                <span className={`size-1.5 shrink-0 rounded-full ${LIVENESS[liveness].dot}`} />
              )}
              {atWork.length > 0 && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] leading-4 text-ink-600 tabular-nums dark:text-ink-300">
                  <span className="size-1.5 animate-pulse rounded-full bg-signal-500" />
                  {atWork.length}
                </span>
              )}
              {liveness === "live" && atWork.length === 0 && undeployedSummary !== null && (
                <span className="size-1.5 shrink-0 rounded-full bg-sky-500" />
              )}
            </span>
            <span aria-hidden="true" className="max-w-full truncate text-[10px] leading-3">
              More
            </span>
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
                  notificationsEnabled={notificationsEnabled}
                  onWillOpenDialog={() => {
                    handingFocusToDialogRef.current = true;
                  }}
                  onOpenNotifications={onOpenNotifications}
                  onOpenReleaseFromMenu={onOpenReleaseFromMenu}
                  onOpenShortcuts={onOpenShortcuts}
                  onOpenAvatar={onOpenAvatar}
                />
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </nav>
  );
}
