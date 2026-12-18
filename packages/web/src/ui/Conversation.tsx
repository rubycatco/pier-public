import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { taskNumberOf, type MessageDto } from "@pier/shared/protocol";

import { actorCalled } from "../agents/firstHandles.ts";
import { ApiError } from "../api/client.ts";
import { resolveChannelThreadCopyHref, resolveChannelThreadHref, resolveChannelView } from "../channels/channelAddress.ts";
import { channelVisibilityCopy, formatChannelAttentionCounts } from "../channels/channelDetails.ts";
import {
  activeThreadRunsBySeq,
  formatChannelComposerPlaceholder,
  resolveThreadCounts,
  summarizeChannelHeaderThreadWork,
  summarizeChannelHeaderUnreadThreads,
} from "../messages/threadSignals.ts";
import { detailParent, streamAddress } from "../messages/keptChat.ts";
import { threadInboxBySeq as threadInboxBySeqOf } from "../messages/threadInbox.ts";
import { loadedThreads } from "../messages/threadPreviews.ts";
import type { Timeline } from "../messages/timeline.ts";
import {
  addSent,
  catchUp,
  loadEarlier,
  loadEarlierToSeq,
  loadEarlierToUnread,
  openTimeline,
  timelineKey,
} from "../messages/timelineStore.ts";
import {
  hashForAgentDetails,
  hashForChannelDetails,
  hashForDoc,
  hashForTarget,
  hashForTaskView,
  isPlainLeftClick,
  navigateHash,
  threadOf,
  threadTarget,
} from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { taskComposer } from "../tasks/waitingPrompt.ts";
import {
  AgentTag,
  ChannelIcon,
  CHIP,
  HEADER,
  Icon,
  OUTLINE_BUTTON,
  PinIcon,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  REF,
  TONE,
  Working,
  PAGE_TITLE,
  PAGE_NOTICE,
  ReturningBackLink,
} from "./bits.tsx";
import { AboveComposer } from "./AboveComposer.tsx";
import { ArchivedComposerNotice, Composer, LookOnNotice } from "./Composer.tsx";
import { ConversationUsageBadge } from "./ConversationUsage.tsx";
import { KeepOpenButton, KeepOpenContext, useKeepChatIdentity } from "./KeepOpen.tsx";
import { toasts } from "./kit.tsx";
import { useFocusMessage } from "./focusMessage.ts";
import { LazyAgentDetailsPane, LazyChannelDetailsPaneSlot, LazyTaskLinksSlot, LazyTaskOverviewSlot, LazyTaskPanelSlot } from "./LazyPanels.tsx";
import { AGENT_DETAILS_ID, CHANNEL_DETAILS_ID } from "./LazySlot.tsx";
import { type LocateMessageRequest, MessageList, type ThreadControls } from "./MessageList.tsx";
import { usePane, widePaneLayout } from "./PaneContext.ts";
import { messageOf, useActors, useChannels, useCompactViewport, useDmPins, useLookOnRefresh, useRuns, useSession, useTask, useThreadInbox } from "./session.ts";
import { SaveAllowedContext } from "./savedActions.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { TaskSidebarContext, ThreadSidebarContext, type ThreadSidebarHandle } from "./TaskLink.tsx";
import { TaskViewSwitch, type TaskView } from "./TaskViewSwitch.tsx";
import { ChannelViewPhoneRow, ChannelViewSwitch } from "./ChannelViewSwitch.tsx";
import { Thread, threadsKey } from "./Thread.tsx";
import { useThreadPreviews } from "./useThreadPreviews.ts";

const report = (error: unknown): void => console.error("Updating the conversation failed:", error);

/**
 * One conversation: its messages and the box to write in, and for a channel
 * thread (`#name:<seq>`) or Task sidebar (`#name?task=T-42`) the parent channel
 * with that thread or Task open beside it. Mount it with `streamOf(target)` as
 * its key so opening, switching or closing the right sidebar keeps the channel
 * in its place.
 */
export function Conversation({
  target,
  asDetail = false,
  openDetails = false,
  focusMessage,
  taskView = "conversation",
}: {
  readonly target: string;
  readonly asDetail?: boolean;
  readonly openDetails?: boolean | undefined;
  /** What a Task's page shows under its overview (T-250). */
  readonly taskView?: TaskView | undefined;
  /** The message to bring into view (`?m=<seq>`): of the thread when `target` names one, else of the conversation. */
  readonly focusMessage?: number | undefined;
}) {
  const thread = threadOf(target);
  const openThread = openDetails ? undefined : thread?.seq;
  return (
    <Stream
      target={thread?.channel ?? target}
      openThread={openThread}
      asDetail={asDetail}
      openDetails={openDetails}
      focusMessage={openThread === undefined && thread === undefined ? focusMessage : undefined}
      focusReply={openThread === undefined ? undefined : focusMessage}
      taskView={taskView}
    />
  );
}

