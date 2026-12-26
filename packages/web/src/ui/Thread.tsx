import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ActorDto, InboxResponse, MessageDto, TaskDto } from "@pier/shared/protocol";
import {
  ALERT,
  ChannelIcon,
  CHIP,
  type ChannelVisibilityKind,
  Icon,
  ICON_BUTTON,
  LINK,
  MESSAGE_ROW,
  TONE,
  Working,
  PAGE_NOTICE,
} from "@pier/design/bits";
import { PierMark } from "@pier/design/brand";
import { Tip, type MenuAction } from "@pier/design/kit";

import { ApiError } from "../api/client.ts";
import { fingerTriggerTitle } from "../agents/fingerCard.ts";
import { backLabelFor, currentPushedFrom } from "../backTo.ts";
import { resolveThreadAddresses } from "../channels/channelAddress.ts";
import type { CodeFold } from "../messages/CodeBlock.tsx";
import { Markdown, type MarkdownMentionOptions } from "../messages/Markdown.tsx";
import { recordDeletedThread, syncDeletedThread } from "../messages/threadDeletion.ts";
import { messageRefFor } from "../messages/messageRef.ts";
import { everyoneMentionOf, mentionedActorsForMessage } from "../messages/pierRefs.ts";
import { ownMessageReceipts } from "../messages/receipts.ts";
import { isUnreadThread, readThroughStep, unreadThreadQueue, unreadThreadsEverywhere } from "../messages/unreadThreadQueue.ts";
import {
  canDeleteThread,
  describeThreadRepliesHeading,
  formatThreadComposerPlaceholder,
  resolveEffectiveThreadCounts,
  type ThreadReplyCounts,
} from "../messages/threadSignals.ts";
import type { Timeline } from "../messages/timeline.ts";
import {
  addSent,
  catchUp,
  loadEarlier,
  loadEarlierToUnread,
  openThreadRoot,
  openTimeline,
  threadRootKey,
  timelineKey,
} from "../messages/timelineStore.ts";
import { withMessage } from "../routeHash.ts";
import { isPlainLeftClick, navigateHash, threadTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { LIVE_QUERY_STALE_TIME, patchQueryData, queryPrefix } from "../sync/queryRefresh.ts";
import { threadsKey } from "./useThreadPreviews.ts";
import { Avatar } from "./Avatar.tsx";
import { ImageSizesContext } from "./Attachments.tsx";
import { AboveComposer } from "./AboveComposer.tsx";
import { MemberFingerPopover } from "./MemberFingerCard.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { ArchivedComposerNotice, Composer, LookOnNotice } from "./Composer.tsx";
import { bringIntoView } from "./focusMessage.ts";
import {
  copySelfMentionHandle,
  type LocateMessageRequest,
  MessageList,
  MessageMoreMenu,
  MessageReceiptsDialog,
} from "./MessageList.tsx";
import { ConversationUsageBadge, useConversationUsageAction } from "./ConversationUsage.tsx";
import { DocChangeLines } from "./DocChangeLines.tsx";
import { ReferencesChip, useReferencesAction } from "./References.tsx";
import { messageOf, useActors, useChannels, useCompactViewport, useRuns, useSession, useThreadInbox, useTimelineTasks } from "./session.ts";
import { widePaneLayout } from "./PaneContext.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { ShortTaskLines } from "./ShortTaskLines.tsx";
import { SidePane } from "./SidePane.tsx";
import { NextUnreadThread, useOpenedFromThreads } from "./UnreadThreads.tsx";

/** The thread's starting message is a message: its long blocks of code fold, as in the stream (T-321). */
const ROOT_CODE_FOLD: CodeFold = {};

const DeleteThreadDialog = createLazyComponent(async () => (await import("./DeleteThreadDialog.tsx")).DeleteThreadDialog);

const report = (error: unknown): void => console.error("Updating the thread failed:", error);

function ThreadParentSubtitle({
  channel,
  kind,
  isDm,
  lookOn,
  dmPeer,
  backHref,
  onLocate,
}: {
  readonly channel: string;
  readonly kind: ChannelVisibilityKind;
  readonly isDm: boolean;
  /** Another two's direct conversation the owner looks on at: `channel` names the two, and no one is the peer. */
  readonly lookOn: boolean;
  readonly dmPeer?: ActorDto | undefined;
  readonly backHref: string;
  readonly onLocate?: (() => void) | undefined;
}) {
  const peerHandle = dmPeer?.handle ?? (channel.startsWith("@") ? channel.slice(1) : channel);
  return (
    <a
      href={backHref}
      onClick={
        onLocate === undefined
          ? undefined
          : (event) => {
              // Only locate in a visible parent conversation. On a narrow screen, follow the link back.
              if (isPlainLeftClick(event) && widePaneLayout()) {
                event.preventDefault();
                onLocate();
              }
            }
      }
      className={`inline-flex min-w-0 items-center gap-1 text-sm ${LINK}`}
    >
      {lookOn ? (
        <span className="truncate">{channel}</span>
      ) : isDm ? (
        <>
          <Avatar handle={peerHandle} agent={dmPeer?.kind === "agent"} size="icon-sm" seed={dmPeer?.avatar_seed} />
          <span className="truncate">{channel}</span>
          {dmPeer?.kind === "agent" && <span className="sr-only"> (agent)</span>}
        </>
      ) : (
        <>
          <ChannelIcon kind={kind} className="size-3.5 text-ink-400 dark:text-ink-500" />
          <span className="truncate">{channelBareName(channel)}</span>
          {kind === "private" && <span className="sr-only"> (private channel)</span>}
        </>
      )}
    </a>
  );
}

export type ThreadProps = {
  /** Display parent conversation target the thread is in, such as `#general` or `@keel`. */
  readonly channel: string;
  /** Immutable parent conversation id once loaded, used to pin reads, sends, attachments, and drafts to the original parent. */
  readonly channelId?: string | undefined;
  readonly channelKind?: ChannelVisibilityKind | undefined;
  /** True when the parent conversation is a direct message rather than a channel. */
  readonly isDm?: boolean | undefined;
  /** The other participant when `isDm` is true. */
  readonly dmPeer?: ActorDto | undefined;
  /** True when the parent DM has loaded with no messages yet (`NOT_STARTED`), so no root message can exist. */
  readonly channelNotStarted?: boolean | undefined;
  readonly channelArchived?: boolean | undefined;
  readonly channelArchivedAt?: string | null | undefined;
  /**
   * The two of the direct conversation the thread is under, when it is another two's the owner looks on at
   * (T-235): the thread is then read-only. Taken from the parent, as a thread with no reply yet has nothing of its own.
   */
  readonly lookOn?: readonly [string, string] | undefined;
  readonly channelError?: unknown;
  /** Immutable target returned by `/threads` for this thread, if already created. */
  readonly listedThreadTarget?: string | undefined;
  /** The `conv_seq` of the message the thread is under. */
  readonly seq: number;
  /** A reply to bring into view (`?m=<seq>`, T-212). */
  readonly focusReply?: number | undefined;
  /** Known reply counts from the channel's `/threads` summary, if loaded. */
  readonly counts?: ThreadReplyCounts | undefined;
  /** Activity uses the arrow keys to browse rows without moving focus into the reply box. */
  readonly keepListFocus?: boolean;
  readonly onLocateRoot?: (() => void) | undefined;
  readonly maximized: boolean;
  onToggleMaximize(): void;
  onClose(): void;
};

/**
 * The replies under one message of a channel, and the box to reply in, opened
 * as a floating overlay above the channel (and covering it on narrow windows).
 * The thread exists from its first reply. Mount it with the thread's target as its key.
 */
export function Thread({
  channel,
  channelId,
  channelKind = "channel",
  isDm = false,
  dmPeer,
  channelNotStarted = false,
  channelArchived = false,
  channelArchivedAt = null,
  lookOn,
  channelError = null,
  listedThreadTarget,
  seq,
  focusReply,
  counts,
  maximized,
  keepListFocus = false,
  onLocateRoot,
  onToggleMaximize,
  onClose,
}: ThreadProps) {
  const { api, me, refreshAfterMutation } = useSession();
  const queries = useQueryClient();
  const actorList = useActors().data?.actors;
  const actors = useMemo(() => new Map(actorList?.map((actor) => [actor.id, actor])), [actorList]);
  const runs = useRuns().data?.runs ?? [];
  const openChannels = useChannels().data?.channels;
  const canShowArchivedLegacyDraft =
    !isDm && openChannels !== undefined && !openChannels.some((entry) => entry.target === channel);
  const legacyThreadDraftKey = channel.startsWith("#") || channel.startsWith("@") ? threadTarget(channel, seq) : undefined;
  const queryTarget = channelId !== undefined ? `${channelId}:${seq}` : `${channel}:${seq}`;

  const rootChannelTarget = channelId ?? channel;
  const root = useQuery({
    queryKey: threadRootKey(rootChannelTarget, seq),
    queryFn: () => openThreadRoot(api, queries, rootChannelTarget, seq),
    enabled: channelId !== undefined,
    staleTime: LIVE_QUERY_STALE_TIME,
  });
  const timeline = useQuery({
    queryKey: timelineKey(queryTarget),
    queryFn: () => openTimeline(api, queryTarget),
    enabled: channelId !== undefined,
    staleTime: Infinity,
    gcTime: 0,
  });

  const threadId = timeline.data?.conversation?.id;
  const effectiveArchivedAt = timeline.data?.conversation?.archived_at ?? channelArchivedAt;
  const isArchived = channelArchived || effectiveArchivedAt !== null;
  /** Archived, or looked on at: nothing is written, marked read or woken from here, and it is addressed by id. */
  const readOnly = isArchived || lookOn !== undefined;
  /** The target of the conversation the root message is in, for its reference: the channel's id once read-only. */
  const rootRefTarget = readOnly && channelId !== undefined ? channelId : channel;
  // T-1193: a thread opened unread offers the next unread one at its foot once it is read. Whether it was unread is
  // settled once, as its messages arrive and before any is seen; whether it still is follows the thread inbox, which
  // drops it once its newest is seen. Nothing is offered while `channel` is still the parent's id (an immutable link).
  const threadInbox = useThreadInbox().data?.entries;
  const [openedUnread, setOpenedUnread] = useState<boolean | undefined>(undefined);
  const unreadNow = isUnreadThread(threadInbox, threadId);
  if (openedUnread === undefined && unreadNow !== undefined) setOpenedUnread(unreadNow);
  const named = channel.startsWith("#") || channel.startsWith("@");
  // Opened from the Threads page, it offers the next unread thread anywhere, in that page's order (T-1213).
  const fromThreads = useOpenedFromThreads();
  const readThrough = useMemo(
    () =>
      readOnly || !named
        ? undefined
        : readThroughStep(
            fromThreads ? unreadThreadsEverywhere(threadInbox, threadTarget(channel, seq)) : unreadThreadQueue(threadInbox, channel, seq),
            { wasUnread: openedUnread === true, isUnread: unreadNow },
          ),
    [readOnly, named, fromThreads, threadInbox, channel, seq, openedUnread, unreadNow],
  );
  const addresses = useMemo(
    () =>
      resolveThreadAddresses({
        channel,
        seq,
        channelId,
        threadId,
        listedThreadTarget,
        isArchived: readOnly,
        isDm,
      }),
    [channel, seq, channelId, threadId, listedThreadTarget, readOnly, isDm],
  );
  // A direct link or a refresh after a missed notification may find the deletion before the parent does.
  // Only the mounted thread navigates. A late DELETE response never dismisses a different pane.
  const deleted = root.data?.thread_deleted ? root.data : undefined;
  useEffect(() => {
    if (deleted === undefined || deleted.conversation_id !== channelId) return;
    recordDeletedThread(api, queries, deleted);
    navigateHash(withMessage(addresses.backHash, seq), "replace");
  }, [api, queries, deleted, channelId, addresses.backHash, seq]);

  const working = runs.filter((run) => run.status !== "idle" && threadId !== undefined && run.conversation?.id === threadId);

  const readAtOpen = timeline.data?.readSeqAtOpen ?? 0;
  const latestLoadedSeq = timeline.data?.messages.at(-1)?.conv_seq;
  const markedSeq = useRef(0);
  const onSeen = useCallback(
    (seen: number): Promise<void> => {
      if (readOnly) return Promise.resolve();
      const before = Math.max(markedSeq.current, readAtOpen);
      if (seen <= before) return Promise.resolve();
      markedSeq.current = seen;
      return api.markRead(addresses.actionTarget, seen).then(
        ({ last_read_seq }) => {
          const latest = queries.getQueryData<Timeline>(timelineKey(queryTarget))?.messages.at(-1)?.conv_seq ?? latestLoadedSeq;
          if (threadId !== undefined && latest !== undefined && last_read_seq >= latest) {
            patchQueryData<InboxResponse>(queries, ["inbox", "threads"], (current) => {
              if (current === undefined || !current.entries.some((entry) => entry.conversation.id === threadId)) return current;
              return { ...current, entries: current.entries.filter((entry) => entry.conversation.id !== threadId) };
            });
          }
          void refreshAfterMutation(queryPrefix("inbox"));
        },
        (error: unknown) => {
          if (markedSeq.current === seen) markedSeq.current = before;
          report(error);
          throw error;
        },
      );
    },
    [api, queries, queryTarget, threadId, latestLoadedSeq, refreshAfterMutation, addresses.actionTarget, readOnly, readAtOpen],
  );

  // `?m=<seq>` (T-212): once the replies are loaded, bring that one into view.
  const [locateRequest, setLocateRequest] = useState<LocateMessageRequest | undefined>(undefined);
  const locateNonceRef = useRef(0);
  const focusedRef = useRef<number | undefined>(undefined);
  const repliesLoaded = timeline.data !== undefined;
  useEffect(() => {
    if (focusReply === undefined) {
      focusedRef.current = undefined;
      return;
    }
    if (!repliesLoaded || focusedRef.current === focusReply) return;
    focusedRef.current = focusReply;
    void bringIntoView(api, queries, queryTarget, focusReply).then((found) => {
      if (found === undefined) return;
      locateNonceRef.current += 1;
      setLocateRequest({ seq: found, nonce: locateNonceRef.current });
    }, report);
  }, [api, queries, queryTarget, focusReply, repliesLoaded]);

  const onLoadEarlier = useCallback(() => loadEarlier(api, queries, queryTarget), [api, queries, queryTarget]);
  const onLoadToUnread = useCallback(() => loadEarlierToUnread(api, queries, queryTarget), [api, queries, queryTarget]);
  const onSend = async (content: string, idempotencyKey: string): Promise<void> => {
    try {
      const { message, joined } = await api.send(addresses.actionTarget, content, idempotencyKey);
      void addSent(api, queries, queryTarget, message, joined, { refresh: refreshAfterMutation }).catch(report);
      void refreshAfterMutation(queryPrefix("inbox"), { queryKey: threadsKey(addresses.channelAddress) });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && channelId !== undefined) {
        await syncDeletedThread(api, queries, channelId, seq).catch(report);
      }
      if (error instanceof ApiError && error.code === "CONVERSATION_ARCHIVED") {
        void catchUp(api, queries, queryTarget).catch(report);
      }
      throw error;
    }
  };

  const missing = channelNotStarted || root.data === null;
  const failure = root.error ?? timeline.error ?? (channelId === undefined ? channelError : null);
  const rootMessages = useMemo(
    () => (root.data === undefined || root.data === null ? [] : [root.data]),
    [root.data],
  );
  const { tasksByOrigin: rootTasksByOrigin, tasksFresh } = useTimelineTasks(rootMessages);

  const effectiveCounts = useMemo<ThreadReplyCounts>(
    () =>
      resolveEffectiveThreadCounts({
        channelCounts: counts,
        rootMessage: root.data,
        loadedReplies: timeline.data?.messages ?? [],
      }),
    [counts, root.data, timeline.data?.messages],
  );

  const repliesHeading = useMemo(() => describeThreadRepliesHeading(effectiveCounts), [effectiveCounts]);

  const rootReceiptsOpenerRef = useRef<HTMLElement | null>(null);
  const [rootReceiptsOpen, setRootReceiptsOpen] = useState(false);
  const liveRootMessage = root.data ?? undefined;
  // A phone's header keeps back, where the thread is, More and close; the rest is in More (T-853).
  const phone = useCompactViewport();
  const rootRef = messageRefFor(rootRefTarget, seq, me.handle);
  const refsMore = useReferencesAction(rootRef, phone && lookOn === undefined);
  const usageMore = useConversationUsageAction(threadId, phone);
  const more: MenuAction[] = [];
  if (refsMore.action) more.push(refsMore.action);
  if (usageMore.action) more.push(usageMore.action);
  if (phone && onLocateRoot !== undefined) more.push({ label: `Show #${seq} in ${channel}`, onSelect: onLocateRoot });
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const [confirmId, setConfirmId] = useState<string>();
  const allowed = canDeleteThread(me, threadId, readOnly) && channelId !== undefined && liveRootMessage !== undefined && !deleted;
  if (allowed) more.push({
    label: "Delete thread", danger: true, handsOffFocus: true, onSelect: () => setConfirmId(threadId),
  });
  const rootHasOwnReceipts = liveRootMessage !== undefined && ownMessageReceipts(liveRootMessage, me.id) !== undefined;
  const onOpenRootReceipts = useCallback((_message: MessageDto, opener?: HTMLElement | null): void => {
    rootReceiptsOpenerRef.current = opener ?? null;
    setRootReceiptsOpen(true);
  }, []);
  const onCloseRootReceipts = useCallback((): void => {
    setRootReceiptsOpen(false);
  }, []);

  const head =
    liveRootMessage === undefined ? undefined : (
      <>
        <RootMessage
          message={liveRootMessage}
          sender={actors.get(liveRootMessage.sender_id)}
          actors={actors}
          me={me}
          channel={channel}
          rootTarget={rootRefTarget}
          copyThreadHash={addresses.copyThreadHash}
          originTasks={rootTasksByOrigin.get(liveRootMessage.id)}
          tasksFresh={tasksFresh}
          receiptsOpen={rootReceiptsOpen}
          onLocateRoot={onLocateRoot}
          onReceipts={rootHasOwnReceipts ? onOpenRootReceipts : undefined}
        />
        {repliesHeading.kind === "divider" ? (
          <div
            data-thread-replies-divider
            className="flex items-center gap-3 px-4 pt-4 pb-2 text-xs font-semibold text-ink-700 select-none dark:text-ink-300"
          >
            <span className="tabular-nums">{repliesHeading.text}</span>
          </div>
        ) : (
          <p
            data-thread-empty-note
            className="px-4 py-5 text-center text-[13px] text-ink-600 dark:text-ink-400"
          >
            {repliesHeading.text}
          </p>
        )}
      </>
    );

  const composerPlaceholder = formatThreadComposerPlaceholder(
    seq,
    root.data?.by_server === true ? undefined : root.data?.sender_handle,
  );

  const content = missing ? (
    <p className={PAGE_NOTICE}>{channel} has no message {seq}.</p>
  ) : failure !== null ? (
    <p role="alert" className={`m-auto p-4 ${ALERT}`}>
      {messageOf(failure)}
    </p>
  ) : timeline.data === undefined || head === undefined ? (
    <p className={PAGE_NOTICE}>Loading…</p>
  ) : (
    <>
      <MessageList
        fullWidth
        timeline={timeline.data}
        taskHome={isDm || readOnly ? undefined : openChannels?.find((entry) => entry.id === channelId)}
        title={addresses.actionTarget}
        myId={me.id}
        actors={actors}
        onLoadEarlier={onLoadEarlier}
        onLoadToUnread={onLoadToUnread}
        onSeen={onSeen}
        enclosingThreadHash={addresses.copyThreadHash}
        locateRequest={locateRequest}
        head={<ImageSizesContext value={liveRootMessage?.image_sizes}>{head}</ImageSizesContext>}
      />
      <NextUnreadThread parent={fromThreads ? undefined : channel} step={readThrough} />
      <AboveComposer conversationId={threadId} target={addresses.actionTarget} readOnly={readOnly} />
      {lookOn !== undefined ? (
        <LookOnNotice between={lookOn} />
      ) : isArchived ? (
        <ArchivedComposerNotice
          draftKey={addresses.draftKey}
          legacyDraftKey={canShowArchivedLegacyDraft ? legacyThreadDraftKey : undefined}
          archivedAt={effectiveArchivedAt}
          isThread
        />
      ) : isDm ? (
        /* A direct conversation has no threads (T-669): one kept from before is read, and its unread cleared, but not written to. */
        <ArchivedComposerNotice draftKey={addresses.draftKey} legacyDraftKey={legacyThreadDraftKey} isThread directParent={channel} />
      ) : (
        /* Files go to the channel: a thread is seen by exactly those who see it, and may not exist before this reply. */
        <Composer
          fullWidth
          autoFocus={!keepListFocus}
          placeholder={composerPlaceholder}
          hint={`Reply in ${threadTarget(channel, seq)}`}
          action="Reply"
          ariaLabel="Reply…"
          target={addresses.channelAddress}
          sendTarget={addresses.actionTarget}
          draftKey={addresses.draftKey}
          draftLabel={threadTarget(channel, seq)}
          legacyDraftKey={legacyThreadDraftKey}
          onSend={onSend}
        />
      )}
      <MessageReceiptsDialog
        message={rootReceiptsOpen ? liveRootMessage : undefined}
        myId={me.id}
        actors={actors}
        openerRef={rootReceiptsOpenerRef}
        onClose={onCloseRootReceipts}
      />
    </>
  );
  if (deleted) return null;
  const listedFrom = currentPushedFrom();

  return (
    <SidePane
      ariaLabel={`Thread under message ${seq} of ${channel}`}
      title="Thread"
      titleQuiet={!maximized}
      subtitle={
        <>
          <span className="flex min-w-0 flex-1 items-center gap-0.5 sm:min-w-20">
            <ThreadParentSubtitle
              channel={channel}
              kind={channelKind}
              isDm={isDm}
              lookOn={lookOn !== undefined}
              dmPeer={dmPeer}
              backHref={addresses.backHash}
              onLocate={onLocateRoot}
            />
            <span aria-hidden="true" className="shrink-0 text-xs text-ink-300 dark:text-ink-600">
              ·
            </span>
            <span className="shrink-0 font-mono text-xs font-medium text-ink-500 tabular-nums dark:text-ink-400">
              #{seq}
            </span>
          </span>
          <ReferencesChip refText={rootRef} variant="toolbar" enabled={lookOn === undefined && !phone} />
          <ConversationUsageBadge conversationId={phone ? undefined : threadId} />
          {isArchived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Archived</span>}
          {lookOn !== undefined && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Read-only</span>}
        </>
      }
      headerExtra={
        <>
          {working.length > 0 && (
            <p className="mr-1 flex items-center gap-1.5 text-xs text-ink-500">
              <Working label="An agent is working in this thread" />
              <span className={maximized ? "hidden sm:inline" : "sr-only"}>{working.map((run) => `@${run.agent_handle}`).join(", ")}</span>
            </p>
          )}
          {/* Beside the channel its name in the header does the same. */}
          {!phone && onLocateRoot !== undefined && (
            <Tip label={`Show #${seq} in ${channel}`}>
              <button
                type="button"
                data-thread-locate-root={seq}
                aria-label={`Show #${seq} in ${channel}`}
                onClick={onLocateRoot}
                className={`${ICON_BUTTON} ${maximized ? "" : "lg:hidden"}`}
              >
                <Icon name="locate" />
              </button>
            </Tip>
          )}
        </>
      }
      more={more}
      moreTrigger={moreTrigger}
      backHref={addresses.backHash}
      backLabel={listedFrom !== undefined ? backLabelFor(listedFrom) : `Back to ${channel}`}
      maximized={maximized}
      maximizeLabel="Maximize thread"
      restoreLabel="Restore thread width"
      closeLabel="Close the thread"
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      {allowed && confirmId === threadId && (
        <LazySlot resetKey={confirmId} label="the deletion dialog" compact>
          <DeleteThreadDialog
            id={confirmId}
            parent={channelId}
            seq={seq}
            label={threadTarget(channel, seq)}
            replies={effectiveCounts.chatReplies}
            opener={moreTrigger}
            onClose={() => setConfirmId(undefined)}
          />
        </LazySlot>
      )}
      {refsMore.dialog}
      {usageMore.dialog}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{content}</div>
    </SidePane>
  );
}

