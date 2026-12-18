import { useQueries } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type MouseEvent } from "react";

import type { ActorDto, ChannelsResponse, DocDto } from "@pier/shared/protocol";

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
import { CHANNELS_HASH, hashForDoc, hashForSearch, hashForTarget, isPlainLeftClick, RUNS_HASH, THREADS_HASH } from "../routes.ts";
import {
  channelBareName,
  type PinnedSidebarEntry,
  type SidebarCollapsedState,
  type SidebarSectionId,
} from "../sidebar.ts";
import type { Liveness } from "../sync/eventSocket.ts";
import { Avatar, ChannelIcon, Icon, PierMark } from "./bits.tsx";
import { useCompositionTracker } from "./KeyboardShortcuts.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { MobileUnreadBadge } from "./MobileCount.tsx";
import { SECTION_HEADING, SectionCount, SidebarSection } from "./SidebarSection.tsx";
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
  "rounded-lg transition-colors hover:bg-ink-200/60 active:bg-ink-200/80 focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset focus-visible:outline-none dark:hover:bg-ink-800/70 dark:active:bg-ink-800";

function RowIcon({ item, active }: { readonly item: RowItem; readonly active: boolean }) {
  if (item.kind === "dm") {
    return <Avatar handle={item.actor.handle} agent={item.actor.kind === "agent"} size="normal" seed={item.actor.avatar_seed} />;
  }
  const tone = active
    ? "bg-signal-50 text-signal-700 dark:bg-ink-800 dark:text-signal-300"
    : "bg-ink-50 text-ink-500 dark:bg-ink-800 dark:text-ink-400";
  return (
    <span className={`grid size-9 shrink-0 place-items-center rounded-[11px] ${tone}`}>
      {item.kind === "doc"
        ? <Icon name="docs" className={ROW_ICON} />
        : <ChannelIcon kind={item.channel.kind === "private" ? "private" : "channel"} className={ROW_ICON} />}
    </span>
  );
}

