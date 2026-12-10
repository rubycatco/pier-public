import { useMemo, useState } from "react";

import type { ChannelGuideDto, InboxEntry, MessageDto, ThreadsResponse } from "@pier/shared/protocol";

import {
  boardViewForChannel,
  channelActiveDocs,
  channelActiveTasks,
  channelActiveThreads,
  channelVisibilityCopy,
  formatChannelAttentionCounts,
  type ChannelWithAttention,
} from "../channels/channelDetails.ts";
import type { ThreadWorkingSummary } from "../messages/threadSignals.ts";
import {
  BOARD_HASH,
  DOCS_HASH,
  hashForChannelTask,
  hashForDoc,
  hashForTarget,
  isPlainLeftClick,
  navigateHash,
  threadTarget,
} from "../routes.ts";
import {
  ChannelIcon,
  CHIP,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
  UnreadBadge,
  Working,
} from "./bits.tsx";
import { ChannelGuideControl, ChannelJoinedRoster, ChannelRename, useChannelSettingsActions } from "./ChannelRoster.tsx";
import {
  messageOf,
  useChannelPins,
  useDocs,
  useInbox,
  useRuns,
  useSession,
  useTasks,
  useTasksWaitingOnMe,
} from "./session.ts";
import { SidePane } from "./SidePane.tsx";

export const CHANNEL_DETAILS_ID = "channel-details";

const DOC_STATUS_TONE = { working: TONE.sea, settled: TONE.emerald, archived: TONE.neutral } as const;
const INITIAL_VISIBLE_CHANNEL_THREADS = 6;

export interface ChannelDetailsPaneProps {
  /** `#name` of the open channel. */
  readonly channel: string;
  readonly conversationId: string | undefined;
  readonly kind: "channel" | "private";
  readonly channelInfo: ChannelWithAttention | undefined;
  readonly listedThreads?: readonly ThreadsResponse["threads"][number][] | undefined;
  readonly threadsLoading?: boolean | undefined;
  readonly threadsError?: unknown;
  readonly timelineMessages?: readonly MessageDto[] | undefined;
  readonly threadInboxBySeq?: ReadonlyMap<number, InboxEntry> | undefined;
  readonly threadRunsBySeq?: ReadonlyMap<number, ThreadWorkingSummary> | undefined;
  readonly maximized: boolean;
  readonly hidden?: boolean;
  readonly onOpenThread?: ((seq: number, opener?: HTMLElement | null) => void) | undefined;
  onOpenTask(taskRef: string, opener?: HTMLElement | null): void;
  onToggleMaximize(): void;
  onClose(): void;
}

/**
 * Right-hand floating overlay showing a channel's visibility and Home inheritance,
 * Guide Doc card, active discussion Threads, joined Agents (`Watching` / `On standby`)
 * and People, and the channel's active Tasks and Docs.
 */
