import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ActorDto, MessageDto, TaskDto } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { backLabelFor, currentPushedFrom } from "../backTo.ts";
import { resolveThreadAddresses } from "../channels/channelAddress.ts";
import type { CodeFold } from "../messages/CodeBlock.tsx";
import { Markdown, type MarkdownMentionOptions } from "../messages/Markdown.tsx";
import { messageRefFor } from "../messages/messageRef.ts";
import { everyoneMentionOf, mentionedActorsForMessage } from "../messages/pierRefs.ts";
import { ownMessageReceipts } from "../messages/receipts.ts";
import {
  describeThreadRepliesHeading,
  formatThreadComposerPlaceholder,
  resolveEffectiveThreadCounts,
  type ThreadReplyCounts,
} from "../messages/threadSignals.ts";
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
import { threadTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import {
  Avatar,
  ChannelIcon,
  CHIP,
  type ChannelVisibilityKind,
  ICON_BUTTON,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  TONE,
  Working,
  PAGE_NOTICE,
} from "./bits.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { ArchivedComposerNotice, Composer, LookOnNotice } from "./Composer.tsx";
import { KeepOpenButton, useKeepChatIdentity } from "./KeepOpen.tsx";
import { Tip, type MenuAction } from "./kit.tsx";
import { LazyTaskLinksSlot } from "./LazyPanels.tsx";
import { bringIntoView } from "./focusMessage.ts";
import {
  copySelfMentionHandle,
  type LocateMessageRequest,
  MessageList,
  MessageMoreMenu,
  MessageReceiptsDialog,
  OriginTaskChips,
} from "./MessageList.tsx";
import { ConversationUsageBadge, useConversationUsageAction } from "./ConversationUsage.tsx";
import { ReferencesChip, useReferencesAction } from "./References.tsx";
import { messageOf, useActors, useChannels, useCompactViewport, useRuns, useSession, useTimelineTasks } from "./session.ts";
import { SidePane } from "./SidePane.tsx";
import { Wakes } from "./Wakes.tsx";

/** The thread's starting message is a message: its long blocks of code fold, as in the stream (T-321). */
const ROOT_CODE_FOLD: CodeFold = {};

const report = (error: unknown): void => console.error("Updating the thread failed:", error);

function LocateInChannelIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4 shrink-0"
    >
      <path d="M4 6h16M4 18h16M10 12h10M7 9l-3 3 3 3" />
    </svg>
  );
}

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
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                return;
              }
              // On wide screens where the parent conversation is already open on the left, jumping to the root message is more useful than closing the thread.
              if (typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches) {
                event.preventDefault();
                onLocate();
              }
            }
      }
      className={`inline-flex min-w-12 items-center gap-1 text-sm ${LINK}`}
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

