import { useQueries } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type MouseEvent } from "react";

import type { ActorDto, ChannelsResponse, DocDto } from "@pier/shared/protocol";
import {
  ALERT_TEXT,
  ChannelIcon,
  Icon,
  ICON_BUTTON,
  ICON_LABEL_BUTTON,
  LINK,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  SEARCH_FIELD,
} from "@pier/design/bits";
import { PierMark } from "@pier/design/brand";

import {
  buildMobileConversationListModel,
  formatCompactSidebarTime,
  mobilePreviewOf,
  mobilePreviewTargets,
  pinnedPreviewTarget,
  type MobileDmItem,
  type MobileInboxLookupEntry,
  describeMobileUnread,
  type MobileRowDetails,
} from "../mobileSidebar.ts";
import { openFrom } from "../backTo.ts";
import { describeThreadUnreadMark, type ThreadUnreadMark } from "../messages/threadInbox.ts";
import { CHANNELS_HASH, hashForDoc, hashForSearch, hashForTarget, isPlainLeftClick, RUNS_HASH } from "../routes.ts";
import {
  channelBareName,
  type PinnedSidebarEntry,
  type SidebarCollapsedState,
  type SidebarSectionId,
} from "../sidebar.ts";
import { topBar } from "../topBar.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import { Avatar } from "./Avatar.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { MobileUnreadBadge } from "./MobileCount.tsx";
import { SECTION_HEADING, SidebarSection } from "./SidebarSection.tsx";
import { useDisplayTimeZone, usePageVisible, useSession } from "./session.ts";
import type { SidebarSections } from "./SidebarOrder.tsx";
import { LIVENESS } from "./Sidebar.tsx";
import { ThreadMark } from "./ThreadMark.tsx";

type ListedChannel = ChannelsResponse["channels"][number];

type RowItem = MobileRowDetails & (
  | { readonly kind: "channel"; readonly channel: ListedChannel }
  | { readonly kind: "doc"; readonly doc: DocDto }
  | { readonly kind: "dm"; readonly actor: ActorDto }
);

const MobileSidebarReorder = createLazyComponent(async () => (await import("./MobileSidebarReorder.tsx")).MobileSidebarReorder);
const ROW_ICON = "size-5";
/** Unread threads by the channel or direct conversation they are under (`threadUnreadByParent`). */
const ThreadMarks = createContext<ReadonlyMap<string, ThreadUnreadMark>>(new Map());
const ROW_LINK =
  "rounded-lg transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset focus-visible:outline-none dark:hover:bg-ink-200/10 dark:active:bg-ink-200/15";

function RowIcon({ item, active }: { readonly item: RowItem; readonly active: boolean }) {
  if (item.kind === "dm") {
    return <Avatar handle={item.actor.handle} agent={item.actor.kind === "agent"} size="normal" seed={item.actor.avatar_seed} runtime={item.actor.runtime} />;
  }
  const tone = active
    ? "text-signal-700 dark:text-signal-300"
    : "bg-ink-700/10 text-ink-700 dark:bg-ink-200/10 dark:text-ink-200";
  return (
    <span className={`mobile-sigil relative grid size-9 shrink-0 place-items-center ${tone}`}>
      {item.kind === "doc"
        ? <Icon name="docs" className={ROW_ICON} />
        : <ChannelIcon kind={item.channel.kind === "private" ? "private" : "channel"} className={ROW_ICON} />}
    </span>
  );
}