/** The message a thread is under, elevated as a topic card at its top. */
function RootMessage({
  message,
  sender,
  actors,
  me,
  channel,
  rootTarget,
  copyThreadHash,
  originTasks,
  tasksFresh,
  receiptsOpen,
  onLocateRoot,
  onReceipts,
}: {
  readonly message: MessageDto;
  readonly sender: ActorDto | undefined;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly me: Pick<ActorDto, "id" | "handle">;
  readonly channel: string;
  /** The target of the conversation the root message is in, for its reference: the channel's id once archived. */
  readonly rootTarget: string;
  readonly copyThreadHash: string | undefined;
  readonly originTasks: readonly TaskDto[] | undefined;
  readonly tasksFresh: boolean;
  readonly receiptsOpen: boolean;
  readonly onLocateRoot: (() => void) | undefined;
  readonly onReceipts: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
}) {
  const agent = sender?.kind === "agent";
  const mentionedActors = useMemo(
    () => mentionedActorsForMessage(message.mentions, actors, me),
    [message.mentions, actors, me],
  );
  const everyone = useMemo(() => everyoneMentionOf(message, me.id), [message, me.id]);
  const markdownMentions = useMemo<MarkdownMentionOptions | undefined>(
    () =>
      mentionedActors === undefined && everyone === undefined
        ? undefined
        : { actors: mentionedActors ?? new Map(), myHandle: me.handle, onCopySelf: copySelfMentionHandle, everyone },
    [mentionedActors, everyone, me.handle],
  );
  return (
    <div
      data-thread-root-card={message.conv_seq}
      className={`group ${MESSAGE_ROW.row} px-3 pt-4 sm:px-4 @3xl/messages:px-6`}
    >
      {message.by_server ? (
        <span className={MESSAGE_ROW.mark}><PierMark className="size-5" /></span>
      ) : (
        <Avatar handle={message.sender_handle} agent={agent} size="message" seed={sender?.avatar_seed} runtime={sender?.runtime} />
      )}
      <div className={MESSAGE_ROW.words}>
        <p className={MESSAGE_ROW.byline}>
          {message.by_server ? (
            <span className={MESSAGE_ROW.name}>Pier server</span>
          ) : (
            <MemberFingerPopover
              handle={message.sender_handle}
              actor={sender}
              fallbackKind={agent ? "agent" : "human"}
              triggerProps={{
                "data-finger-trigger": message.sender_handle,
                title: fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
                className: `${MESSAGE_ROW.name} cursor-pointer rounded text-left underline-offset-2 outline-focus hover:underline focus-visible:outline-offset-2`,
              }}
            >
              {sender?.display_name ?? message.sender_handle}
            </MemberFingerPopover>
          )}
          {!message.by_server && agent && <span className="sr-only">Agent</span>}
          <MessageTime at={message.created_at} />
          {onLocateRoot !== undefined ? (
            <button
              type="button"
              onClick={onLocateRoot}
              title={`Show #${message.conv_seq} in ${channel}`}
              className="text-xs text-ink-500 tabular-nums transition-colors hover:text-ink-800 hover:underline dark:text-ink-400 dark:hover:text-ink-100"
            >
              #{message.conv_seq} in {channel}
            </button>
          ) : (
            <span className="text-xs break-words text-ink-500 tabular-nums dark:text-ink-400">
              #{message.conv_seq} in {channel}
            </span>
          )}
        </p>
        <div className="message-prose">
          <Markdown chat text={message.content} mentions={markdownMentions} codeFold={ROOT_CODE_FOLD} />
        </div>
        <DocChangeLines changes={message.doc_changes} label="Docs changed for this message" />
        {originTasks !== undefined && originTasks.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <ShortTaskLines tasks={originTasks} tasksFresh={tasksFresh} />
          </div>
        )}
      </div>
      <MessageMoreMenu
        message={message}
        selected={receiptsOpen}
        onReceipts={onReceipts}
        copyText={message.content}
        copyLink={copyThreadHash !== undefined ? { hash: copyThreadHash, label: "Copy thread link" } : undefined}
        refTarget={rootTarget}
      />
    </div>
  );
}
