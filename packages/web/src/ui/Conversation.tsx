import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { taskNumberOf, type InboxEntry, type MessageDto } from "@pier/shared/protocol";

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
  hashForChannelTask,
  hashForDoc,
  hashForTarget,
  hashForTaskView,
  isPlainLeftClick,
  navigateHash,
  threadOf,
  threadTarget,
} from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { composerPlaceholderForTask } from "../tasks/waitingPrompt.ts";
import {
  AgentTag,
  BackLink,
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
} from "./bits.tsx";
import { ArchivedComposerNotice, Composer, LookOnNotice } from "./Composer.tsx";
import { toasts } from "./kit.tsx";
import { useFocusMessage } from "./focusMessage.ts";
import { LazyAgentDetailsPane, LazyChannelDetailsPaneSlot, LazyMessageTracePaneSlot, LazyTaskFlowSlot, LazyTaskOverviewSlot, LazyTaskPaneSlot, LazyTaskPanelSlot } from "./LazyPanels.tsx";
import { AGENT_DETAILS_ID, CHANNEL_DETAILS_ID } from "./LazySlot.tsx";
import { type LocateMessageRequest, MessageList, type ThreadControls } from "./MessageList.tsx";
import type { MessageTraceTarget } from "./MessageTracePane.tsx";
import { messageOf, useActors, useChannels, useCompactViewport, useDmPins, useInbox, useLookOnRefresh, useRuns, useSession, useTask } from "./session.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { TaskSidebarContext, ThreadSidebarContext, type ThreadSidebarHandle } from "./TaskLink.tsx";
import { TaskViewSwitch, type TaskView } from "./TaskViewSwitch.tsx";
import { Thread, threadsKey } from "./Thread.tsx";
import { Wakes } from "./Wakes.tsx";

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
  openTask,
  openDetails = false,
  focusMessage,
  taskView = "conversation",
}: {
  readonly target: string;
  readonly openTask?: string | undefined;
  readonly openDetails?: boolean | undefined;
  /** What a Task's page shows under its overview (T-250). */
  readonly taskView?: TaskView | undefined;
  /** The message to bring into view (`?m=<seq>`): of the thread when `target` names one, else of the conversation. */
  readonly focusMessage?: number | undefined;
}) {
  const thread = threadOf(target);
  const showsDetails = openTask === undefined && openDetails;
  const openThread = openTask === undefined && !showsDetails ? thread?.seq : undefined;
  return (
    <Stream
      target={thread?.channel ?? target}
      openThread={openThread}
      openTask={openTask}
      openDetails={showsDetails}
      focusMessage={openThread === undefined && thread === undefined ? focusMessage : undefined}
      focusReply={openThread === undefined ? undefined : focusMessage}
      taskView={taskView}
    />
  );
}