/** A channel (optionally with a thread, Task, or channel details open beside it), a direct conversation, a Task's or a Doc's conversation. */
function Stream({
  target: routeTarget,
  openThread,
  asDetail,
  openDetails,
  focusMessage,
  focusReply,
  taskView,
}: {
  readonly target: string;
  readonly openThread: number | undefined;
  readonly asDetail: boolean;
  readonly openDetails: boolean;
  /** A message of this conversation to bring into view. */
  readonly focusMessage: number | undefined;
  /** A reply in the open thread to bring into view. */
  readonly focusReply: number | undefined;
  readonly taskView: TaskView;
}) {
  const { api, me } = useSession();
  const compactViewport = useCompactViewport();
  const queries = useQueryClient();
  const actorList = useActors().data?.actors;
  const actors = useMemo(() => new Map(actorList?.map((actor) => [actor.id, actor])), [actorList]);
  const runs = useRuns().data?.runs ?? [];
  const openChannels = useChannels().data?.channels;
  const kept = useContext(KeepOpenContext)?.chat;
  const target = asDetail && openThread !== undefined ? detailParent(routeTarget, kept, openChannels) : routeTarget;
  // Fetched once, then kept up to date by the event socket; dropped when the conversation is closed,
  // so that opening it again shows afresh what is new.
  const timeline = useQuery({
    queryKey: timelineKey(target),
    queryFn: () => openTimeline(api, target),
    staleTime: Infinity,
    gcTime: 0,
  });
  const { trace, open, show, close, inspect, maximized, setMaximized } = usePane();
  const isTask = taskNumberOf(target) !== undefined;
  const standaloneTask = useTask(target, isTask).data?.task;
  const resolved = useMemo(
    () =>
      resolveChannelView({
        routeTarget: target,
        conversation: timeline.data?.conversation,
        openChannels,
      }),
    [target, timeline.data?.conversation, openChannels],
  );
  const {
    conversationId,
    kind,
    isChannel,
    isDm,
    isArchived,
    archivedAt,
    between,
    readOnly,
    addressTarget,
    draftKey,
    openChannel,
    dmTarget,
    threadParent,
    channelInfo,
    displayName,
    channelLabel,
    channelKind,
  } = resolved;

  // Nothing of another two's direct conversation is pushed to the owner's page: it asks while one is open (T-235).
  useLookOnRefresh(between !== undefined);
  useKeepChatIdentity(channelLabel, conversationId);

  // If someone opened an active (non-archived) thread directly by its standalone UUID (`#/t/<thread-uuid>`),
  // move to its parent-plus-thread view (`#/c/...:<seq>` or `#/dm/...:<seq>`) so the root message and parent stream are visible.
  const standaloneThreadTarget =
    !isArchived &&
    kind === "thread" &&
    openThread === undefined &&
    timeline.data?.conversation?.target !== undefined &&
    threadOf(timeline.data.conversation.target) !== undefined
      ? timeline.data.conversation.target
      : undefined;
  useEffect(() => {
    if (!asDetail && standaloneThreadTarget !== undefined) {
      navigateHash(hashForTarget(standaloneThreadTarget), "replace");
    }
  }, [standaloneThreadTarget, asDetail]);

  const listTitle = kind === "thread" ? (between ? "this thread" : standaloneThreadTarget ?? "this thread")
    : isDm || isChannel ? channelLabel : target;
  // A new DM has no conversation kind until its first message.
  const fullWidth = kind !== "task" && kind !== "doc";
  const composer = isTask
    ? taskComposer(standaloneTask, me.handle, target.toUpperCase())
    : isChannel
      ? { placeholder: formatChannelComposerPlaceholder(channelLabel, compactViewport), hint: `New topic in ${channelLabel}` }
      : { placeholder: `Message ${timeline.data?.conversation?.target ?? target}` };
  // `@old` of a renamed agent still names it (T-752); the page moves to its handle now (Workspace.tsx).
  const direct = dmTarget !== undefined && actorList !== undefined ? actorCalled(actorList, dmTarget) : undefined;
  const nobody = target.startsWith("@") && actorList !== undefined && direct === undefined;
  const agent = direct?.kind === "agent" ? direct : undefined;
  const { isDmPinned, togglePin: toggleDmPin } = useDmPins();
  const canPinDirect = direct !== undefined && direct.id !== me.id;
  const directPinned = canPinDirect && isDmPinned(direct.id);
  const notFoundChannel =
    timeline.error instanceof ApiError && timeline.error.code === "CONVERSATION_NOT_FOUND";
  const notAnAgent = dmTarget !== undefined && actorList !== undefined && direct?.kind !== "agent";
  const activeChannelDetails = dmTarget === undefined && openDetails && !notFoundChannel;
  const activeAgentDetails = dmTarget !== undefined && openDetails && !notAnAgent;
  const hasRightPane = !asDetail && open && (!openDetails || activeChannelDetails || activeAgentDetails || trace !== undefined);
  const canOpenChannelDetails =
    !notFoundChannel && !isArchived && openChannel !== undefined && (isChannel || target.startsWith("#"));
  const channelAttention = canOpenChannelDetails ? formatChannelAttentionCounts(channelInfo) : null;
  const channelViews = canOpenChannelDetails && openChannel?.startsWith("#") ? (openChannel as `#${string}`) : undefined;
  const channelBackHref = readOnly && conversationId !== undefined ? hashForTarget(conversationId) : hashForTarget(channelLabel);
  const supportsThreads = (isChannel && (openChannel !== undefined || isArchived)) || (isDm && conversationId !== undefined);

  const threadList = useQuery({
    queryKey: threadsKey(addressTarget),
    queryFn: () => api.threads(addressTarget),
    enabled: supportsThreads,
  });
  const threadInboxEntries = useThreadInbox().data?.entries;
  const listedThreads = useMemo(
    () => new Map(threadList.data?.threads.map((thread) => [thread.seq, thread])),
    [threadList.data],
  );
  const previewedThreads = useMemo(() => loadedThreads(listedThreads, timeline.data?.messages ?? []), [listedThreads, timeline.data]);
  const threadPreviews = useThreadPreviews(supportsThreads ? addressTarget : undefined, previewedThreads);
  const threadInboxBySeq = useMemo(
    () => threadInboxBySeqOf(threadInboxEntries, threadParent),
    [threadParent, threadInboxEntries],
  );
  const threadRunsBySeq = useMemo(
    () => (threadParent !== undefined ? activeThreadRunsBySeq(threadParent, runs) : new Map()),
    [threadParent, runs],
  );
  const headerThreadWork = useMemo(
    () => (threadParent !== undefined ? summarizeChannelHeaderThreadWork(threadRunsBySeq) : null),
    [threadParent, threadRunsBySeq],
  );
  const headerUnreadThreads = useMemo(
    () =>
      threadParent !== undefined
        ? summarizeChannelHeaderUnreadThreads(
            threadParent,
            threadInboxBySeq,
            trace === undefined ? openThread : undefined,
          )
        : null,
    [threadParent, threadInboxBySeq, openThread, trace],
  );
  const openThreadCounts = useMemo(() => {
    if ((!isChannel && !isDm) || openThread === undefined) return undefined;
    const listed = listedThreads.get(openThread);
    const parentMsg = timeline.data?.messages.find((msg) => msg.conv_seq === openThread);
    if (listed === undefined && parentMsg === undefined) return undefined;
    return resolveThreadCounts(listed, parentMsg ?? {});
  }, [isChannel, isDm, openThread, listedThreads, timeline.data?.messages]);

  const [locateRequest, setLocateRequest] = useState<LocateMessageRequest | undefined>(undefined);
  const locateNonceRef = useRef(0);
  const locateMessageInChannel = useCallback(
    async (seq: number): Promise<void> => {
      if (maximized) setMaximized(false);
      const isNarrow = typeof window !== "undefined" && !widePaneLayout();
      if (isNarrow && (threadParent !== undefined || (readOnly && conversationId !== undefined))) {
        navigateHash(channelBackHref, "push");
      }
      try {
        const reached = await loadEarlierToSeq(api, queries, target, seq);
        locateNonceRef.current += 1;
        if (reached) {
          setLocateRequest({ seq, nonce: locateNonceRef.current });
        } else {
          const current = queries.getQueryData<Timeline>(timelineKey(target));
          const oldestLoaded = current?.messages[0]?.conv_seq;
          if (oldestLoaded !== undefined) {
            setLocateRequest({ seq: oldestLoaded, nonce: locateNonceRef.current });
          }
          toasts.add({
            title: `Message #${seq} is further back in history`,
            description: "Scrolled to the earliest loaded messages — click Load earlier messages to continue.",
          });
        }
      } catch (error) {
        report(error);
      }
    },
    [api, queries, target, threadParent, readOnly, conversationId, channelBackHref, maximized, setMaximized],
  );
  useFocusMessage(target, focusMessage, timeline.data !== undefined, (seq) => {
    locateNonceRef.current += 1;
    setLocateRequest({ seq, nonce: locateNonceRef.current });
  });
  const threads = useMemo<ThreadControls | undefined>(
    () =>
      supportsThreads
        ? {
            // The list of threads is fetched again whenever anything changes; until it is, the message says.
            counts: (message) => resolveThreadCounts(listedThreads.get(message.conv_seq), message),
            summary: (seq) => {
              const listed = listedThreads.get(seq);
              return listed === undefined
                ? undefined
                : { lastReplyAt: listed.last_reply_at, repliers: listed.repliers, chatReplies: listed.chat_replies, preview: threadPreviews.get(seq) };
            },
            ...(readOnly
              ? {}
              : {
                  inbox: (seq: number) => threadInboxBySeq.get(seq),
                  working: (seq: number) => threadRunsBySeq.get(seq),
                }),
            open: trace === undefined ? openThread : undefined,
            // A direct conversation has no threads (T-669): nothing starts one, and one kept from before only opens.
            readOnly: readOnly || isDm,
            href: (seq) => {
              const listed = listedThreads.get(seq);
              const parentMessage = timeline.data?.messages.find((each) => each.conv_seq === seq);
              if (isDm && listed === undefined && (parentMessage?.thread_replies ?? 0) === 0) return undefined;
              return resolveChannelThreadHref(seq, listed, {
                isArchived: readOnly,
                openChannel: threadParent,
                conversationId,
                hasReplies: (parentMessage?.thread_replies ?? 0) > 0,
              });
            },
            copyHref: (seq) => {
              const listed = listedThreads.get(seq);
              const parentMessage = timeline.data?.messages.find((each) => each.conv_seq === seq);
              if (isDm && listed === undefined && (parentMessage?.thread_replies ?? 0) === 0) return undefined;
              return resolveChannelThreadCopyHref(seq, listed, {
                isArchived: readOnly,
                isDm,
                openChannel: threadParent,
                conversationId,
                hasReplies: (parentMessage?.thread_replies ?? 0) > 0,
              });
            },
          }
        : undefined,
    [
      supportsThreads,
      isDm,
      threadParent,
      readOnly,
      conversationId,
      listedThreads,
      threadPreviews,
      timeline.data?.messages,
      threadInboxBySeq,
      threadRunsBySeq,
      openThread,
      trace,
    ],
  );
  const working = runs.filter((run) => run.status !== "idle" && run.conversation?.id === conversationId);
  const channelWorkingText =
    working.length > 0
      ? `${working.map((run) => `@${run.agent_handle}`).join(", ")} ${working.length === 1 ? "is" : "are"} working`
      : undefined;
  const mobileThreadWorkLabel =
    headerThreadWork === null
      ? undefined
      : channelWorkingText === undefined
        ? headerThreadWork.label
        : `${channelWorkingText}; ${headerThreadWork.label}`;

  const readAtOpen = timeline.data?.readSeqAtOpen ?? 0;
  const markedSeq = useRef(0);
  const onSeen = useCallback(
    (seq: number): Promise<void> => {
      // Archived, or another two's direct conversation the owner looks on at: nothing is marked read there.
      if (readOnly) return Promise.resolve();
      const before = Math.max(markedSeq.current, readAtOpen);
      if (seq <= before) return Promise.resolve();
      markedSeq.current = seq;
      return api.markRead(addressTarget, seq).then(
        () => {
          void queries.invalidateQueries({ queryKey: ["inbox"] });
        },
        (error: unknown) => {
          // Tried again when the next message is seen.
          if (markedSeq.current === seq) markedSeq.current = before;
          report(error);
          throw error;
        },
      );
    },
    [api, queries, addressTarget, readOnly, readAtOpen],
  );

  const onLoadEarlier = useCallback(() => loadEarlier(api, queries, target), [api, queries, target]);
  const onLoadToUnread = useCallback(() => loadEarlierToUnread(api, queries, target), [api, queries, target]);
  const onSend = async (content: string, idempotencyKey: string): Promise<void> => {
    try {
      const { message, joined } = await api.send(addressTarget, content, idempotencyKey);
      // The message is stored. Failing to show it must not look like failing to send it.
      void addSent(api, queries, target, message, joined).catch(report);
      void queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      if (error instanceof ApiError && error.code === "CONVERSATION_ARCHIVED") {
        void catchUp(api, queries, target).catch(report);
      }
      throw error;
    }
  };

  const onDebugStream = useCallback(
    (message: MessageDto, opener?: HTMLElement | null) => inspect(message, channelLabel, opener),
    [inspect, channelLabel],
  );
  const onOpenChannelTask = useCallback(
    (ref: string, opener?: HTMLElement | null) => show(hashForTarget(ref), opener, asDetail),
    [show, asDetail],
  );
  const threadSidebar = useMemo<ThreadSidebarHandle | undefined>(
    () => threadParent === undefined ? undefined : {
      channel: threadParent,
      openThread: (seq, opener) => show(hashForTarget(threadTarget(threadParent, seq)), opener, asDetail),
    },
    [threadParent, show, asDetail],
  );

  const channelWelcome = useMemo(() => {
    if (!isChannel || openChannel === undefined) return undefined;
    const visibility = channelVisibilityCopy(channelKind);
    const guide = channelInfo?.guide ?? null;
    const empty = (timeline.data?.messages.length ?? 0) === 0;
    return (
      <div
        data-channel-welcome={openChannel}
        className="mx-4 mt-4 mb-3 max-w-2xl rounded-xl border border-ink-200/80 bg-ink-50 p-4 dark:border-ink-800 dark:bg-ink-950/40"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span aria-hidden="true"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-ink-100 text-ink-700 ring-1 ring-ink-200/90 ring-inset dark:bg-ink-800 dark:text-ink-200 dark:ring-ink-700"
          >
            <ChannelIcon kind={channelKind} className="size-4" />
          </span>
          <span className="min-w-0 truncate text-sm font-semibold">{channelBareName(channelLabel)}</span>
          <span className={`${CHIP} ${TONE.neutral}`}>{visibility.label}</span>
          <div aria-hidden="true" className="pixel-welcome hidden" />
        </div>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-600 dark:text-ink-300">
          {channelKind === "private"
            ? `This is the beginning of ${channelLabel}. Only channel members can read this channel and its Tasks and Docs.`
            : `This is the beginning of ${channelLabel}. Everyone in the workspace can read and join here.`}{" "}
          {empty
            ? "Start the first topic below — follow-ups stay organized in each message's thread."
            : "Post new topics in the main stream, and reply in threads to keep follow-ups focused."}
        </p>
        {guide !== null && (
          <a
            data-pane-link
            href={hashForDoc(guide.doc)}
            className="mt-2.5 flex min-w-0 items-center gap-2 rounded-lg border border-ink-200 bg-white px-3 py-2 text-[13px] no-underline transition-colors hover:border-ink-300 hover:bg-ink-100/70 dark:border-ink-800 dark:bg-ink-900/70 dark:hover:border-ink-700 dark:hover:bg-ink-800/70"
          >
            <span className={REF}>{guide.doc}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-ink-800 dark:text-ink-100">
              Channel guide: {guide.title}
            </span>
            <span className="shrink-0 text-ink-400 tabular-nums">v{guide.version}</span>
          </a>
        )}
      </div>
    );
  }, [isChannel, openChannel, channelKind, channelInfo?.guide, channelLabel, timeline.data?.messages.length]);

  return (
    <>
      {!(asDetail && openThread !== undefined) && <div className={`min-h-0 min-w-0 flex-col overflow-hidden ${sidePaneMainClass(hasRightPane)}`}>
        <div data-channel-chat={channelViews !== undefined || undefined} className="flex min-h-0 min-w-0 flex-1 flex-col bg-white dark:bg-ink-900">
          {!asDetail && <header className={`${HEADER} max-sm:min-h-10 max-sm:flex-nowrap max-sm:py-1 max-sm:gap-x-1.5`}>
            <ReturningBackLink />
            {direct === undefined && !isTask && (isChannel || target.startsWith("#")) && (
              <ChannelIcon kind={channelKind} className="size-4 text-ink-600 sm:size-5 dark:text-ink-300" />
            )}
            {direct === undefined && !isTask && kind === "thread" && (
              <Icon name="thread" className="size-4 text-ink-400 dark:text-ink-500" />
            )}
            <h1 className={`min-w-0 truncate ${PAGE_TITLE}`}>
              {direct !== undefined ? (
                <><span className="max-sm:hidden">{direct.display_name}</span><span className="sm:hidden">{direct.handle}</span></>
              ) : isTask ? (
                target.toUpperCase()
              ) : isChannel || target.startsWith("#") ? (
                <>
                  {displayName}
                  {channelKind === "private" && <span className="sr-only"> (private channel)</span>}
                </>
              ) : (
                displayName
              )}
            </h1>
            {channelViews !== undefined && <ChannelViewSwitch channel={channelViews} current="chat" className="max-sm:hidden" />}
            {isArchived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Archived</span>}
            {between !== undefined && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Read-only</span>}
            {direct !== undefined && <span className="min-w-0 truncate text-sm text-ink-500 max-sm:hidden">@{direct.handle}</span>}
            {agent !== undefined && <AgentTag />}
            {(isDm || isTask || kind === "thread") && <ConversationUsageBadge conversationId={conversationId} />}
            {canOpenChannelDetails && channelInfo?.guide != null && (
              <a
                data-pane-link
                href={hashForDoc(channelInfo.guide.doc)}
                title={channelInfo.guide.title}
                className={`${CHIP} shrink-0 max-sm:hidden ${TONE.neutral} hover:bg-ink-100 dark:hover:bg-ink-800`}
              >
                guide {channelInfo.guide.doc}
              </a>
            )}
            <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 sm:shrink sm:gap-3">
              {isTask && <TaskViewSwitch taskRef={target} view={taskView} onChange={(view) => navigateHash(hashForTaskView(target, view), "push")} />}
              {headerThreadWork !== null && mobileThreadWorkLabel !== undefined && (
                <a
                  href={headerThreadWork.href}
                  data-header-thread-work
                  data-pane-link="thread"
                  aria-label={mobileThreadWorkLabel}
                  title={mobileThreadWorkLabel}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-ink-100 sm:hidden dark:hover:bg-ink-800"
                >
                  <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-0.5">
                    <span className="size-1.5 animate-pulse rounded-full bg-working" />
                    <span className="size-1.5 animate-pulse rounded-full bg-working [animation-delay:200ms]" />
                    <span className="size-1.5 animate-pulse rounded-full bg-working [animation-delay:400ms]" />
                  </span>
                </a>
              )}
              {(channelWorkingText !== undefined || headerThreadWork !== null) && (
                <p
                  className={`${
                    headerThreadWork !== null ? "hidden sm:flex" : "flex"
                  } min-w-0 items-center gap-2 text-xs text-ink-500`}
                >
                  <Working
                    label={
                      channelWorkingText !== undefined && headerThreadWork !== null
                        ? "Agents are working"
                        : channelWorkingText !== undefined
                          ? channelWorkingText
                          : (headerThreadWork?.label ?? "An agent is working")
                    }
                  />
                  <span className="truncate max-sm:hidden">
                    {channelWorkingText}
                    {channelWorkingText !== undefined && headerThreadWork !== null && " · "}
                    {headerThreadWork !== null && (
                      <a
                        data-pane-link="thread"
                        href={headerThreadWork.href}
                        title={headerThreadWork.label}
                        className="font-medium text-ink-600 hover:text-ink-900 hover:underline dark:text-ink-300 dark:hover:text-ink-100"
                      >
                        {headerThreadWork.text}
                      </a>
                    )}
                  </span>
                </p>
              )}
              {headerUnreadThreads !== null && (
                <a
                  href={headerUnreadThreads.href}
                  data-header-unread-threads={headerUnreadThreads.nextSeq}
                  aria-label={headerUnreadThreads.label}
                  title={headerUnreadThreads.label}
                  onClick={
                    threadSidebar === undefined
                      ? undefined
                      : (event) => {
                          if (!isPlainLeftClick(event)) return;
                          event.preventDefault();
                          threadSidebar.openThread(headerUnreadThreads.nextSeq, event.currentTarget);
                        }
                  }
                  className={`${CHIP} shrink-0 gap-1 font-semibold no-underline transition-colors ${
                    headerUnreadThreads.mentioned
                      ? "bg-signal-50/70 text-signal-800 ring-signal-500/20 hover:bg-signal-100 dark:bg-signal-950/50 dark:text-signal-200 dark:ring-signal-400/25 dark:hover:bg-signal-900/60"
                      : "text-signal-700 ring-transparent hover:bg-signal-50 dark:text-signal-300 dark:hover:bg-signal-950/60"
                  }`}
                >
                  <Icon name="thread" className="size-3.5" />
                  {headerUnreadThreads.mentioned && <span aria-hidden="true">@</span>}
                  <span className="tabular-nums max-sm:hidden">{headerUnreadThreads.text}</span>
                  <span className="tabular-nums sm:hidden">
                    {headerUnreadThreads.threadCount === 1
                      ? headerUnreadThreads.text
                      : `${headerUnreadThreads.threadCount} threads`}
                  </span>
                </a>
              )}
              {channelAttention !== null && (
                <span className="shrink-0 text-xs text-ink-500 tabular-nums max-sm:hidden">{channelAttention}</span>
              )}
              {canOpenChannelDetails && openChannel !== undefined && (
                <button
                  type="button"
                  className={`${activeChannelDetails ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0 max-[360px]:px-1.5`}
                  aria-pressed={activeChannelDetails}
                  aria-controls={CHANNEL_DETAILS_ID}
                  onClick={(event) => activeChannelDetails ? close() : show(hashForChannelDetails(openChannel), event.currentTarget)}
                >
                  Details
                </button>
              )}
              {canPinDirect && (
                <button
                  type="button"
                  data-dm-header-pin={direct.id}
                  aria-label={directPinned ? `Unpin @${direct.handle}` : `Pin @${direct.handle}`}
                  title={directPinned ? `Unpin @${direct.handle}` : `Pin @${direct.handle}`}
                  aria-pressed={directPinned}
                  onClick={() => toggleDmPin({ id: direct.id, target: `@${direct.handle}`, kind: "dm" })}
                  className={`${directPinned ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0 max-sm:border-transparent max-sm:bg-transparent max-sm:px-2 max-sm:shadow-none dark:max-sm:border-transparent dark:max-sm:bg-transparent`}
                >
                  <PinIcon
                    pinned={directPinned}
                    className={`size-3.5 ${directPinned ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`}
                  />
                  <span className="max-sm:sr-only">{directPinned ? "Pinned" : "Pin"}</span>
                </button>
              )}
              {(isChannel || isDm || kind === "thread" || (direct && timeline.data && !conversationId)) && (
                <KeepOpenButton address={timeline.data?.conversation ? streamAddress(timeline.data.conversation) : { parent: target }} />
              )}
              {agent !== undefined && (
                <button
                  type="button"
                  className={`${activeAgentDetails ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0`}
                  aria-pressed={activeAgentDetails}
                  aria-controls={AGENT_DETAILS_ID}
                  onClick={(event) => activeAgentDetails ? close() : show(hashForAgentDetails(agent.handle), event.currentTarget)}
                >
                  Details
                </button>
              )}
            </div>
          </header>}
          {!asDetail && channelViews !== undefined && <ChannelViewPhoneRow channel={channelViews} current="chat" />}
          {isTask && <LazyTaskPanelSlot taskRef={target} phone={compactViewport} />}
          {isTask && taskView === "links" && <LazyTaskLinksSlot center={target.toUpperCase()} />}
          {/* Kept while the Map is shown, hidden: back on the conversation, it is where it was. */}
          <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${isTask && taskView !== "conversation" ? "hidden" : ""}`}>
            {nobody ? (
              <p className={PAGE_NOTICE}>Nobody here is called {target}.</p>
            ) : timeline.data !== undefined ? (
              <ThreadSidebarContext value={threadSidebar}><SaveAllowedContext value={between === undefined}>
                <TaskSidebarContext value={isChannel || target.startsWith("#") || asDetail ? onOpenChannelTask : undefined}>
                  <MessageList
                    fullWidth={fullWidth}
                    timeline={timeline.data}
                    title={listTitle}
                    myId={me.id}
                    actors={actors}
                    onLoadEarlier={onLoadEarlier}
                    onLoadToUnread={onLoadToUnread}
                    onSeen={onSeen}
                    threads={threads}
                    welcome={channelWelcome}
                    top={isTask && compactViewport ? <LazyTaskOverviewSlot taskRef={target} /> : undefined}
                    locateRequest={locateRequest}
                    // What a message led to is traced only where the owner is one of those who see it.
                    onDebug={between === undefined ? onDebugStream : undefined}
                    debugMessageId={trace}
                  />
                  <AboveComposer conversationId={timeline.data.conversation?.id} target={addressTarget} readOnly={readOnly} />
                  {between !== undefined ? (
                    <LookOnNotice between={between} />
                  ) : isArchived ? (
                    <ArchivedComposerNotice
                      draftKey={draftKey}
                      legacyDraftKey={
                        isChannel &&
                        channelLabel.startsWith("#") &&
                        openChannels !== undefined &&
                        !openChannels.some((entry) => entry.target === channelLabel)
                          ? channelLabel
                          : undefined
                      }
                      archivedAt={archivedAt}
                      isThread={kind === "thread"}
                    />
                  ) : (
                    <Composer
                      {...composer}
                      fullWidth={fullWidth}
                      ariaLabel={isChannel ? `Message ${channelLabel}` : undefined}
                      target={addressTarget}
                      dmWith={dmTarget?.slice(1)}
                      draftKey={draftKey}
                      draftLabel={isChannel ? channelLabel : undefined}
                      legacyDraftKey={isChannel && openChannel !== undefined ? openChannel : undefined}
                      autoFocus={!hasRightPane && !asDetail}
                      onSend={onSend}
                    />
                  )}
                </TaskSidebarContext>
              </SaveAllowedContext></ThreadSidebarContext>
            ) : timeline.error === null ? (
              <p className={PAGE_NOTICE}>Loading…</p>
            ) : (
              <div className="m-auto flex max-w-full flex-col items-center gap-3 p-4 text-center">
                <p role="alert" className="text-sm break-words text-red-700 dark:text-red-400">
                  {timeline.error instanceof ApiError && timeline.error.code === "CONVERSATION_NOT_FOUND"
                    ? `There is no conversation ${target}, or you cannot see it.`
                    : messageOf(timeline.error)}
                </p>
                <button type="button" className={PRIMARY_BUTTON} onClick={() => void timeline.refetch()}>
                  Try again
                </button>
              </div>
            )}
          </div>
        </div>
      </div>}
      {openThread !== undefined && (
        <ThreadSidebarContext value={threadSidebar}><SaveAllowedContext value={between === undefined}>
          <TaskSidebarContext value={isChannel || target.startsWith("#") || asDetail ? onOpenChannelTask : undefined}>
            <Thread
              key={threadTarget(target, openThread)}
              channel={channelLabel}
              channelId={conversationId}
              channelKind={channelKind}
              isDm={isDm || target.startsWith("@")}
              dmPeer={direct}
              channelNotStarted={timeline.data !== undefined && conversationId === undefined}
              channelArchived={isArchived}
              channelArchivedAt={archivedAt}
              lookOn={between}
              channelError={timeline.error}
              listedThreadTarget={listedThreads.get(openThread)?.target}
              seq={openThread}
              focusReply={focusReply}
              counts={openThreadCounts}
              maximized={maximized}
              hidden={trace !== undefined}
              keepListFocus={asDetail}
              onLocateRoot={asDetail ? undefined : () => void locateMessageInChannel(openThread)}
              onDebug={between === undefined ? inspect : undefined}
              debugMessageId={trace}
              onToggleMaximize={() => setMaximized((now) => !now)}
              onClose={close}
            />
          </TaskSidebarContext>
        </SaveAllowedContext></ThreadSidebarContext>
      )}
      {activeChannelDetails && openChannel !== undefined && (
        <LazyChannelDetailsPaneSlot
          key={openChannel}
          channel={openChannel}
          conversationId={conversationId}
          kind={channelKind}
          channelInfo={channelInfo}
          listedThreads={threadList.data?.threads}
          threadsLoading={threadList.isLoading}
          threadsError={threadList.error}
          timelineMessages={timeline.data?.messages}
          threadInboxBySeq={threadInboxBySeq}
          threadRunsBySeq={threadRunsBySeq}
          maximized={maximized}
          hidden={trace !== undefined}
          onOpenThread={threadSidebar?.openThread}
          onOpenTask={onOpenChannelTask}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={close}
        />
      )}
      {activeAgentDetails && (
        <LazyAgentDetailsPane
          key={agent?.handle ?? target.slice(1)}
          handle={agent?.handle ?? target.slice(1)}
          actor={agent}
          maximized={maximized}
          hidden={trace !== undefined}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={close}
        />
      )}
    </>
  );
}
