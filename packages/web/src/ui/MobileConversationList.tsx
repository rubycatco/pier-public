import { useEffect, useMemo, useState, type ReactNode } from "react";

import type { ActorDto, ChannelsResponse, DocDto } from "@pier/shared/protocol";

import {
  buildMobileConversationListModel,
  type MobileActiveItem,
  type MobileDmRailItem,
  type MobileInboxLookupEntry,
  type MobilePreview,
} from "../mobileSidebar.ts";
import { hashForDoc, hashForSearch, hashForTarget, RUNS_HASH } from "../routes.ts";
import {
  channelBareName,
  summarizeCollapsedSection,
  type CollapsedSectionSummary,
  type PinnedSidebarEntry,
  type SidebarCollapsedState,
  type SidebarSectionId,
} from "../sidebar.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import {
  Avatar,
  ChannelIcon,
  type ChannelVisibilityKind,
  Icon,
  PierMark,
  type Unread,
  UnreadBadge,
  Working,
} from "./bits.tsx";
import { useDisplayTimeZone } from "./session.ts";
import { LIVENESS } from "./Sidebar.tsx";

type ListedChannel = ChannelsResponse["channels"][number];

const unreadOf = (entry: MobileInboxLookupEntry | undefined): Unread | undefined =>
  entry === undefined || entry.unread <= 0
    ? undefined
    : { count: entry.unread, capped: entry.unread_capped, mentioned: entry.mentioned };

function PreviewLine({
  preview,
  working,
}: {
  readonly preview?: MobilePreview | undefined;
  readonly working?: string | undefined;
}) {
  if (preview === undefined && working === undefined) return null;
  return (
    <p className="truncate text-[12px] leading-4 text-ink-500 dark:text-ink-400">
      {preview !== undefined ? (
        <>
          {preview.sender !== undefined && (
            <span className="font-medium text-ink-600 dark:text-ink-300">{preview.sender} </span>
          )}
          {preview.body}
        </>
      ) : (
        working
      )}
    </p>
  );
}