export function ChannelDetailsPane({
  channel,
  conversationId,
  kind,
  channelInfo,
  listedThreads,
  threadsLoading = false,
  threadsError = null,
  timelineMessages,
  threadInboxBySeq,
  threadRunsBySeq,
  maximized,
  hidden = false,
  onOpenThread,
  onOpenTask,
  onToggleMaximize,
  onClose,
}: ChannelDetailsPaneProps) {
  const { me, boardView } = useSession();
  const { isPinned, togglePin } = useChannelPins();
  const isOwner = me.kind === "human" && me.role === "owner";
  const channelName = channel.replace(/^#/, "");
  const channelId = conversationId ?? channelInfo?.id;
  const pinned = isPinned(channelId);
  const effectiveKind = channelInfo?.kind === "private" || kind === "private" ? "private" : "channel";
  const visibility = channelVisibilityCopy(effectiveKind);
  const guide: ChannelGuideDto | null = channelInfo?.guide ?? null;
  const attentionSummary = formatChannelAttentionCounts(channelInfo);
  // Roster visibility follows `/api/channels/:name/members`: channel members and workspace owners.
  const mayReadRoster = isOwner || channelInfo === undefined || channelInfo.member === true;

  const actions = useChannelSettingsActions(channelName);
  const [editingGuide, setEditingGuide] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [showAllThreads, setShowAllThreads] = useState(false);

  const runs = useRuns().data?.runs ?? [];
  const openTasksQuery = useTasks("open");
  const waitingOnMeQuery = useTasksWaitingOnMe();
  const docsQuery = useDocs();
  const inboxEntries = useInbox().data?.entries ?? [];
  const inboxByTarget = useMemo(
    () => new Map(inboxEntries.map((entry) => [entry.conversation.target, entry])),
    [inboxEntries],
  );

  const activeTasks = useMemo(
    () =>
      channelActiveTasks({
        open: openTasksQuery.data?.tasks ?? [],
        waitingOnMe: waitingOnMeQuery.data?.tasks ?? [],
        truncated: openTasksQuery.data?.truncated ?? false,
        channelId,
        channelTarget: channel,
        myHandle: me.kind === "human" ? me.handle : undefined,
        runs,
      }),
    [openTasksQuery.data, waitingOnMeQuery.data, channelId, channel, me.kind, me.handle, runs],
  );

  const activeDocs = useMemo(
    () =>
      channelActiveDocs({
        docs: docsQuery.data?.docs ?? [],
        channelId,
        channelTarget: channel,
      }),
    [docsQuery.data, channelId, channel],
  );

  const activeThreads = useMemo(
    () =>
      channelActiveThreads({
        channelTarget: channel,
        listedThreads: listedThreads ?? [],
        timelineMessages,
        inboxBySeq: threadInboxBySeq,
        runsBySeq: threadRunsBySeq,
      }),
    [channel, listedThreads, timelineMessages, threadInboxBySeq, threadRunsBySeq],
  );
  const shownThreads = showAllThreads
    ? activeThreads.items
    : activeThreads.items.slice(0, INITIAL_VISIBLE_CHANNEL_THREADS);
  const hiddenThreadsCount = activeThreads.items.length - INITIAL_VISIBLE_CHANNEL_THREADS;

  return (
    <SidePane
      ariaLabel={`Details of ${channel}`}
      title="Details"
      subtitle={
        <span className="inline-flex min-w-0 items-center gap-1 text-sm font-medium text-ink-500">
          <ChannelIcon kind={effectiveKind} className="size-3.5" />
          <span className="truncate">{channelName}</span>
        </span>
      }
      backHref={hashForTarget(channel)}
      backLabel={`Back to ${channel}`}
      maximized={maximized}
      maximizeLabel="Maximize channel details"
      restoreLabel="Restore channel details width"
      closeLabel="Close channel details"
      hidden={hidden}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      <div
        id={CHANNEL_DETAILS_ID}
        className="min-h-0 flex-1 divide-y divide-ink-200 overflow-y-auto dark:divide-ink-800"
      >
        {/* Top: Channel name & visibility inheritance */}
        <section className="px-4 py-3.5">
          {renaming ? (
            <ChannelRename channelName={channelName} onDone={() => setRenaming(false)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-[15px] font-semibold">
                <ChannelIcon kind={effectiveKind} className="size-4 text-ink-400 dark:text-ink-500" />
                <span className="truncate">{channelName}</span>
              </span>
              <span className={`${CHIP} ${TONE.neutral}`}>{visibility.label}</span>
              {channelId !== undefined && (
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  {isOwner && (
                    <button
                      type="button"
                      onClick={() => setRenaming(true)}
                      className={`${QUIET_BUTTON} px-1.5 py-0.5 text-xs`}
                    >
                      Rename
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={pinned ? `Unpin ${channel}` : `Pin ${channel}`}
                    aria-pressed={pinned}
                    onClick={() => togglePin({ id: channelId, target: channel })}
                    className={`${pinned ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0`}
                  >
                    <PinIcon
                      pinned={pinned}
                      className={`size-3.5 ${pinned ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`}
                    />
                    <span>{pinned ? "Pinned" : "Pin"}</span>
                  </button>
                </span>
              )}
            </div>
          )}
          <p className="mt-1.5 text-xs leading-relaxed text-ink-600 dark:text-ink-400">{visibility.note}</p>
        </section>

        {/* Guide card */}
        <section className="px-4 py-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">Guide</h3>
            {isOwner && guide !== null && channelId !== undefined && (
              <button
                type="button"
                aria-expanded={editingGuide}
                onClick={() => setEditingGuide((open) => !open)}
                className={`${QUIET_BUTTON} -my-1 px-1.5 py-0.5 text-xs`}
              >
                {editingGuide ? "Done" : "Change"}
              </button>
            )}
          </div>
          {guide !== null ? (
            <a
              href={hashForDoc(guide.doc)}
              className="mt-2 flex min-w-0 items-center gap-2.5 rounded-lg border border-ink-200 bg-white px-3 py-2.5 shadow-2xs transition-colors hover:border-ink-300 hover:bg-ink-50 dark:border-ink-800 dark:bg-ink-950/60 dark:hover:border-ink-700 dark:hover:bg-ink-800/50"
            >
              <span className={REF}>{guide.doc}</span>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{guide.title}</span>
              <span className="shrink-0 text-xs text-ink-400 tabular-nums">v{guide.version}</span>
            </a>
          ) : !isOwner ? (
            <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">No guide Doc is bound to this channel.</p>
          ) : null}
          {isOwner && channelId !== undefined && (guide === null || editingGuide) && (
            <div className="mt-2">
              <ChannelGuideControl channel={{ id: channelId, name: channelName }} guide={guide} actions={actions} />
            </div>
          )}
          {(guide !== null || isOwner) && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">
              An agent's new session here is shown the guide, and later what changed in it.
            </p>
          )}
        </section>

        {/* Active & recent discussion Threads in #channel */}
        <section aria-label="Threads" className="px-4 py-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">
              Threads{" "}
              {activeThreads.items.length > 0 && (
                <span className="font-normal tabular-nums">({activeThreads.items.length})</span>
              )}
            </h3>
          </div>
          {threadsLoading && listedThreads === undefined && activeThreads.items.length === 0 ? (
            <p className="mt-1.5 text-xs text-ink-500">Loading…</p>
          ) : threadsError !== null && listedThreads === undefined && activeThreads.items.length === 0 ? (
            <p className="mt-1.5 text-xs text-ink-500">{messageOf(threadsError)}</p>
          ) : activeThreads.items.length === 0 ? (
            <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">{activeThreads.emptyNote}</p>
          ) : (
            <>
              <ul className="mt-2 space-y-1.5">
                {shownThreads.map((item) => {
                  const href = hashForTarget(threadTarget(channel, item.seq));
                  const rowTone = item.unread?.mentioned === true
                    ? "border-red-300/80 bg-red-50/45 hover:border-red-400 dark:border-red-800/70 dark:bg-red-950/25 dark:hover:border-red-700"
                    : item.unread !== undefined
                      ? "border-signal-300/80 bg-signal-50/45 hover:border-signal-400 dark:border-signal-800/70 dark:bg-signal-950/25 dark:hover:border-signal-700"
                      : "border-ink-200 bg-white hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/60 dark:hover:border-ink-700";
                  return (
                    <li key={item.seq}>
                      <a
                        href={href}
                        data-channel-thread-item={item.seq}
                        onClick={
                          onOpenThread === undefined
                            ? undefined
                            : (event) => {
                                if (!isPlainLeftClick(event)) return;
                                event.preventDefault();
                                onOpenThread(item.seq, event.currentTarget);
                              }
                        }
                        className={`block rounded-lg border px-3 py-2 pointer-coarse:min-h-11 transition-colors ${rowTone}`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Icon name="thread" className="size-3.5 shrink-0 text-ink-400 dark:text-ink-500" />
                          <span className="shrink-0 font-mono text-xs font-semibold text-ink-700 tabular-nums dark:text-ink-200">
                            #{item.seq}
                          </span>
                          {item.senderLabel !== null && (
                            <span className="min-w-0 truncate text-xs text-ink-500 dark:text-ink-400">
                              {item.senderLabel}
                            </span>
                          )}
                          {item.working !== undefined && <Working label={item.working.label} />}
                          <span className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">
                            {item.replyLabel}
                          </span>
                          <UnreadBadge unread={item.unread} />
                        </div>
                        {item.topic !== null && (
                          <p className="mt-1 line-clamp-2 text-sm leading-snug font-medium break-words text-ink-900 dark:text-ink-100">
                            {item.topic}
                          </p>
                        )}
                      </a>
                    </li>
                  );
                })}
              </ul>
              {hiddenThreadsCount > 0 && (
                <button
                  type="button"
                  aria-expanded={showAllThreads}
                  onClick={() => setShowAllThreads((open) => !open)}
                  className={`${QUIET_BUTTON} mt-1.5 -ml-2 text-xs`}
                >
                  {showAllThreads ? "Show fewer threads" : `Show all ${activeThreads.items.length} threads`}
                </button>
              )}
              {activeThreads.truncatedNote !== null && (
                <p className="mt-2 text-[11px] text-ink-400 dark:text-ink-500">{activeThreads.truncatedNote}</p>
              )}
            </>
          )}
        </section>

        {/* Joined: Watching agents, On standby agents, People */}
        <section className="px-4 py-3.5">
          <ChannelJoinedRoster
            channelId={channelId}
            channelName={channelName}
            mayReadRoster={mayReadRoster}
            attentionSummary={attentionSummary}
            actions={actions}
          />
        </section>

        {/* Active Tasks (Home = #channel) */}
        <section className="px-4 py-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">
              Active Tasks{" "}
              {activeTasks.items.length > 0 && (
                <span className="font-normal tabular-nums">({activeTasks.items.length})</span>
              )}
            </h3>
            <a
              href={BOARD_HASH}
              onClick={(event) => {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                boardView.update(boardViewForChannel(channel));
                navigateHash(BOARD_HASH, "push");
              }}
              className={`text-xs ${LINK}`}
            >
              Open in Board
            </a>
          </div>
          {openTasksQuery.data === undefined ? (
            <p className="mt-1.5 text-xs text-ink-500">
              {openTasksQuery.error === null ? "Loading…" : messageOf(openTasksQuery.error)}
            </p>
          ) : activeTasks.items.length === 0 ? (
            <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">{activeTasks.emptyNote}</p>
          ) : (
            <>
              <ul className="mt-2 space-y-2">
                {activeTasks.items.map((item) => {
                  const borderTone = item.waitsOnMe
                    ? "border-amber-400 bg-amber-50/40 ring-1 ring-amber-400/30 hover:border-amber-500 dark:border-amber-500/70 dark:bg-amber-950/25 dark:ring-amber-500/30"
                    : "border-ink-200 bg-white hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/60 dark:hover:border-ink-700";
                  return (
                    <li key={item.task.id}>
                      <a
                        href={hashForChannelTask(channel, item.task.ref)}
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          onOpenTask(item.task.ref, event.currentTarget);
                        }}
                        className={`block rounded-lg border px-3 py-2 transition-colors ${borderTone}`}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className={REF}>{item.task.ref}</span>
                          {item.working && <Working label={`An agent is working on ${item.task.ref}`} />}
                          <span className={`${CHIP} ${TONE[item.tone]}`}>{item.statusText}</span>
                          {item.task.assignee !== null && (
                            <span className="ml-auto truncate text-xs text-ink-500">@{item.task.assignee}</span>
                          )}
                        </div>
                        <p className="mt-1 text-sm leading-snug font-medium break-words">{item.task.title}</p>
                      </a>
                    </li>
                  );
                })}
              </ul>
              {activeTasks.truncatedNote !== null && (
                <p className="mt-2 text-[11px] text-ink-400 dark:text-ink-500">{activeTasks.truncatedNote}</p>
              )}
            </>
          )}
        </section>

        {/* Docs (Home = #channel) */}
        <section className="px-4 py-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">
              Docs{" "}
              {activeDocs.items.length > 0 && (
                <span className="font-normal tabular-nums">({activeDocs.items.length})</span>
              )}
            </h3>
            <a href={DOCS_HASH} className={`text-xs ${LINK}`}>
              All Docs
            </a>
          </div>
          {docsQuery.data === undefined ? (
            <p className="mt-1.5 text-xs text-ink-500">
              {docsQuery.error === null ? "Loading…" : messageOf(docsQuery.error)}
            </p>
          ) : activeDocs.items.length === 0 ? (
            <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">{activeDocs.emptyNote}</p>
          ) : (
            <>
              <ul className="mt-2 space-y-1">
                {activeDocs.items.map((doc) => {
                  const news = inboxByTarget.get(doc.ref);
                  return (
                    <li key={doc.id}>
                      <a
                        href={hashForDoc(doc.ref)}
                        className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-ink-100 dark:hover:bg-ink-800/60"
                      >
                        <span className={REF}>{doc.ref}</span>
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">{doc.title}</span>
                        {doc.ref === guide?.doc && (
                          <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>guide</span>
                        )}
                        <span className={`${CHIP} shrink-0 ${DOC_STATUS_TONE[doc.status]}`}>{doc.status}</span>
                        <span className="shrink-0 text-xs text-ink-400 tabular-nums">v{doc.version}</span>
                        <UnreadBadge
                          unread={
                            news === undefined
                              ? undefined
                              : { count: news.unread, capped: news.unread_capped, mentioned: news.mentioned }
                          }
                        />
                      </a>
                    </li>
                  );
                })}
              </ul>
              {activeDocs.truncatedNote !== null && (
                <p className="mt-2 text-[11px] text-ink-400 dark:text-ink-500">{activeDocs.truncatedNote}</p>
              )}
            </>
          )}
        </section>
      </div>
    </SidePane>
  );
}