/** Active, filtered and quiet rows share the same icon column and text inset. */
function MobileRow({ item, activeKey, pinned }: {
  readonly item: RowItem;
  readonly activeKey?: string;
  readonly pinned?: boolean;
}) {
  const { preview, timeLabel, unread, working } = item;
  const href = item.kind === "channel"
    ? hashForTarget(item.channel.target)
    : item.kind === "doc"
      ? hashForDoc(item.doc.ref)
      : hashForTarget(`@${item.actor.handle}`);
  const label = item.kind === "channel" ? channelBareName(item.channel) : item.kind === "doc" ? item.doc.title : item.actor.handle;
  const threads = useContext(ThreadMarks).get(item.kind === "channel" ? item.channel.target : item.kind === "dm" ? `@${item.actor.handle}` : "");
  const isPrivate = item.kind === "channel" ? item.channel.kind === "private" : item.kind === "doc" && item.doc.home?.kind === "private";
  const tone = unread !== undefined
    ? "font-bold text-ink-900 dark:text-white"
    : item.kind === "channel" && !item.channel.member
      ? "text-ink-500 dark:text-ink-400"
      : "font-semibold text-ink-900 dark:text-ink-50";

  return (
    <li data-working-channel={item.kind === "channel" && item.channel.kind === "channel" && working !== undefined ? "" : undefined}>
      <a
        href={href}
        title={item.kind === "doc" ? `${item.doc.ref} · ${item.doc.title}` : undefined}
        data-mobile-active-item={activeKey}
        data-mobile-row={item.kind}
        className={`${ROW_LINK} flex items-center ${activeKey === undefined
          ? "min-h-13 py-1 min-[368px]:min-h-14"
          : "min-h-15 py-1.5 pr-1"
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <RowIcon item={item} active={activeKey !== undefined} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className={`min-w-0 truncate text-base leading-5 tracking-tight ${tone}`}>
                {item.kind === "doc" && <span className="sr-only">{item.doc.ref} </span>}
                {label}
                {isPrivate && <span className="sr-only"> (private channel)</span>}
                {item.kind === "dm" && item.actor.kind === "agent" && <span className="sr-only"> (agent)</span>}
              </span>
              {pinned && (
                <span role="img" aria-label="Pinned" className="shrink-0 text-ink-500">
                  <Icon name="pinned" monochrome className="size-3" />
                </span>
              )}
              <ThreadMark mark={threads} open={false} />
              <span className="ml-auto" />
              {timeLabel !== undefined && (
                <span className="shrink-0 font-mono text-xs text-ink-500 tabular-nums dark:text-ink-400">{timeLabel}</span>
              )}
              <MobileUnreadBadge unread={unread} />
            </span>
            {preview !== undefined && (
              <span className={`mt-0.5 text-sm leading-5 ${
                unread ? "text-ink-700 dark:text-ink-200" : "text-ink-500 dark:text-ink-400"
              } ${
                activeKey === undefined ? "block truncate" : "line-clamp-2 wrap-anywhere"
              }`}>
                {preview.sender !== undefined && (
                  <span className="font-medium text-ink-600 dark:text-ink-300">{preview.sender} </span>
                )}
                {preview.body}
              </span>
            )}
            {working !== undefined && (
              <span role="status" className="mt-0.5 block truncate text-sm leading-5 font-medium text-working">
                {working}
              </span>
            )}
          </span>
        </span>
      </a>
    </li>
  );
}

function MobileDmTile({ item }: { readonly item: MobileDmItem<ActorDto> }) {
  const { actor, unread, working } = item;
  const threads = useContext(ThreadMarks).get(item.target);
  const isAgent = actor.kind === "agent";
  const ariaParts = [`@${actor.handle}`];
  if (isAgent) ariaParts.push("agent");
  if (working !== undefined) ariaParts.push("working");
  if (unread !== undefined) ariaParts.push(describeMobileUnread(unread));
  if (threads !== undefined) ariaParts.push(describeThreadUnreadMark(threads));

  return (
    <li className="min-w-0">
      <a
        href={hashForTarget(item.target)}
        aria-label={ariaParts.join(", ")}
        title={item.target}
        data-mobile-dm-tile={actor.handle}
        className={`${ROW_LINK} flex min-h-11 items-center gap-2 px-1 py-1 text-sm ${unread === undefined
          ? "font-medium text-ink-800 dark:text-ink-100"
          : "font-semibold text-ink-900 dark:text-white"
        }`}
      >
        <span className="relative inline-flex shrink-0">
          <Avatar handle={actor.handle} agent={isAgent} size="tiny" seed={actor.avatar_seed} runtime={actor.runtime} />
          {working !== undefined && (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-working ring-2 ring-sidebar"
            />
          )}
        </span>
        <span className="truncate">{actor.handle}</span>
        <ThreadMark mark={threads} open={false} />
        <MobileUnreadBadge unread={unread} compact />
      </a>
    </li>
  );
}

export interface MobileConversationListProps {
  /** True when the list is currently hidden behind another screen (`place !== undefined`). */
  readonly hiddenBehindPlace: boolean;
  readonly inboxReady: boolean;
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
  /** Unread threads by the channel or direct conversation they are under. */
  readonly threadMarks: ReadonlyMap<string, ThreadUnreadMark>;
  /** The three sections in the owner's order, and how to change it (Reorder). */
  readonly sections: SidebarSections;
  onToggleSection(section: SidebarSectionId): void;
}

/** The filter's words taken to the search page, for the messages and Docs that hold them: a phone's way to search. */
function SearchEverywhereLink({ query }: { readonly query: string }) {
  return (
    <a
      href={hashForSearch({ q: query })}
      data-mobile-search-link=""
      className={`${LINK} inline-flex min-h-11 max-w-full items-center gap-1.5 text-sm`}
    >
      <Icon name="search" className="size-3.5 text-ink-400 dark:text-ink-500" />
      <span className="truncate">Search messages and Docs for “{query.trim()}”</span>
    </a>
  );
}

// Rows open their page so that its back control returns to this list with `history.back()` (`backTo.ts`).
function openRow(event: MouseEvent<HTMLDivElement>): void {
  if (!isPlainLeftClick(event) || location.hash !== CHANNELS_HASH) return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-mobile-row], a[data-mobile-dm-tile], a[data-mobile-working-pill]") : null;
  const href = link?.getAttribute("href");
  if (!href?.startsWith("#/")) return;
  event.preventDefault();
  openFrom(href, CHANNELS_HASH);
}

/** On phones, active conversations come first, followed by pins, channels and direct messages. */
export function MobileConversationList({
  hiddenBehindPlace,
  inboxReady,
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
  threadMarks,
  sections,
  onToggleSection,
}: MobileConversationListProps) {
  const [filterQuery, setFilterQuery] = useState("");
  const composition = useCompositionTracker();
  const [reordering, setReordering] = useState(false);
  const [dmsUnfolded, setDmsUnfolded] = useState(false);

  useEffect(() => {
    if (hiddenBehindPlace && filterQuery !== "") {
      setFilterQuery("");
    }
    if (hiddenBehindPlace) setReordering(false);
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

  const { api, canSend } = useSession();
  const visible = usePageVisible();
  const ready = inboxReady && sections.ready.pinned;
  const targets = ready && !hiddenBehindPlace && !reordering ? mobilePreviewTargets(model, collapsed) : [];
  const results = useQueries({
    queries: targets.map((target) => ({
      queryKey: ["mobile-preview", target],
      enabled: visible && canSend && liveness === "live",
      staleTime: 60_000,
      retry: false,
      queryFn: async () => mobilePreviewOf(await api.messages(target, { limit: 1 })),
    })),
  });
  const previewFor = (target: string): MobileRowDetails | undefined => {
    const result = results[targets.indexOf(target)];
    if (!result?.isSuccess) return undefined;
    return {
      preview: result.data.preview,
      timeLabel: formatCompactSidebarTime(result.data.at, undefined, displayTimeZone),
    };
  };

  const filteredTotal =
    model.filteredChannels.length + model.filteredDocs.length + model.filteredDms.length;

  return (
    <ThreadMarks value={threadMarks}>
      <div
        ref={topBar}
        data-mobile-conversations-header=""
        className="flex h-14 shrink-0 items-center gap-2.5 pr-2 pl-4 max-[368px]:gap-1.5 max-[368px]:pl-3"
      >
        <span
          title={`Pier — ${LIVENESS[liveness].label}`}
          className="relative inline-flex shrink-0 items-center gap-1.5"
        >
          <PierMark className="size-6.75 text-brand" />
          <span aria-hidden="true" className={`absolute bottom-0 left-5.25 size-2 rounded-full ring-2 ring-white dark:ring-ink-900 ${LIVENESS[liveness].dot}`} />
          <span
            className={
              liveness === "live"
                ? "sr-only"
                : `text-[11px] font-medium ${
                    liveness === "offline"
                      ? ALERT_TEXT
                      : "text-amber-700 dark:text-amber-300"
                  }`
            }
          >
            {liveness === "offline" ? "Offline" : LIVENESS[liveness].label}
          </span>
        </span>
        {reordering ? (
          <p className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900 dark:text-ink-100">Reorder</p>
        ) : (
          <div className="relative flex min-w-0 flex-1 items-center">
            <Icon
              name="search"
              className="pointer-events-none absolute left-2.5 size-4 text-ink-400 dark:text-ink-500"
            />
            <input
              type="search"
              aria-label="Filter conversations"
              placeholder={liveness === "live" ? "Filter conversations" : "Filter"}
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              onCompositionStart={composition.onCompositionStart}
              onCompositionEnd={composition.onCompositionEnd}
              onKeyUp={composition.onKeyUp}
              onBlur={composition.onBlur}
              onKeyDown={(event) => {
                if (event.key === "Escape" && filterQuery !== "" && !composition.isComposingKey(event.nativeEvent)) {
                  event.preventDefault();
                  setFilterQuery("");
                }
              }}
              className={`${SEARCH_FIELD} w-full`}
            />
            {filterQuery !== "" && (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setFilterQuery("")}
                className={`${ICON_BUTTON} absolute right-1`}
              >
                <Icon name="close" className="size-4" />
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          data-mobile-reorder-toggle=""
          aria-label={reordering ? undefined : "Reorder sidebar"}
          title={reordering ? undefined : "Reorder sidebar"}
          aria-pressed={reordering}
          onClick={() => {
            setFilterQuery("");
            setReordering((on) => !on);
          }}
          className={reordering ? PRIMARY_BUTTON : ICON_LABEL_BUTTON}
        >
          {reordering ? "Done" : (
            <span className="flex">
              <Icon name="toc" className="size-4.5" />
              <Icon name="updown" className="-ml-1 size-4.5" />
            </span>
          )}
        </button>
      </div>

      <div
        key={reordering ? "reorder" : model.filtering ? "filter" : "browse"}
        onClickCapture={openRow}
        className={`flex-1 overflow-y-auto ${
          reordering || model.filtering ? "px-3 pt-2 pb-3" : "flex flex-col px-4 [&>section]:shrink-0"
        }`}
      >
        {reordering ? (
          <LazySlot resetKey="reorder" label="the sidebar order" compact>
            <MobileSidebarReorder sections={sections} />
          </LazySlot>
        ) : model.filtering ? (
          filteredTotal === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <span className="mobile-fishing" aria-hidden="true" />
              <p className="max-w-full truncate text-sm font-semibold text-ink-700 dark:text-ink-200">
                No conversations matching “{filterQuery.trim()}”.
              </p>
              <SearchEverywhereLink query={filterQuery} />
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                className={QUIET_BUTTON}
              >
                Clear filter
              </button>
            </div>
          ) : (
            <div data-mobile-filter-results="" className="space-y-2">
              {model.filteredChannels.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Channels</h2>
                  <ul>
                    {model.filteredChannels.map((entry) => (
                      <MobileRow key={entry.channel.id} pinned={entry.pinned} item={{ kind: "channel", ...entry }} />
                    ))}
                  </ul>
                </section>
              )}
              {model.filteredDocs.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Docs</h2>
                  <ul>
                    {model.filteredDocs.map((entry) => (
                      <MobileRow key={entry.doc.conversation_id} pinned item={{ kind: "doc", ...entry }} />
                    ))}
                  </ul>
                </section>
              )}
              {model.filteredDms.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Direct messages</h2>
                  <ul>
                    {model.filteredDms.map((entry) => (
                      <MobileRow key={entry.actor.id} pinned={entry.actor.pinned_at != null} item={{ kind: "dm", ...entry }} />
                    ))}
                  </ul>
                </section>
              )}
              <p className="px-1">
                <SearchEverywhereLink query={filterQuery} />
              </p>
            </div>
          )
        ) : (
          <>
            {(model.active.length > 0 || atWorkCount > 0) && (
              <section data-mobile-active-section="">
                <div className="flex min-h-11 items-center justify-between gap-2">
                  <h2 className="title-type text-sm text-ink-700 max-[368px]:text-[13px] dark:text-ink-200">
                    {model.active.length > 0 ? "Active conversations" : "Workspace"}
                  </h2>
                  {atWorkCount > 0 && <RunsLink count={atWorkCount} />}
                </div>
                {model.active.length > 0 && (
                  <ul className="-mx-2 mb-2 border-2 border-ink-950 bg-paper px-1.5 shadow-sheet-sm dark:border-sidebar-line">
                    {model.active.map((item) => (
                      <MobileRow key={item.key} activeKey={item.key} item={item} pinned={item.kind === "doc" || item.pinned} />
                    ))}
                  </ul>
                )}
              </section>
            )}

            {model.quietPinned.length > 0 && (
              <SidebarSection
                id="pinned"
                count={model.quietPinned.length}
                collapsed={collapsed.pinned}
                onToggle={onToggleSection}
              >
                <ul>
                  {model.quietPinned.map((entry) => (
                    <MobileRow key={entry.key} item={{ ...entry, ...previewFor(pinnedPreviewTarget(entry)) }} />
                  ))}
                </ul>
              </SidebarSection>
            )}

            {(model.quietChannels.length > 0 || totalChannelCount === 0) && (
              <SidebarSection
                id="channels"
                count={model.quietChannels.length}
                collapsed={collapsed.channels}
                onToggle={onToggleSection}
              >
                <ul>
                  {model.quietChannels.map((channel) => (
                    <MobileRow key={channel.id} item={{ kind: "channel", channel, ...previewFor(channel.id) }} />
                  ))}
                </ul>
              </SidebarSection>
            )}

            {model.directMessages.length > 0 && (
              // Folded until opened (T-693): the ones with something new are in Active above.
              <SidebarSection
                id="dms"
                count={model.directMessages.length}
                collapsed={!dmsUnfolded}
                onToggle={() => setDmsUnfolded((on) => !on)}
              >
                <ul data-mobile-dm-grid="" className="grid grid-cols-2 min-[360px]:grid-cols-3">
                  {model.directMessages.map((item) => (
                    <MobileDmTile key={item.actor.id} item={item} />
                  ))}
                </ul>
              </SidebarSection>
            )}
            {ready && results.every((result) => !result.isPending) && (
              <div aria-hidden="true" className="mobile-harbor hidden" />
            )}
          </>
        )}
      </div>
    </ThreadMarks>
  );
}

/** Runs can belong to Tasks and other places outside this list. */
function RunsLink({ count }: { readonly count: number }) {
  const unit = count === 1 ? "run" : "runs";
  return (
    <a
      href={RUNS_HASH}
      data-mobile-working-pill=""
      aria-label={`View Runs, ${count} active ${unit} in this workspace`}
      title="Active runs in this workspace"
      className={`${ROW_LINK} inline-flex min-h-11 shrink-0 items-center gap-1.5 text-[13px] font-semibold text-working tabular-nums`}
    >
      <Icon name="runs" />
      {count} {unit}
      <Icon name="next" className="size-3" />
    </a>
  );
}