function MobileActiveRow({
  item,
}: {
  readonly item: MobileActiveItem<ListedChannel, DocDto, ActorDto>;
}) {
  const isMentioned = item.unread?.mentioned === true;
  return (
    <li>
      <a
        href={item.href}
        title={item.kind === "doc" ? `${item.doc.ref} · ${item.doc.title}` : undefined}
        data-mobile-active-item={item.key}
        className={`flex flex-col gap-0.5 px-2.5 py-1.5 transition-colors hover:bg-ink-100/70 active:bg-ink-200/60 focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset focus-visible:outline-none dark:hover:bg-ink-800/60 dark:active:bg-ink-800 ${
          isMentioned ? "bg-red-50/45 dark:bg-red-950/20" : ""
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {item.kind === "channel" ? (
            <ChannelIcon
              kind={item.isPrivate ? "private" : "channel"}
              className="size-3.5 shrink-0 text-ink-500 dark:text-ink-400"
            />
          ) : item.kind === "doc" ? (
            <>
              <Icon name="docs" className="size-3.5 shrink-0 text-ink-500 dark:text-ink-400" />
              <span className="sr-only">{item.doc.ref} </span>
            </>
          ) : (
            <Avatar
              handle={item.actor.handle}
              agent={item.actor.kind === "agent"}
              size="tiny"
              seed={item.actor.avatar_seed}
            />
          )}
          <span className="min-w-0 flex-1 truncate text-[13.5px] leading-4.5 font-semibold text-ink-900 dark:text-white">
            {item.kind === "doc" ? item.doc.title : item.label}
          </span>
          {item.kind !== "dm" && item.isPrivate && <span className="sr-only"> (private channel)</span>}
          {item.kind === "dm" && item.actor.kind === "agent" && <span className="sr-only"> (agent)</span>}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {item.timeLabel !== undefined && (
              <span className="font-mono text-[10.5px] leading-4 text-ink-400 tabular-nums dark:text-ink-500">
                {item.timeLabel}
              </span>
            )}
            {item.working !== undefined && <Working label={item.working} />}
            <UnreadBadge unread={item.unread} />
          </span>
        </span>
        <PreviewLine preview={item.preview} working={item.working} />
      </a>
    </li>
  );
}

function MobileDmRailTile({ item }: { readonly item: MobileDmRailItem<ActorDto> }) {
  const { actor, unread, working } = item;
  const isAgent = actor.kind === "agent";
  const hasUnread = (unread?.count ?? 0) > 0;
  const isWorking = working !== undefined;
  const ariaParts = [`@${actor.handle}`];
  if (isAgent) ariaParts.push("agent");
  if (isWorking) ariaParts.push("working");
  if (hasUnread && unread !== undefined) {
    ariaParts.push(
      `${unread.count}${unread.capped ? " or more" : ""} unread${unread.mentioned ? ", you are mentioned" : ""}`,
    );
  }

  return (
    <li className="shrink-0 snap-start">
      <a
        href={item.href}
        aria-label={ariaParts.join(", ")}
        data-mobile-dm-tile={actor.handle}
        className="flex w-13 flex-col items-center gap-1 rounded-lg px-1 py-1 text-center transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:outline-none dark:hover:bg-ink-800/70"
      >
        <span className="relative inline-flex">
          <Avatar handle={actor.handle} agent={isAgent} size="small" seed={actor.avatar_seed} />
          {isWorking && (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -bottom-0.5 size-2.5 animate-pulse rounded-full bg-signal-500 ring-2 ring-ink-100 dark:ring-ink-950"
            />
          )}
          {hasUnread && unread !== undefined && (
            <span
              aria-hidden="true"
              className={`absolute -top-1 -right-1.5 inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[9.5px] leading-3.5 font-semibold tabular-nums ring-2 ring-ink-100 dark:ring-ink-950 ${
                unread.mentioned
                  ? "bg-red-600 text-white"
                  : "bg-ink-800 text-white dark:bg-ink-200 dark:text-ink-900"
              }`}
            >
              {unread.mentioned ? "@" : ""}
              {unread.count}
              {unread.capped ? "+" : ""}
            </span>
          )}
        </span>
        <span
          aria-hidden="true"
          className={`max-w-full truncate text-[11px] leading-3.5 ${
            hasUnread || isWorking
              ? "font-semibold text-ink-900 dark:text-ink-100"
              : "text-ink-600 dark:text-ink-400"
          }`}
        >
          {actor.handle}
        </span>
      </a>
    </li>
  );
}

function MobileCompactSection({
  id,
  title,
  count,
  collapsed,
  summary,
  onToggle,
  children,
}: {
  readonly id: SidebarSectionId;
  readonly title: string;
  readonly count?: number | undefined;
  readonly collapsed: boolean;
  readonly summary: CollapsedSectionSummary;
  onToggle(section: SidebarSectionId): void;
  readonly children: ReactNode;
}) {
  const panelId = `sidebar-section-${id}`;
  return (
    <section>
      <h2>
        <button
          type="button"
          data-sidebar-section={id}
          aria-expanded={!collapsed}
          aria-controls={panelId}
          onClick={() => onToggle(id)}
          className="flex min-h-8 w-full items-center gap-1.5 rounded-md px-2 py-1 text-left transition-colors outline-none select-none hover:bg-ink-200/60 focus-visible:ring-2 focus-visible:ring-signal-500/50 dark:hover:bg-ink-800/60"
        >
          <Icon
            name="chevronDown"
            className={`size-3 text-ink-400 transition-transform duration-150 dark:text-ink-500 ${
              collapsed ? "-rotate-90" : ""
            }`}
          />
          <span className="min-w-0 truncate font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
            {title}
          </span>
          {count !== undefined && count > 0 && (
            <span className="font-mono text-[10px] text-ink-400/90 tabular-nums dark:text-ink-500">{count}</span>
          )}
          {collapsed && summary.working !== undefined && <Working label={summary.working} />}
          {collapsed && <UnreadBadge unread={summary.unread} className="ml-auto" />}
        </button>
      </h2>
      <div id={panelId} hidden={collapsed} className="mt-0.5">
        {!collapsed && children}
      </div>
    </section>
  );
}

function MobileChannelRow({
  channel,
  unread,
  working,
  preview,
  timeLabel,
}: {
  readonly channel: ListedChannel;
  readonly unread?: Unread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}) {
  const hasAttention = (unread?.count ?? 0) > 0;
  const kind: ChannelVisibilityKind = channel.kind === "private" ? "private" : "channel";
  const label = channelBareName(channel);
  const hasDetail = preview !== undefined || working !== undefined;
  return (
    <li>
      <a
        href={hashForTarget(channel.target)}
        data-mobile-row="channel"
        className={`flex min-h-[34px] min-w-0 flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-[13.5px] leading-4.5 transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 dark:hover:bg-ink-800/60 ${
          hasAttention
            ? "font-semibold text-ink-900 dark:text-white"
            : !channel.member
              ? "text-ink-400 dark:text-ink-500"
              : "text-ink-700 dark:text-ink-300"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <ChannelIcon kind={kind} className="size-3.5 shrink-0 text-ink-400 dark:text-ink-500" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {kind === "private" && <span className="sr-only"> (private channel)</span>}
          {timeLabel !== undefined && (
            <span className="shrink-0 font-mono text-[10.5px] text-ink-400 tabular-nums dark:text-ink-500">
              {timeLabel}
            </span>
          )}
          {working !== undefined && <Working label={working} />}
          <UnreadBadge unread={unread} />
        </span>
        {hasDetail && <PreviewLine preview={preview} working={working} />}
      </a>
    </li>
  );
}

function MobileDocRow({
  doc,
  unread,
  working,
  preview,
  timeLabel,
}: {
  readonly doc: DocDto;
  readonly unread?: Unread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}) {
  const hasAttention = (unread?.count ?? 0) > 0;
  const isPrivateHome = doc.home?.kind === "private";
  const hasDetail = preview !== undefined || working !== undefined;
  return (
    <li>
      <a
        href={hashForDoc(doc.ref)}
        title={`${doc.ref} · ${doc.title}`}
        data-mobile-row="doc"
        className={`flex min-h-[34px] min-w-0 flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-[13.5px] leading-4.5 transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 dark:hover:bg-ink-800/60 ${
          hasAttention ? "font-semibold text-ink-900 dark:text-white" : "text-ink-700 dark:text-ink-300"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Icon name="docs" className="size-3.5 shrink-0 text-ink-400 dark:text-ink-500" />
          <span className="sr-only">{doc.ref} </span>
          <span className="min-w-0 flex-1 truncate">{doc.title}</span>
          {isPrivateHome && <span className="sr-only"> (private channel)</span>}
          {timeLabel !== undefined && (
            <span className="shrink-0 font-mono text-[10.5px] text-ink-400 tabular-nums dark:text-ink-500">
              {timeLabel}
            </span>
          )}
          {working !== undefined && <Working label={working} />}
          <UnreadBadge unread={unread} />
        </span>
        {hasDetail && <PreviewLine preview={preview} working={working} />}
      </a>
    </li>
  );
}

function MobileDmRow({
  actor,
  pinned = false,
  unread,
  working,
  preview,
  timeLabel,
}: {
  readonly actor: ActorDto;
  readonly pinned?: boolean | undefined;
  readonly unread?: Unread | undefined;
  readonly working?: string | undefined;
  readonly preview?: MobilePreview | undefined;
  readonly timeLabel?: string | undefined;
}) {
  const hasAttention = (unread?.count ?? 0) > 0;
  const isAgent = actor.kind === "agent";
  const hasDetail = preview !== undefined || working !== undefined;
  return (
    <li>
      <a
        href={hashForTarget(`@${actor.handle}`)}
        data-mobile-row="dm"
        className={`flex min-h-[34px] min-w-0 flex-col justify-center gap-0.5 rounded-md px-2 py-1.5 text-[13.5px] leading-4.5 transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 dark:hover:bg-ink-800/60 ${
          hasAttention ? "font-semibold text-ink-900 dark:text-white" : "text-ink-700 dark:text-ink-300"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <Avatar handle={actor.handle} agent={isAgent} size={pinned ? "icon-sm" : "tiny"} seed={actor.avatar_seed} />
          <span className="min-w-0 flex-1 truncate">{actor.handle}</span>
          {isAgent && <span className="sr-only"> (agent)</span>}
          {timeLabel !== undefined && (
            <span className="shrink-0 font-mono text-[10.5px] text-ink-400 tabular-nums dark:text-ink-500">
              {timeLabel}
            </span>
          )}
          {working !== undefined && <Working label={working} />}
          <UnreadBadge unread={unread} />
        </span>
        {hasDetail && <PreviewLine preview={preview} working={working} />}
      </a>
    </li>
  );
}

export interface MobileConversationListProps {
  /** True when the list is currently hidden behind another screen (`place !== undefined`). */
  readonly hiddenBehindPlace: boolean;
  readonly liveness: Liveness;
  readonly atWorkCount: number;
  readonly collapsed: SidebarCollapsedState;
  readonly pinnedEntries: readonly PinnedSidebarEntry<ListedChannel, DocDto, ActorDto>[];
  readonly unpinnedChannels: readonly ListedChannel[];
  readonly totalChannelCount: number;
  readonly others: readonly ActorDto[];
  readonly inboxByTarget: ReadonlyMap<string, MobileInboxLookupEntry>;
  readonly channelWorking: ReadonlyMap<string, string>;
  readonly dmWorking: ReadonlyMap<string, string>;
  readonly workingHandles: ReadonlySet<string>;
  readonly dmsSummary: CollapsedSectionSummary;
  onToggleSection(section: SidebarSectionId): void;
}

/** The filter's words taken to the search page, for the messages and Docs that hold them: a phone's way to search. */
function SearchEverywhereLink({ query }: { readonly query: string }) {
  return (
    <a
      href={hashForSearch({ q: query })}
      data-mobile-search-link=""
      className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-600 underline decoration-signal-400 underline-offset-[3px] dark:text-ink-300 dark:decoration-signal-500"
    >
      <Icon name="search" className="size-3.5 text-ink-400 dark:text-ink-500" />
      Search messages and Docs for “{query.trim()}”
    </a>
  );
}

/**
 * High-density, focus-first conversation list for narrow screens (`< 768px`, T-150):
 * - Single-line compact top bar with liveness dot, quick filter (`>= 16px` font), and `N working` capsule.
 * - `Active` priority section hoisting unread, mentioned, or actively-worked channels, pinned Docs, and DMs
 *   with single-line message previews and compact timestamps.
 * - Horizontal `Direct messages` avatar status rail (`snap-x`) preventing idle agents from flooding the screen.
 * - Compact `32–34px` section headers and conversation rows for quiet `Pinned` and `Channels` lists.
 */
export function MobileConversationList({
  hiddenBehindPlace,
  liveness,
  atWorkCount,
  collapsed,
  pinnedEntries,
  unpinnedChannels,
  totalChannelCount,
  others,
  inboxByTarget,
  channelWorking,
  dmWorking,
  workingHandles,
  dmsSummary,
  onToggleSection,
}: MobileConversationListProps) {
  const [filterQuery, setFilterQuery] = useState("");

  useEffect(() => {
    if (hiddenBehindPlace && filterQuery !== "") {
      setFilterQuery("");
    }
  }, [hiddenBehindPlace, filterQuery]);

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const model = useMemo(
    () =>
      buildMobileConversationListModel({
        pinnedEntries,
        unpinnedChannels,
        others,
        inboxByTarget,
        channelWorking,
        dmWorking,
        workingHandles,
        query: filterQuery,
        timeZone: displayTimeZone,
      }),
    [
      pinnedEntries,
      unpinnedChannels,
      others,
      inboxByTarget,
      channelWorking,
      dmWorking,
      workingHandles,
      filterQuery,
      displayTimeZone,
    ],
  );

  const quietPinnedSummary = useMemo(
    () =>
      summarizeCollapsedSection(
        model.quietPinned.map((entry) =>
          entry.kind === "channel"
            ? {
                unread: unreadOf(inboxByTarget.get(entry.channel.target)),
                working: channelWorking.get(entry.channel.id),
              }
            : entry.kind === "doc"
              ? {
                  unread: unreadOf(inboxByTarget.get(entry.doc.ref)),
                  working: channelWorking.get(entry.doc.conversation_id),
                }
              : {
                  unread: unreadOf(inboxByTarget.get(`@${entry.actor.handle}`)),
                  working: workingHandles.has(entry.actor.handle) ? `@${entry.actor.handle} is working` : undefined,
                },
        ),
      ),
    [model.quietPinned, inboxByTarget, channelWorking, workingHandles],
  );

  const quietChannelsSummary = useMemo(
    () =>
      summarizeCollapsedSection(
        model.quietChannels.map((channel) => ({
          unread: unreadOf(inboxByTarget.get(channel.target)),
          working: channelWorking.get(channel.id),
        })),
      ),
    [model.quietChannels, inboxByTarget, channelWorking],
  );

  const filteredTotal =
    model.filteredChannels.length + model.filteredDocs.length + model.filteredDms.length;

  return (
    <>
      <div
        data-mobile-conversations-header=""
        className="flex h-10 shrink-0 items-center gap-2 border-b border-ink-200/80 px-2.5 dark:border-ink-800/80"
      >
        <span
          title={`Pier — ${LIVENESS[liveness].label}`}
          className="inline-flex shrink-0 items-center gap-1.5"
        >
          <PierMark className="size-4.5 text-ink-900 dark:text-ink-100" />
          <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${LIVENESS[liveness].dot}`} />
          <span
            className={
              liveness === "live"
                ? "sr-only"
                : `text-[11px] font-medium ${
                    liveness === "offline"
                      ? "text-red-700 dark:text-red-400"
                      : "text-amber-700 dark:text-amber-300"
                  }`
            }
          >
            {liveness === "offline" ? "Offline" : LIVENESS[liveness].label}
          </span>
        </span>
        <div className="relative flex min-w-0 flex-1 items-center">
          <Icon
            name="search"
            className="pointer-events-none absolute left-2 size-3.5 text-ink-400 dark:text-ink-500"
          />
          <input
            type="search"
            aria-label="Filter conversations"
            placeholder="Filter…"
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filterQuery !== "") {
                event.preventDefault();
                setFilterQuery("");
              }
            }}
            className="h-7.5 w-full min-w-0 rounded-md border border-ink-200/90 bg-white/90 py-0.5 pr-6 pl-7 text-base leading-5 text-ink-900 shadow-xs outline-none placeholder:text-ink-400 focus:border-ink-400 focus:ring-2 focus:ring-signal-500/20 dark:border-ink-700/80 dark:bg-ink-900/80 dark:text-ink-100 dark:placeholder:text-ink-500 [&::-webkit-search-cancel-button]:hidden"
          />
          {filterQuery !== "" && (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => setFilterQuery("")}
              className="absolute right-1 inline-flex size-5 items-center justify-center rounded text-ink-400 hover:bg-ink-100 hover:text-ink-700 dark:text-ink-500 dark:hover:bg-ink-800 dark:hover:text-ink-200"
            >
              <Icon name="close" className="size-3" />
            </button>
          )}
        </div>
        {atWorkCount > 0 && (
          <a
            href={RUNS_HASH}
            data-mobile-working-pill=""
            aria-label={`${atWorkCount} ${atWorkCount === 1 ? "agent" : "agents"} working`}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-ink-200/75 px-2 font-mono text-[11px] font-medium text-ink-700 tabular-nums transition-colors hover:bg-ink-200 dark:bg-ink-800 dark:text-ink-200 dark:hover:bg-ink-700"
          >
            <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-signal-500" />
            <span>{atWorkCount} working</span>
          </a>
        )}
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto px-2 py-2">
        {model.filtering ? (
          filteredTotal === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <p className="text-sm text-ink-500 dark:text-ink-400">
                No conversations matching “{filterQuery.trim()}”.
              </p>
              <SearchEverywhereLink query={filterQuery} />
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                className="rounded-md px-2.5 py-1 text-xs font-medium text-ink-700 ring-1 ring-ink-300 hover:bg-ink-200/60 dark:text-ink-200 dark:ring-ink-700 dark:hover:bg-ink-800"
              >
                Clear filter
              </button>
            </div>
          ) : (
            <div data-mobile-filter-results="" className="space-y-2.5">
              {(model.filteredChannels.length > 0 || model.filteredDocs.length > 0) && (
                <section>
                  <h2 className="flex h-7 items-center gap-1.5 px-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
                    Channels
                  </h2>
                  <ul className="space-y-0.5">
                    {model.filteredChannels.map((entry) => (
                      <MobileChannelRow
                        key={entry.channel.id}
                        channel={entry.channel}
                        unread={entry.unread}
                        working={entry.working}
                        preview={entry.preview}
                        timeLabel={entry.timeLabel}
                      />
                    ))}
                    {model.filteredDocs.map((entry) => (
                      <MobileDocRow
                        key={entry.doc.conversation_id}
                        doc={entry.doc}
                        unread={entry.unread}
                        working={entry.working}
                        preview={entry.preview}
                        timeLabel={entry.timeLabel}
                      />
                    ))}
                  </ul>
                </section>
              )}
              {model.filteredDms.length > 0 && (
                <section>
                  <h2 className="flex h-7 items-center gap-1.5 px-2 font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-400 uppercase dark:text-ink-500">
                    Direct messages
                  </h2>
                  <ul className="space-y-0.5">
                    {model.filteredDms.map((entry) => (
                      <MobileDmRow
                        key={entry.actor.id}
                        actor={entry.actor}
                        unread={entry.unread}
                        working={entry.working}
                        preview={entry.preview}
                        timeLabel={entry.timeLabel}
                      />
                    ))}
                  </ul>
                </section>
              )}
              <p className="px-2">
                <SearchEverywhereLink query={filterQuery} />
              </p>
            </div>
          )
        ) : (
          <>
            {model.active.length > 0 && (
              <section data-mobile-active-section="">
                <h2 className="flex h-7 items-center gap-1.5 px-2">
                  <span className="font-mono text-[10.5px] font-medium tracking-[0.08em] text-ink-500 uppercase dark:text-ink-400">
                    Active
                  </span>
                  <span className="font-mono text-[10px] text-ink-400 tabular-nums dark:text-ink-500">
                    {model.active.length}
                  </span>
                </h2>
                <ul className="divide-y divide-ink-200/60 overflow-hidden rounded-lg bg-white/85 ring-1 ring-ink-200/85 dark:divide-ink-800/80 dark:bg-ink-900/75 dark:ring-ink-800">
                  {model.active.map((item) => (
                    <MobileActiveRow key={item.key} item={item} />
                  ))}
                </ul>
              </section>
            )}

            {model.dmRail.length > 0 && (
              <MobileCompactSection
                id="dms"
                title="Direct messages"
                count={model.dmRail.length}
                collapsed={collapsed.dms}
                summary={dmsSummary}
                onToggle={onToggleSection}
              >
                <ul
                  data-mobile-dm-rail=""
                  className="flex snap-x snap-proximity gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {model.dmRail.map((item) => (
                    <MobileDmRailTile key={item.actor.id} item={item} />
                  ))}
                </ul>
              </MobileCompactSection>
            )}

            {model.quietPinned.length > 0 && (
              <MobileCompactSection
                id="pinned"
                title="Pinned"
                collapsed={collapsed.pinned}
                summary={quietPinnedSummary}
                onToggle={onToggleSection}
              >
                <ul className="space-y-0.5">
                  {model.quietPinned.map((entry) =>
                    entry.kind === "channel" ? (
                      <MobileChannelRow key={entry.key} channel={entry.channel} />
                    ) : entry.kind === "doc" ? (
                      <MobileDocRow key={entry.key} doc={entry.doc} />
                    ) : (
                      <MobileDmRow
                        key={entry.key}
                        actor={entry.actor}
                        pinned
                        working={workingHandles.has(entry.actor.handle) ? `@${entry.actor.handle} is working` : undefined}
                      />
                    ),
                  )}
                </ul>
              </MobileCompactSection>
            )}

            {(model.quietChannels.length > 0 || totalChannelCount === 0) && (
              <MobileCompactSection
                id="channels"
                title="Channels"
                collapsed={collapsed.channels}
                summary={quietChannelsSummary}
                onToggle={onToggleSection}
              >
                <ul className="space-y-0.5">
                  {model.quietChannels.map((channel) => (
                    <MobileChannelRow key={channel.id} channel={channel} />
                  ))}
                </ul>
              </MobileCompactSection>
            )}
          </>
        )}
      </div>
    </>
  );
}