/** A channel (optionally with a thread, Task, or channel details open beside it), a direct conversation, a Task's or a Doc's conversation. */
function Stream({
  target,
  openThread,
  openTask,
  openDetails,
  focusMessage,
  focusReply,
  taskView,
}: {
  readonly target: string;
  readonly openThread: number | undefined;
  readonly openTask: string | undefined;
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
  // Fetched once, then kept up to date by the event socket; dropped when the conversation is closed,
  // so that opening it again shows afresh what is new.
  const timeline = useQuery({
    queryKey: timelineKey(target),
    queryFn: () => openTimeline(api, target),
    staleTime: Infinity,
    gcTime: 0,
  });
  /** The message or event whose wake timeline is open in the right sidebar. */
  const [debugTarget, setDebugTarget] = useState<MessageTraceTarget | undefined>();
  const rightSlot = `${openThread ?? ""}:${openTask ?? ""}:${openDetails ? "details" : ""}`;
  const [prevRightSlot, setPrevRightSlot] = useState(rightSlot);
  if (rightSlot !== prevRightSlot) {
    setPrevRightSlot(rightSlot);
    if ((openThread !== undefined || openTask !== undefined || openDetails) && debugTarget !== undefined) {
      setDebugTarget(undefined);
    }
  }

  const isTask = taskNumberOf(target) !== undefined;
  const standaloneTask = useTask(target, isTask).data?.task;
  const openChannels = useChannels().data?.channels;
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
    if (standaloneThreadTarget !== undefined) {
      navigateHash(hashForTarget(standaloneThreadTarget), "replace");
    }
  }, [standaloneThreadTarget]);

  const composerPlaceholder = isTask
    ? composerPlaceholderForTask(standaloneTask, me.handle, target.toUpperCase())
    : `Message ${timeline.data?.conversation?.target ?? target}`;
  const direct = dmTarget !== undefined ? actorList?.find((actor) => `@${actor.handle}` === dmTarget) : undefined;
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
  const hasRightPane =
    openThread !== undefined ||
    openTask !== undefined ||
    activeChannelDetails ||
    activeAgentDetails ||
    debugTarget !== undefined;
  /** Expands the floating right pane across 90% of the main workspace width. */
  const [maximized, setMaximized] = useState(false);
  if (!hasRightPane && maximized) setMaximized(false);
  const canOpenChannelDetails =
    !notFoundChannel && !isArchived && openChannel !== undefined && (isChannel || target.startsWith("#"));
  const channelAttention = canOpenChannelDetails ? formatChannelAttentionCounts(channelInfo) : null;
  const channelBackHref = readOnly && conversationId !== undefined ? hashForTarget(conversationId) : hashForTarget(channelLabel);
  const supportsThreads = (isChannel && (openChannel !== undefined || isArchived)) || (isDm && conversationId !== undefined);

  const streamBoxRef = useRef<HTMLDivElement>(null);
  const channelDetailsButtonRef = useRef<HTMLButtonElement>(null);
  const agentDetailsButtonRef = useRef<HTMLButtonElement>(null);
  const threadOpenerRef = useRef<HTMLElement | null>(null);
  const taskOpenerRef = useRef<HTMLElement | null>(null);
  const debugOpenerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<
    | { readonly kind: "thread"; readonly seq: number }
    | { readonly kind: "task"; readonly taskRef: string }
    | { readonly kind: "channel-details" }
    | { readonly kind: "agent-details" }
    | { readonly kind: "debug" }
    | undefined
  >(undefined);

  const threadList = useQuery({
    queryKey: threadsKey(addressTarget),
    queryFn: () => api.threads(addressTarget),
    enabled: supportsThreads,
  });
  const inboxEntries = useInbox().data?.entries;
  const listedThreads = useMemo(
    () => new Map(threadList.data?.threads.map((thread) => [thread.seq, thread])),
    [threadList.data],
  );
  const threadInboxBySeq = useMemo(() => {
    const map = new Map<number, InboxEntry>();
    if (threadParent === undefined || inboxEntries === undefined) return map;
    for (const entry of inboxEntries) {
      if (entry.conversation.kind !== "thread") continue;
      const parsed = threadOf(entry.conversation.target);
      if (parsed?.channel === threadParent) map.set(parsed.seq, entry);
    }
    return map;
  }, [threadParent, inboxEntries]);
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
            debugTarget === undefined ? openThread : undefined,
          )
        : null,
    [threadParent, threadInboxBySeq, openThread, debugTarget],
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
      const isNarrow = typeof window !== "undefined" && !window.matchMedia("(min-width: 1024px)").matches;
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
    [api, queries, target, threadParent, readOnly, conversationId, channelBackHref, maximized],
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
            ...(readOnly
              ? {}
              : {
                  inbox: (seq: number) => threadInboxBySeq.get(seq),
                  working: (seq: number) => threadRunsBySeq.get(seq),
                }),
            open: debugTarget === undefined ? openThread : undefined,
            readOnly,
            href: (seq) => {
              const listed = listedThreads.get(seq);
              const parentMessage = timeline.data?.messages.find((each) => each.conv_seq === seq);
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
              return resolveChannelThreadCopyHref(seq, listed, {
                isArchived: readOnly,
                isDm,
                openChannel: threadParent,
                conversationId,
                hasReplies: (parentMessage?.thread_replies ?? 0) > 0,
              });
            },
            onOpen: (opener) => {
              threadOpenerRef.current = opener;
              setDebugTarget(undefined);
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
      timeline.data?.messages,
      threadInboxBySeq,
      threadRunsBySeq,
      openThread,
      debugTarget,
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

  const onDebugStream = useMemo(
    () =>
      (message: MessageDto, opener?: HTMLElement | null): void => {
        debugOpenerRef.current = opener ?? null;
        setDebugTarget({
          messageId: message.id,
          preview: message,
          conversationHint: { conversationId: message.conversation_id, target: channelLabel },
        });
      },
    [channelLabel],
  );
  const onDebugThread = useMemo(
    () =>
      (message: MessageDto, where: string, opener?: HTMLElement | null): void => {
        debugOpenerRef.current = opener ?? null;
        setDebugTarget({
          messageId: message.id,
          preview: message,
          conversationHint: { conversationId: message.conversation_id, target: where },
        });
      },
    [],
  );

  const onOpenChannelTask = useMemo(
    () =>
      (isChannel || target.startsWith("#")) && openChannel !== undefined
        ? (ref: string, opener?: HTMLElement | null): void => {
            taskOpenerRef.current =
              opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
            setDebugTarget(undefined);
            navigateHash(hashForChannelTask(openChannel, ref), "push");
          }
        : undefined,
    [isChannel, target, openChannel],
  );

  const threadSidebar = useMemo<ThreadSidebarHandle | undefined>(
    () =>
      threadParent !== undefined
        ? {
            channel: threadParent,
            openThread: (seq: number, opener?: HTMLElement | null): void => {
              threadOpenerRef.current =
                opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
              setDebugTarget(undefined);
              navigateHash(hashForTarget(threadTarget(threadParent, seq)), "push");
            },
          }
        : undefined,
    [threadParent],
  );

  const closeAgentDetails = useCallback(() => {
    pendingFocusRef.current = { kind: "agent-details" };
    navigateHash(hashForTarget(dmTarget ?? target), "push");
  }, [dmTarget, target]);

  const closeThread = useCallback(() => {
    if (openThread !== undefined) {
      pendingFocusRef.current = { kind: "thread", seq: openThread };
    }
    navigateHash(channelBackHref, "push");
  }, [openThread, channelBackHref]);

  const closeChannelTask = useCallback(() => {
    if (openTask !== undefined) {
      pendingFocusRef.current = { kind: "task", taskRef: openTask.toUpperCase() };
    }
    navigateHash(channelBackHref, "push");
  }, [openTask, channelBackHref]);

  const closeChannelDetails = useCallback(() => {
    if (openChannel === undefined) return;
    pendingFocusRef.current = { kind: "channel-details" };
    navigateHash(hashForTarget(openChannel), "push");
  }, [openChannel]);

  const closeDebugPane = useCallback(() => {
    pendingFocusRef.current = { kind: "debug" };
    setDebugTarget(undefined);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === undefined) return;
    if (pending.kind === "debug") {
      if (debugTarget !== undefined) return;
      pendingFocusRef.current = undefined;
      if (debugOpenerRef.current?.isConnected === true) {
        debugOpenerRef.current.focus({ preventScroll: true });
      }
      return;
    }
    if (pending.kind === "thread") {
      if (openThread !== undefined) return;
      pendingFocusRef.current = undefined;
      const element =
        threadOpenerRef.current?.isConnected === true
          ? threadOpenerRef.current
          : streamBoxRef.current?.querySelector<HTMLElement>(
              `[data-thread-trigger="${pending.seq}"], [data-seq-anchor="${pending.seq}"]`,
            );
      element?.focus({ preventScroll: true });
      return;
    }
    if (pending.kind === "task") {
      if (openTask !== undefined) return;
      pendingFocusRef.current = undefined;
      const escaped = CSS.escape(pending.taskRef);
      const element =
        taskOpenerRef.current?.isConnected === true
          ? taskOpenerRef.current
          : streamBoxRef.current?.querySelector<HTMLElement>(
              `[data-origin-task="${escaped}"], [data-pier-ref="${escaped}"]`,
            );
      element?.focus({ preventScroll: true });
      return;
    }
    if (pending.kind === "channel-details") {
      if (activeChannelDetails) return;
      pendingFocusRef.current = undefined;
      channelDetailsButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    if (pending.kind === "agent-details") {
      if (activeAgentDetails) return;
      pendingFocusRef.current = undefined;
      agentDetailsButtonRef.current?.focus({ preventScroll: true });
    }
  }, [debugTarget, openThread, openTask, activeChannelDetails, activeAgentDetails, timeline.data]);

  const channelWelcome = useMemo(() => {
    if (!isChannel || openChannel === undefined) return undefined;
    const visibility = channelVisibilityCopy(channelKind);
    const guide = channelInfo?.guide ?? null;
    const empty = (timeline.data?.messages.length ?? 0) === 0;
    return (
      <div
        data-channel-welcome={openChannel}
        className="mx-4 mt-4 mb-3 rounded-xl border border-ink-200/80 bg-white/65 px-4 py-3.5 dark:border-ink-800 dark:bg-ink-950/40"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-ink-100 text-ink-700 ring-1 ring-ink-200/90 ring-inset dark:bg-ink-800 dark:text-ink-200 dark:ring-ink-700"
          >
            <ChannelIcon kind={channelKind} className="size-4" />
          </span>
          <span className="min-w-0 truncate text-sm font-semibold">{channelBareName(channelLabel)}</span>
          <span className={`${CHIP} ${TONE.neutral}`}>{visibility.label}</span>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-ink-600 dark:text-ink-400">
          {channelKind === "private"
            ? `This is the beginning of ${channelLabel}. Only channel members can read this channel and its Tasks and Docs.`
            : `This is the beginning of ${channelLabel}. Everyone in the workspace can read and join here.`}{" "}
          {empty
            ? "Start the first topic below — follow-ups stay organized in each message's thread."
            : "Post new topics in the main stream, and reply in threads to keep follow-ups focused."}
        </p>
        {guide !== null && (
          <a
            href={hashForDoc(guide.doc)}
            className="mt-2.5 flex min-w-0 items-center gap-2 rounded-lg border border-ink-200 bg-ink-50/75 px-3 py-2 text-xs no-underline transition-colors hover:border-ink-300 hover:bg-ink-100/70 dark:border-ink-800 dark:bg-ink-900/70 dark:hover:border-ink-700 dark:hover:bg-ink-800/70"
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
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div ref={streamBoxRef} className={`min-h-0 min-w-0 flex-col overflow-hidden ${sidePaneMainClass(hasRightPane)}`}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className={`${HEADER} max-sm:min-h-10 max-sm:flex-nowrap max-sm:gap-x-1.5 max-sm:px-3 max-sm:py-1`}>
            <BackLink />
            {direct === undefined && !isTask && (isChannel || target.startsWith("#")) && (
              <ChannelIcon kind={channelKind} className="size-4 text-ink-400 dark:text-ink-500" />
            )}
            {direct === undefined && !isTask && kind === "thread" && (
              <Icon name="thread" className="size-4 text-ink-400 dark:text-ink-500" />
            )}
            <h1 className="min-w-0 truncate text-[15px] font-semibold">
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
            {isArchived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Archived</span>}
            {between !== undefined && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Read-only</span>}
            {direct !== undefined && <span className="min-w-0 truncate text-sm text-ink-500 max-sm:hidden">@{direct.handle}</span>}
            {agent !== undefined && <AgentTag />}
            {canOpenChannelDetails && channelInfo?.guide != null && (
              <a
                href={hashForDoc(channelInfo.guide.doc)}
                title={channelInfo.guide.title}
                className={`${CHIP} shrink-0 max-sm:hidden ${TONE.neutral} hover:bg-ink-100 dark:hover:bg-ink-800`}
              >
                guide {channelInfo.guide.doc}
              </a>
            )}
            <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 sm:shrink sm:gap-3">
              {headerThreadWork !== null && mobileThreadWorkLabel !== undefined && (
                <a
                  href={headerThreadWork.href}
                  data-header-thread-work
                  aria-label={mobileThreadWorkLabel}
                  title={mobileThreadWorkLabel}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-ink-100 sm:hidden dark:hover:bg-ink-800"
                >
                  <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-0.5">
                    <span className="size-1.5 animate-pulse rounded-full bg-signal-500" />
                    <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:200ms]" />
                    <span className="size-1.5 animate-pulse rounded-full bg-signal-500 [animation-delay:400ms]" />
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
                      ? "bg-red-50 text-red-700 ring-red-600/25 hover:bg-red-100 dark:bg-red-950/60 dark:text-red-300 dark:ring-red-400/35 dark:hover:bg-red-900/50"
                      : "bg-signal-50 text-signal-700 ring-signal-500/30 hover:bg-signal-100 dark:bg-signal-950/60 dark:text-signal-300 dark:ring-signal-400/35 dark:hover:bg-signal-900/60"
                  }`}
                >
                  {headerUnreadThreads.mentioned ? (
                    <span
                      aria-hidden="true"
                      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-red-600 text-[9.5px] leading-none font-bold text-white"
                    >
                      @
                    </span>
                  ) : (
                    <>
                      <Icon name="thread" className="size-3 text-signal-600 dark:text-signal-400" />
                      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-signal-500" />
                    </>
                  )}
                  <span className="hidden tabular-nums sm:inline">{headerUnreadThreads.text}</span>
                  <span className="tabular-nums sm:hidden">
                    {headerUnreadThreads.threadCount === 1
                      ? `#${headerUnreadThreads.nextSeq} · ${headerUnreadThreads.unreadCount}${headerUnreadThreads.unreadCapped ? "+" : ""}`
                      : `${headerUnreadThreads.threadCount} threads`}
                  </span>
                </a>
              )}
              {channelAttention !== null && (
                <span className="shrink-0 text-xs text-ink-500 tabular-nums max-sm:hidden">{channelAttention}</span>
              )}
              {canOpenChannelDetails && openChannel !== undefined && (
                <button
                  ref={channelDetailsButtonRef}
                  type="button"
                  className={`${activeChannelDetails ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0`}
                  aria-pressed={activeChannelDetails}
                  aria-controls={CHANNEL_DETAILS_ID}
                  onClick={() => {
                    setDebugTarget(undefined);
                    navigateHash(
                      activeChannelDetails ? hashForTarget(openChannel) : hashForChannelDetails(openChannel),
                      "push",
                    );
                  }}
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
                  className={`${directPinned ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0 max-sm:px-2`}
                >
                  <PinIcon
                    pinned={directPinned}
                    className={`size-3.5 ${directPinned ? "text-signal-600 dark:text-signal-400" : "text-ink-400 dark:text-ink-500"}`}
                  />
                  <span className="max-sm:sr-only">{directPinned ? "Pinned" : "Pin"}</span>
                </button>
              )}
              {agent !== undefined && (
                <button
                  ref={agentDetailsButtonRef}
                  type="button"
                  className={`${activeAgentDetails ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0`}
                  aria-pressed={activeAgentDetails}
                  aria-controls={AGENT_DETAILS_ID}
                  onClick={() => {
                    setDebugTarget(undefined);
                    navigateHash(
                      activeAgentDetails ? hashForTarget(`@${agent.handle}`) : hashForAgentDetails(agent.handle),
                      "push",
                    );
                  }}
                >
                  Details
                </button>
              )}
            </div>
          </header>
          {isTask && <LazyTaskPanelSlot taskRef={target} phone={compactViewport} />}
          {isTask && <TaskViewSwitch taskRef={target} view={taskView} onChange={(view) => navigateHash(hashForTaskView(target, view), "push")} />}
          {isTask && taskView === "flow" && <LazyTaskFlowSlot taskRef={target} />}
          {/* Kept while the Flow is shown, hidden: back on the conversation, it is where it was. */}
          <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${isTask && taskView === "flow" ? "hidden" : ""}`}>
            {nobody ? (
              <p className="m-auto px-4 text-center text-sm break-words text-ink-500">Nobody here is called {target}.</p>
            ) : timeline.data !== undefined ? (
              <ThreadSidebarContext value={threadSidebar}>
                <TaskSidebarContext value={onOpenChannelTask}>
                  <MessageList
                    timeline={timeline.data}
                    title={target}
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
                    debugMessageId={debugTarget?.messageId}
                  />
                  {/* A direct conversation exists from its first message: before that, nobody comes back to it. */}
                  {timeline.data.conversation !== undefined && !readOnly && <Wakes target={addressTarget} />}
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
                      placeholder={
                        isChannel ? formatChannelComposerPlaceholder(channelLabel, compactViewport) : composerPlaceholder
                      }
                      ariaLabel={isChannel ? `Message ${channelLabel}` : undefined}
                      target={addressTarget}
                      dmWith={target.startsWith("@") ? target.slice(1) : undefined}
                      draftKey={draftKey}
                      draftLabel={isChannel ? channelLabel : undefined}
                      legacyDraftKey={isChannel && openChannel !== undefined ? openChannel : undefined}
                      autoFocus={!hasRightPane}
                      onSend={onSend}
                    />
                  )}
                </TaskSidebarContext>
              </ThreadSidebarContext>
            ) : timeline.error === null ? (
              <p className="m-auto text-sm text-ink-500">Loading…</p>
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
      </div>
      {openThread !== undefined && (
        <ThreadSidebarContext value={threadSidebar}>
          <TaskSidebarContext value={onOpenChannelTask}>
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
              hidden={debugTarget !== undefined}
              onLocateRoot={() => void locateMessageInChannel(openThread)}
              onDebug={between === undefined ? onDebugThread : undefined}
              debugMessageId={debugTarget?.messageId}
              onToggleMaximize={() => setMaximized((now) => !now)}
              onClose={closeThread}
            />
          </TaskSidebarContext>
        </ThreadSidebarContext>
      )}
      {openTask !== undefined && (
        <LazyTaskPaneSlot
          key={openTask}
          taskRef={openTask}
          backHref={channelBackHref}
          backLabel={`Back to ${channelLabel}`}
          maximized={maximized}
          hidden={debugTarget !== undefined}
          onOpenTask={onOpenChannelTask}
          onDebug={onDebugThread}
          debugMessageId={debugTarget?.messageId}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={closeChannelTask}
        />
      )}
      {activeChannelDetails && openChannel !== undefined && onOpenChannelTask !== undefined && (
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
          hidden={debugTarget !== undefined}
          onOpenThread={threadSidebar?.openThread}
          onOpenTask={onOpenChannelTask}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={closeChannelDetails}
        />
      )}
      {activeAgentDetails && (
        <LazyAgentDetailsPane
          key={agent?.handle ?? target.slice(1)}
          handle={agent?.handle ?? target.slice(1)}
          actor={agent}
          maximized={maximized}
          hidden={debugTarget !== undefined}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={closeAgentDetails}
        />
      )}
      {debugTarget !== undefined && (
        <LazyMessageTracePaneSlot
          key={debugTarget.messageId}
          target={debugTarget}
          maximized={maximized}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={closeDebugPane}
        />
      )}
    </div>
  );
}