/** Active, filtered and quiet rows share the same icon column and text inset. */
function MobileRow({ item, activeKey }: { readonly item: RowItem; readonly activeKey?: string }) {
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
    ? "font-semibold text-ink-900 dark:text-white"
    : item.kind === "channel" && !item.channel.member
      ? "text-ink-500 dark:text-ink-400"
      : "font-medium text-ink-800 dark:text-ink-100";

  return (
    <li>
      <a
        href={href}
        title={item.kind === "doc" ? `${item.doc.ref} · ${item.doc.title}` : undefined}
        data-mobile-active-item={activeKey}
        data-mobile-row={item.kind}
        className={`${ROW_LINK} flex min-h-15 items-center py-1.5`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <RowIcon item={item} active={activeKey !== undefined} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className={`min-w-0 flex-1 truncate text-base leading-5 ${tone}`}>
                {item.kind === "doc" && <span className="sr-only">{item.doc.ref} </span>}
                {label}
                {isPrivate && <span className="sr-only"> (private channel)</span>}
                {item.kind === "dm" && item.actor.kind === "agent" && <span className="sr-only"> (agent)</span>}
              </span>
              <ThreadMark mark={threads} open={false} />
              {timeLabel !== undefined && (
                <span className="shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">{timeLabel}</span>
              )}
              <MobileUnreadBadge unread={unread} />
            </span>
            {preview !== undefined && (
              <span className={`mt-0.75 text-sm leading-4.75 text-ink-500 dark:text-ink-400 ${
                activeKey === undefined ? "block truncate" : "line-clamp-2 wrap-anywhere"
              }`}>
                {preview.sender !== undefined && (
                  <span className="font-medium text-ink-600 dark:text-ink-300">{preview.sender} </span>
                )}
                {preview.body}
              </span>
            )}
            {working !== undefined && (
              <span role="status" className="mt-0.75 block truncate text-sm leading-4.75 font-medium text-working">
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
          <Avatar handle={actor.handle} agent={isAgent} size="tiny" seed={actor.avatar_seed} />
          {working !== undefined && (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-working ring-2 ring-ink-50 dark:ring-ink-950"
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
  /** Unread threads by the channel or direct conversation they are under, and all of them for the Threads row. */
  readonly threadMarks: ReadonlyMap<string, ThreadUnreadMark>;
  readonly threadsMark: ThreadUnreadMark | undefined;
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
      className="inline-flex max-w-full items-center gap-1.5 text-xs font-medium text-ink-600 underline decoration-signal-400 underline-offset-[3px] dark:text-ink-300 dark:decoration-signal-500"
    >
      <Icon name="search" className="size-3.5 text-ink-400 dark:text-ink-500" />
      <span className="truncate">Search messages and Docs for “{query.trim()}”</span>
    </a>
  );
}

// Rows open their page so that its back control returns to this list with `history.back()` (`backTo.ts`).
function openRow(event: MouseEvent<HTMLDivElement>): void {
  if (!isPlainLeftClick(event) || location.hash !== CHANNELS_HASH) return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-mobile-row], a[data-mobile-dm-tile]") : null;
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
  threadsMark,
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
    <>
      <div
        data-mobile-conversations-header=""
        className="flex h-14 shrink-0 items-center gap-3 bg-ink-50 px-3.5 dark:bg-ink-950"
      >
        <span
          title={`Pier — ${LIVENESS[liveness].label}`}
          className="relative inline-flex shrink-0 items-center gap-1.5"
        >
          <PierMark className="size-6.75 text-brand" />
          <span aria-hidden="true" className={`absolute bottom-0 left-5.25 size-2 rounded-full ring-2 ring-ink-50 dark:ring-ink-950 ${LIVENESS[liveness].dot}`} />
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
              placeholder="Filter conversations"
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
              className={`${filterQuery === "" ? "pr-1" : "pr-8"} h-9 w-full min-w-0 rounded-[10px] border border-ink-200/90 bg-white py-0.5 pl-8.5 text-base leading-5 text-ink-900 outline-none placeholder:text-ink-400 focus:border-ink-400 focus:ring-2 focus:ring-signal-500/20 dark:border-ink-700/80 dark:bg-ink-900 dark:text-ink-100 dark:placeholder:text-ink-500 [&::-webkit-search-cancel-button]:hidden`}
            />
            {filterQuery !== "" && (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setFilterQuery("")}
                className="absolute right-0 inline-flex size-8 items-center justify-center rounded text-ink-400 hover:bg-ink-100 hover:text-ink-700 dark:text-ink-500 dark:hover:bg-ink-800 dark:hover:text-ink-200"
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
          className={
            reordering
              ? "inline-flex h-7 shrink-0 items-center rounded-md bg-ink-900 px-2.5 text-xs font-medium text-white dark:bg-ink-100 dark:text-ink-900"
              : "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-ink-700 transition-colors hover:bg-ink-200/70 hover:text-ink-900 dark:text-ink-200 dark:hover:bg-ink-800 dark:hover:text-ink-100"
          }
        >
          {reordering ? "Done" : (
            <>
              <Icon name="toc" className="size-4.5" />
              <Icon name="updown" className="-ml-1 size-4.5" />
            </>
          )}
        </button>
      </div>

      <div
        key={reordering ? "reorder" : model.filtering ? "filter" : "browse"}
        onClickCapture={openRow}
        className={`flex-1 overflow-y-auto bg-white dark:bg-ink-950 ${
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
              <p className="max-w-full truncate text-sm text-ink-500 dark:text-ink-400">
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
            <div data-mobile-filter-results="" className="space-y-2">
              {model.filteredChannels.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Channels</h2>
                  <ul>
                    {model.filteredChannels.map((entry) => (
                      <MobileRow key={entry.channel.id} item={{ kind: "channel", ...entry }} />
                    ))}
                  </ul>
                </section>
              )}
              {model.filteredDocs.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Docs</h2>
                  <ul>
                    {model.filteredDocs.map((entry) => (
                      <MobileRow key={entry.doc.conversation_id} item={{ kind: "doc", ...entry }} />
                    ))}
                  </ul>
                </section>
              )}
              {model.filteredDms.length > 0 && (
                <section>
                  <h2 className={SECTION_HEADING}>Direct messages</h2>
                  <ul>
                    {model.filteredDms.map((entry) => (
                      <MobileRow key={entry.actor.id} item={{ kind: "dm", ...entry }} />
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
          <ThreadMarks value={threadMarks}>
            <ThreadsRow mark={threadsMark} atWorkCount={atWorkCount} />
            {model.active.length > 0 && (
              <section data-mobile-active-section="" className="border-t border-ink-200/70 pb-1.5 dark:border-ink-800">
                <h2 className="flex min-h-10 items-center gap-1.75 text-sm font-semibold text-signal-700 dark:text-signal-300">
                  Active <SectionCount count={model.active.length} />
                </h2>
                <ul>
                  {model.active.map((item) => (
                    <MobileRow key={item.key} activeKey={item.key} item={item} />
                  ))}
                </ul>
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
          </ThreadMarks>
        )}
      </div>
    </>
  );
}

/** Keep both shortcuts one tap away without taking space from the filter. */
function ThreadsRow({ mark, atWorkCount }: { readonly mark: ThreadUnreadMark | undefined; readonly atWorkCount: number }) {
  return (
    <div className="flex h-13 shrink-0 items-center gap-3">
      <a href={THREADS_HASH} data-mobile-threads="" className={`${ROW_LINK} flex min-h-11 min-w-0 flex-1 items-center gap-3`}>
        <Icon name="thread" className="h-6 w-9 text-ink-500 dark:text-ink-400" />
        <span className={`truncate text-[15px] leading-5 ${mark === undefined ? "font-medium text-ink-800 dark:text-ink-100" : "font-semibold text-ink-900 dark:text-white"}`}>
          Threads
        </span>
        <MobileUnreadBadge unread={mark === undefined ? undefined : { count: mark.threads, capped: false, mentioned: mark.mentioned }} />
      </a>
      {atWorkCount > 0 && (
        <a
          href={RUNS_HASH}
          data-mobile-working-pill=""
          aria-label={`View Runs, ${atWorkCount} working`}
          className="inline-flex h-7.5 shrink-0 items-center gap-1.5 rounded-full bg-working/10 pr-1 pl-2.5 text-[13px] font-semibold text-working tabular-nums transition-colors hover:bg-working/15 dark:bg-working/15 dark:hover:bg-working/25"
        >
          <span aria-hidden="true" className="size-1.5 rounded-full bg-working" />
          {atWorkCount} working
          <Icon name="next" className="size-3.5" />
        </a>
      )}
    </div>
  );
}
