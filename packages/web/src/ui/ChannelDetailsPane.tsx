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
  hashForChannelTask,
  hashForChannelView,
  hashForDoc,
  hashForTarget,
  isPlainLeftClick,
  navigateHash,
  threadTarget,
} from "../routes.ts";
import {
  ChannelIcon,
  CHIP,
  Disclosure,
  GROUP_LABEL,
  Icon,
  LINK,
  LIST_PANEL,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
  UnreadBadge,
  Working,
} from "./bits.tsx";
import { ChannelAdvisors } from "./ChannelAdvisors.tsx";
import { ChannelRepositories } from "./ChannelRepositories.tsx";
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
import { CHANNEL_DETAILS_ID } from "./LazySlot.tsx";
import { SidePane } from "./SidePane.tsx";
import { Who } from "./Who.tsx";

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
  readonly onOpenThread?: ((seq: number, opener?: HTMLElement | null) => void) | undefined;
  onOpenTask(taskRef: string, opener?: HTMLElement | null): void;
  onToggleMaximize(): void;
  onClose(): void;
}

/** Keep the guide in reach and the channel's lists and settings one row each until opened. */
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
  onOpenThread,
  onOpenTask,
  onToggleMaximize,
  onClose,
}: ChannelDetailsPaneProps) {
  const { me, boardView } = useSession();
  const { isPinned, togglePin } = useChannelPins();
  const channelName = channel.replace(/^#/, "");
  const channelTarget: `#${string}` = `#${channelName}`;
  const channelId = conversationId ?? channelInfo?.id;
  const pinned = isPinned(channelId);
  const effectiveKind = channelInfo?.kind === "private" || kind === "private" ? "private" : "channel";
  const visibility = channelVisibilityCopy(effectiveKind);
  const guide: ChannelGuideDto | null = channelInfo?.guide ?? null;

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
        myHandle: me.handle,
        runs,
      }),
    [openTasksQuery.data, waitingOnMeQuery.data, channelId, channel, me.handle, runs],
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
        <span className="inline-flex min-w-0 flex-1 items-center gap-1 text-sm font-medium text-ink-500" title={channel}>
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
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      <div id={CHANNEL_DETAILS_ID} className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <section>
          {renaming ? (
            <ChannelRename channelName={channelName} onDone={() => setRenaming(false)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">{visibility.label} channel</h3>
              {channelId !== undefined && (
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setRenaming(true)}
                    className={QUIET_BUTTON}
                  >
                    Rename
                  </button>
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

        <section>
          <div className="flex items-center gap-2">
            <h3 className="shrink-0 text-sm font-semibold">Guide</h3>
            {guide !== null && (
              <a data-pane-link href={hashForDoc(guide.doc)} title={guide.title} className="flex min-w-0 items-center gap-2">
                <span className={REF}>{guide.doc}</span>
                <span className={`truncate text-sm ${LINK}`}>{guide.title}</span>
                <span className="shrink-0 text-xs text-ink-500 tabular-nums">v{guide.version}</span>
              </a>
            )}
            {channelId !== undefined && (
              <button
                type="button"
                aria-expanded={editingGuide}
                onClick={() => setEditingGuide((open) => !open)}
                className={`${QUIET_BUTTON} ml-auto shrink-0`}
              >
                {editingGuide ? "Done" : guide === null ? "Set guide" : "Change"}
              </button>
            )}
          </div>
          {channelId !== undefined && editingGuide && (
            <div className="mt-2">
              <ChannelGuideControl channel={{ id: channelId, name: channelName }} guide={guide} actions={actions} />
              <p className="mt-1.5 text-xs leading-relaxed text-ink-500 dark:text-ink-400">
                Agents see the guide at the start of a session here and get updates on later turns.
              </p>
            </div>
          )}
        </section>

        <section>
          <h3 className={`${GROUP_LABEL} mb-2`}>In this channel</h3>
          <div className={LIST_PANEL}>
            <Disclosure label="Members" detail={formatChannelAttentionCounts(channelInfo)}>
              <ChannelJoinedRoster channelId={channelId} channelName={channelName} actions={actions} />
            </Disclosure>
            <Disclosure
              label="Threads"
              detail={listedThreads !== undefined && <>{activeThreads.items.length}{activeThreads.truncated && "+"}</>}
            >
              {threadsLoading && listedThreads === undefined && activeThreads.items.length === 0 ? (
                <p className="mt-1.5 text-xs text-ink-500">Loading…</p>
              ) : threadsError !== null && listedThreads === undefined && activeThreads.items.length === 0 ? (
                <p className="mt-1.5 text-xs text-ink-500">{messageOf(threadsError)}</p>
              ) : activeThreads.items.length === 0 ? (
                <p className="mt-1.5 text-xs text-ink-500 dark:text-ink-400">{activeThreads.emptyNote}</p>
              ) : (
                <>
                  <ul className="space-y-1.5">
                    {shownThreads.map((item) => {
                      const href = hashForTarget(threadTarget(channel, item.seq));
                      const rowTone = item.unread?.mentioned === true
                        ? "border-red-300/80 bg-red-50/45 hover:border-red-400 dark:border-red-800/70 dark:bg-red-950/25 dark:hover:border-red-700"
                        : item.unread !== undefined
                          ? "border-signal-200 bg-signal-50/40 hover:border-signal-400 dark:border-signal-800/70 dark:bg-signal-950/20 dark:hover:border-signal-700"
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
                            className={`block rounded-xl border px-3 py-2.5 pointer-coarse:min-h-11 transition-colors ${rowTone}`}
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
                      className={`${QUIET_BUTTON} mt-1.5 -ml-2`}
                    >
                      {showAllThreads ? "Show fewer threads" : `Show all ${activeThreads.items.length} threads`}
                    </button>
                  )}
                  {activeThreads.truncatedNote !== null && (
                    <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">{activeThreads.truncatedNote}</p>
                  )}
                </>
              )}
            </Disclosure>
            <Disclosure
              label="Active Tasks"
              detail={openTasksQuery.data !== undefined && <>{activeTasks.items.length}{activeTasks.truncated && "+"}</>}
            >
              <a
                href={hashForChannelView(channelTarget, "board")}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) return;
                  event.preventDefault();
                  boardView.update(boardViewForChannel(channel));
                  navigateHash(hashForChannelView(channelTarget, "board"), "push");
                }}
                className={`text-xs ${LINK}`}
              >
                Open in Board
              </a>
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
                            className={`block rounded-xl border px-3 py-2.5 transition-colors ${borderTone}`}
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <span className={REF}>{item.task.ref}</span>
                              {item.working && <Working label={`An agent is working on ${item.task.ref}`} />}
                              <span className={`${CHIP} ${TONE[item.tone]}`}>{item.statusText}</span>
                              {item.task.assignee !== null && (
                                <span className="ml-auto truncate text-xs text-ink-500"><Who handle={item.task.assignee} /></span>
                              )}
                            </div>
                            <p className="mt-1 text-sm leading-snug font-medium break-words">{item.task.title}</p>
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                  {activeTasks.truncatedNote !== null && (
                    <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">{activeTasks.truncatedNote}</p>
                  )}
                </>
              )}
            </Disclosure>
            <Disclosure
              label="Docs"
              detail={docsQuery.data !== undefined && <>{activeDocs.items.length}{activeDocs.truncated && "+"}</>}
            >
              <a href={hashForChannelView(channelTarget, "docs")} className={`text-xs ${LINK}`}>
                All Docs
              </a>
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
                            data-pane-link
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
                    <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">{activeDocs.truncatedNote}</p>
                  )}
                </>
              )}
            </Disclosure>
          </div>
        </section>

        {(channelInfo?.advisors !== undefined || channelInfo?.github_repos !== undefined) && (
          <section>
            <h3 className={`${GROUP_LABEL} mb-2`}>Settings</h3>
            <div className={LIST_PANEL}>
              {channelInfo.advisors !== undefined && (
                <ChannelAdvisors key={channelInfo.id} channelId={channelInfo.id} advisors={channelInfo.advisors} />
              )}
              {channelInfo.github_repos !== undefined && (
                <ChannelRepositories key={channelInfo.id} channelId={channelInfo.id} repos={channelInfo.github_repos} />
              )}
            </div>
          </section>
        )}
      </div>
    </SidePane>
  );
}