/** Where the page keeps how many replies the threads under a channel's messages have. */
export const threadsKey = (channel: string) => ["threads", channel] as const;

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
  /** Hidden while another floating pane (such as a message debug trace) temporarily takes its place. */
  readonly hidden?: boolean;
  /** Activity uses the arrow keys to browse rows without moving focus into the reply box. */
  readonly keepListFocus?: boolean;
  readonly onLocateRoot?: (() => void) | undefined;
  readonly onDebug?: ((message: MessageDto, conversationTarget: string, opener?: HTMLElement | null) => void) | undefined;
  readonly debugMessageId?: string | undefined;
} & (
  | { maximized: boolean; onToggleMaximize(): void; onClose(): void }
  | { maximized?: never; onToggleMaximize?: never; onClose?: never }
);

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
  hidden = false,
  keepListFocus = false,
  onLocateRoot,
  onDebug,
  debugMessageId,
  onToggleMaximize,
  onClose,
}: ThreadProps) {
  const { api, me } = useSession();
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
  });
  const timeline = useQuery({
    queryKey: timelineKey(queryTarget),
    queryFn: () => openTimeline(api, queryTarget),
    enabled: channelId !== undefined,
    staleTime: Infinity,
    gcTime: 0,
  });

  const threadId = timeline.data?.conversation?.id;
  useKeepChatIdentity(channel, channelId, seq, threadId);
  const effectiveArchivedAt = timeline.data?.conversation?.archived_at ?? channelArchivedAt;
  const isArchived = channelArchived || effectiveArchivedAt !== null;
  /** Archived, or looked on at: nothing is written, marked read or woken from here, and it is addressed by id. */
  const readOnly = isArchived || lookOn !== undefined;
  /** The target of the conversation the root message is in, for its reference: the channel's id once read-only. */
  const rootRefTarget = readOnly && channelId !== undefined ? channelId : channel;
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
  const working = runs.filter((run) => run.status !== "idle" && threadId !== undefined && run.conversation?.id === threadId);

  const readAtOpen = timeline.data?.readSeqAtOpen ?? 0;
  const markedSeq = useRef(0);
  const onSeen = useCallback(
    (seen: number): Promise<void> => {
      if (readOnly) return Promise.resolve();
      const before = Math.max(markedSeq.current, readAtOpen);
      if (seen <= before) return Promise.resolve();
      markedSeq.current = seen;
      return api.markRead(addresses.actionTarget, seen).then(
        () => {
          void queries.invalidateQueries({ queryKey: ["inbox"] });
        },
        (error: unknown) => {
          if (markedSeq.current === seen) markedSeq.current = before;
          report(error);
          throw error;
        },
      );
    },
    [api, queries, addresses.actionTarget, readOnly, readAtOpen],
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
      void addSent(api, queries, queryTarget, message, joined).catch(report);
      void queries.invalidateQueries({ queryKey: ["inbox"] });
      void queries.invalidateQueries({ queryKey: threadsKey(addresses.channelAddress) });
    } catch (error) {
      if (error instanceof ApiError && error.code === "CONVERSATION_ARCHIVED") {
        void catchUp(api, queries, queryTarget).catch(report);
      }
      throw error;
    }
  };

  const missing = channelNotStarted || root.data === null;
  const failure = root.error ?? timeline.error ?? (channelId === undefined ? channelError : null);
  const onDebugRoot = useMemo(
    () =>
      onDebug === undefined
        ? undefined
        : (message: MessageDto, opener?: HTMLElement | null): void => onDebug(message, channel, opener),
    [onDebug, channel],
  );
  const onDebugReply = useMemo(
    () =>
      onDebug === undefined
        ? undefined
        : (message: MessageDto, opener?: HTMLElement | null): void => onDebug(message, addresses.actionTarget, opener),
    [onDebug, addresses.actionTarget],
  );
  const rootMessages = useMemo(
    () => (root.data === undefined || root.data === null ? [] : [root.data]),
    [root.data],
  );
  const { tasksByOrigin: rootTasksByOrigin } = useTimelineTasks(rootMessages);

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
  // The thread's Links (T-591), in place of its replies, which stay mounted with the draft and where the list was.
  const [showLinks, setShowLinks] = useState(false);
  const mayLink = channelId !== undefined && lookOn === undefined && onClose !== undefined;
  const liveRootMessage = root.data ?? undefined;
  // A phone's header keeps back, where the thread is, More and close; the rest is in More (T-853).
  const phone = useCompactViewport() && onClose !== undefined;
  const rootRef = messageRefFor(rootRefTarget, seq, me.handle);
  const keepAddress =
    channelId && liveRootMessage ? { parent: lookOn ? channelId : channel, parentId: channelId, seq, threadId, between: lookOn } : undefined;
  const refsMore = useReferencesAction(rootRef, phone && lookOn === undefined);
  const usageMore = useConversationUsageAction(threadId, phone);
  const more: MenuAction[] = [];
  if (mayLink && !showLinks) more.push({ label: "Show the Map", onSelect: () => setShowLinks(true) });
  if (refsMore.action) more.push(refsMore.action);
  if (usageMore.action) more.push(usageMore.action);
  if (onLocateRoot !== undefined) more.push({ label: `Show #${seq} in ${channel}`, onSelect: onLocateRoot });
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
      <div>
        <RootMessage
          message={liveRootMessage}
          sender={actors.get(liveRootMessage.sender_id)}
          actors={actors}
          me={me}
          channel={channel}
          rootTarget={rootRefTarget}
          copyThreadHash={addresses.copyThreadHash}
          originTasks={rootTasksByOrigin.get(liveRootMessage.id)}
          debugOpen={debugMessageId === liveRootMessage.id}
          receiptsOpen={rootReceiptsOpen}
          onLocateRoot={onLocateRoot}
          onDebug={onDebugRoot}
          onReceipts={rootHasOwnReceipts ? onOpenRootReceipts : undefined}
        />
        {repliesHeading.kind === "divider" ? (
          <div
            data-thread-replies-divider
            className="flex items-center gap-3 px-4 pt-4 pb-2 text-xs font-semibold text-ink-700 select-none dark:text-ink-300"
          >
            <span className="tabular-nums">{repliesHeading.text}</span>
            <span aria-hidden="true" className="h-px flex-1 bg-ink-200/80 dark:bg-ink-800" />
          </div>
        ) : (
          <p
            data-thread-empty-note
            className="px-4 py-5 text-center text-[13px] text-ink-600 dark:text-ink-400"
          >
            {repliesHeading.text}
          </p>
        )}
      </div>
    );

  const composerPlaceholder = formatThreadComposerPlaceholder(
    seq,
    root.data?.by_server === true ? undefined : root.data?.sender_handle,
  );

  const content = missing ? (
    <p className={PAGE_NOTICE}>{channel} has no message {seq}.</p>
  ) : failure !== null ? (
    <p role="alert" className="m-auto p-4 text-sm break-words text-red-700 dark:text-red-400">
      {messageOf(failure)}
    </p>
  ) : timeline.data === undefined || head === undefined ? (
    <p className={PAGE_NOTICE}>Loading…</p>
  ) : (
    <>
      <MessageList
        fullWidth
        timeline={timeline.data}
        title={addresses.actionTarget}
        myId={me.id}
        actors={actors}
        onLoadEarlier={onLoadEarlier}
        onLoadToUnread={onLoadToUnread}
        onSeen={onSeen}
        enclosingThreadHash={addresses.copyThreadHash}
        locateRequest={locateRequest}
        head={head}
        onDebug={onDebugReply}
        debugMessageId={debugMessageId}
      />
      {timeline.data.conversation !== undefined && !readOnly && <Wakes target={addresses.actionTarget} />}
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
  if (!onClose) return content;
  const listedFrom = currentPushedFrom();

  return (
    <SidePane
      ariaLabel={`Thread under message ${seq} of ${channel}`}
      title="Thread"
      subtitle={
        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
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
          <ReferencesChip refText={rootRef} compact enabled={lookOn === undefined && !phone} />
          <ConversationUsageBadge conversationId={phone ? undefined : threadId} />
          {isArchived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Archived</span>}
          {lookOn !== undefined && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>Read-only</span>}
        </span>
      }
      headerExtra={
        <>
          {working.length > 0 && (
            <p className="mr-1 flex items-center gap-1.5 text-xs text-ink-500">
              <Working label="An agent is working in this thread" />
              <span className="hidden sm:inline">{working.map((run) => `@${run.agent_handle}`).join(", ")}</span>
            </p>
          )}
          {mayLink && (!phone || showLinks) && (
            <button
              type="button"
              aria-pressed={showLinks}
              data-thread-links
              title={showLinks ? "Back to the replies" : "How Tasks flow through this thread"}
              onClick={() => setShowLinks((now) => !now)}
              className={`mr-1 ${showLinks ? PRESSED_BUTTON : OUTLINE_BUTTON}`}
            >
              Map
            </button>
          )}
          {!phone && keepAddress && <KeepOpenButton compact address={keepAddress} />}
          {!phone && onLocateRoot !== undefined && (
            <Tip label={`Show #${seq} in ${channel}`}>
              <button
                type="button"
                data-thread-locate-root={seq}
                aria-label={`Show #${seq} in ${channel}`}
                onClick={onLocateRoot}
                className={ICON_BUTTON}
              >
                <LocateInChannelIcon />
              </button>
            </Tip>
          )}
        </>
      }
      more={phone ? more : undefined}
      backHref={addresses.backHash}
      backLabel={listedFrom !== undefined ? backLabelFor(listedFrom) : `Back to ${channel}`}
      maximized={maximized}
      maximizeLabel="Maximize thread"
      restoreLabel="Restore thread width"
      closeLabel="Close the thread"
      hidden={hidden}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      {refsMore.dialog}
      {usageMore.dialog}
      {showLinks && mayLink && <LazyTaskLinksSlot center={`${channelId}:${seq}`} name={`the thread under message ${seq} of ${channel}`} mentionsOf={rootRef} />}
      <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${showLinks && mayLink ? "hidden" : ""}`}>{content}</div>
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
  debugOpen,
  receiptsOpen,
  onLocateRoot,
  onDebug,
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
  readonly debugOpen: boolean;
  readonly receiptsOpen: boolean;
  readonly onLocateRoot: (() => void) | undefined;
  readonly onDebug: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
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
      className={`group flex gap-2.5 border-b border-ink-200/80 px-3 py-4 sm:gap-3 sm:px-4 dark:border-ink-800 ${
        debugOpen ? "bg-signal-50/85 dark:bg-signal-950/35" : "bg-white dark:bg-ink-950/60"
      }`}
    >
      <Avatar handle={message.sender_handle} agent={agent} seed={sender?.avatar_seed} />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="min-w-0 text-[15px] leading-5 font-semibold break-words">{sender?.display_name ?? message.sender_handle}</span>
          {agent && <span className="sr-only">Agent</span>}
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
        <div className="message-prose mt-1">
          <Markdown chat text={message.content} mentions={markdownMentions} codeFold={ROOT_CODE_FOLD} />
        </div>
        {originTasks !== undefined && originTasks.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <OriginTaskChips tasks={originTasks} myHandle={me.handle} />
          </div>
        )}
      </div>
      <MessageMoreMenu
        message={message}
        selected={debugOpen || receiptsOpen}
        onDebug={onDebug}
        onReceipts={onReceipts}
        copyText={message.content}
        copyLink={copyThreadHash !== undefined ? { hash: copyThreadHash, label: "Copy thread link" } : undefined}
        refTarget={rootTarget}
      />
    </div>
  );
}
