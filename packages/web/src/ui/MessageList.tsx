import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import type { ActorDto, InboxEntry, MessageDto, ReceiptDto, TaskDto } from "@pier/shared/protocol";

import { fingerTriggerTitle } from "../agents/fingerCard.ts";
import { isUnauthenticatedError } from "../api/client.ts";

import {
  buildTimelineItems,
  formatHourMinute,
  MAX_VISIBLE_ORIGIN_TASKS,
  originTaskChips,
  parseJoinEvent,
  type ActivityEntry,
  type ProjectionEntry,
} from "../messages/activity.ts";
import {
  anchoredScrollTop,
  atEnd,
  captureScrollAnchor,
  endInView,
  initialTargetLineTop,
  isShown,
  trackPlace,
  type RowBox,
  type ScrollAnchorSnapshot,
} from "../messages/listEnd.ts";
import { INLINE_REF_TAG, Markdown, type MarkdownMentionOptions } from "../messages/Markdown.tsx";
import { mentionedActorsForMessage } from "../messages/pierRefs.ts";
import { showsLiveStatus } from "../messages/taskCard.ts";
import {
  buildReceiptDetails,
  formatInlineReceiptTitle,
  latestOwnReceiptMessageId,
  ownMessageReceipts,
  summarizeInlineReceipts,
  type InlineReceiptSummary,
} from "../messages/receipts.ts";
import {
  describeThreadLink,
  type ThreadLinkPresentation,
  type ThreadReplyCounts,
  type ThreadWorkingSummary,
} from "../messages/threadSignals.ts";
import {
  canAutoMarkSeen,
  effectiveReadThroughSeq,
  firstNewSeq,
  firstSeq,
  hasEarlierUnread,
  lastOwnChatAfter,
  lastSeq,
  type Timeline,
} from "../messages/timeline.ts";
import { hashForTarget, navigateHash } from "../routes.ts";
import { mayAnswer, mayDecideApproval, statusLabel } from "../tasks/board.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { requestKeyForTask, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import {
  AgentTag,
  Avatar,
  CHIP,
  formatTime,
  Icon,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  TONE,
  Working,
} from "./bits.tsx";
import { type MenuAction, ModalDialog, MoreMenu, reportFailure, Tip, toasts } from "./kit.tsx";
import { MemberFingerPopover } from "./MemberFingerCard.tsx";
import {
  messageOf,
  useCoarsePointer,
  useDisplayTimeZone,
  useInbox,
  usePageVisible,
  useSession,
  useTimelineTasks,
} from "./session.ts";
import { useStayAtEnd } from "./stayAtEnd.ts";
import { TaskLink, TaskSidebarContext } from "./TaskLink.tsx";
import { offeredOptions } from "../tasks/waitingOptions.ts";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";

/** Natural height threshold above which a top-level channel message collapses behind a gradient fade. */
export const LONG_MESSAGE_COLLAPSE_THRESHOLD_PX = 420;
/** Clamped preview height for a collapsed top-level channel message. */
export const LONG_MESSAGE_CLAMP_HEIGHT_PX = 300;
/** Height of the bottom fade mask (`3.5rem`) on a collapsed top-level channel message. */
const LONG_MESSAGE_FADE_PX = 56;

function isInteractiveRowTarget(target: EventTarget | null, row: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest(
    'a, button, input, textarea, select, summary, label, iframe, [role="button"], [role="menuitem"]',
  );
  return hit !== null && hit !== row;
}

/** Threads under the messages of a channel: reply counts, unread signals, active Runs, and how to open one. */
export interface ThreadControls {
  counts(message: MessageDto): ThreadReplyCounts;
  inbox?(seq: number): Pick<InboxEntry, "unread" | "unread_capped" | "mentioned"> | undefined;
  working?(seq: number): ThreadWorkingSummary | undefined;
  /** The `conv_seq` of the message whose thread is open beside the list, if any. */
  readonly open: number | undefined;
  /** When true (archived channel), existing threads remain readable while starting new threads is suppressed. */
  readonly readOnly?: boolean | undefined;
  /** The fragment URL that opens the thread under `seq`, or undefined when none exists in read-only history. */
  href(seq: number): string | undefined;
  /** Optional shareable fragment URL for "Copy thread link" (immutable `<dmId>:<seq>` for DMs); defaults to `href(seq)`. */
  copyHref?(seq: number): string | undefined;
  /** Called when the user clicks a thread link, so another right-hand sidebar yields to the thread. */
  onOpen?(opener: HTMLAnchorElement): void;
}

export type MessageDebugHandler = (message: MessageDto, opener?: HTMLElement | null) => void;

export type MoreMenuVariant = "row" | "toolbar" | "quietTouch" | "touchBar" | "compact";

function copyMessageClipboard(value: string, successTitle: string, failureTitle: string): void {
  if (navigator.clipboard?.writeText === undefined) {
    reportFailure(failureTitle, "Clipboard access is not available in this browser.");
    return;
  }
  void navigator.clipboard.writeText(value).then(
    () => {
      toasts.add({ title: successTitle, timeout: 2500 });
    },
    (failure: unknown) => {
      reportFailure(failureTitle, messageOf(failure));
    },
  );
}

/** Copies the signed-in reader's `@handle` using the shared message clipboard feedback. */
export function copySelfMentionHandle(handle: string): void {
  const value = `@${handle}`;
  copyMessageClipboard(value, `Copied ${value}`, "Could not copy handle");
}

/** "⋯" action menu for a message or event row: copy text/link for chat messages, sender receipts, plus owners-only wake trace Debug. */
export function MessageMoreMenu({
  message,
  selected,
  onDebug,
  onReceipts,
  copyText,
  copyLink,
  variant = "row",
}: {
  readonly message: MessageDto;
  readonly selected: boolean;
  readonly onDebug: MessageDebugHandler | undefined;
  readonly onReceipts?: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
  readonly copyText?: string | undefined;
  readonly copyLink?: { readonly hash: string; readonly label?: string | undefined } | undefined;
  readonly variant?: MoreMenuVariant;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const actions: MenuAction[] = [];
  if (copyText !== undefined) {
    actions.push({
      label: "Copy text",
      onSelect: () => copyMessageClipboard(copyText, "Copied message text", "Could not copy message text"),
    });
  }
  if (copyLink !== undefined) {
    actions.push({
      label: copyLink.label ?? "Copy thread link",
      onSelect: () =>
        copyMessageClipboard(
          `${location.origin}${location.pathname}${copyLink.hash}`,
          "Copied thread link",
          "Could not copy thread link",
        ),
    });
  }
  if (onReceipts !== undefined) {
    actions.push({
      label: "Receipts",
      handsOffFocus: true,
      onSelect: () => onReceipts(message, triggerRef.current),
    });
  }
  if (onDebug !== undefined) {
    actions.push({
      label: "Debug",
      handsOffFocus: true,
      onSelect: () => onDebug(message, triggerRef.current),
    });
  }
  if (actions.length === 0) return null;

  let triggerClassName: string;
  if (variant === "toolbar") {
    triggerClassName = `size-6 ${
      selected ? "bg-ink-100 text-ink-900 dark:bg-ink-700 dark:text-ink-100" : ""
    }`;
  } else if (variant === "quietTouch") {
    triggerClassName = `size-6 -my-0.5 -mr-1 ${
      selected
        ? "bg-ink-100 text-ink-900 dark:bg-ink-800 dark:text-ink-100"
        : "text-ink-300 hover:text-ink-700 data-popup-open:text-ink-700 dark:text-ink-600 dark:hover:text-ink-200 dark:data-popup-open:text-ink-200"
    }`;
  } else if (variant === "touchBar") {
    triggerClassName = `size-6 ${
      selected ? "bg-ink-100 text-ink-900 dark:bg-ink-800 dark:text-ink-100" : "text-ink-500 dark:text-ink-400"
    }`;
  } else {
    const spacing = variant === "compact" ? "size-6 -my-1 self-start" : "size-6 -my-0.5 self-start";
    triggerClassName = `${spacing} ${
      selected
        ? "bg-ink-100 text-ink-900 opacity-100 dark:bg-ink-800 dark:text-ink-100"
        : variant === "compact"
          ? "opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100"
          : "opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:text-ink-300 pointer-coarse:opacity-100 dark:pointer-coarse:text-ink-600"
    }`;
  }

  return (
    <MoreMenu
      label={`More actions for message ${message.conv_seq}`}
      align="end"
      triggerRef={triggerRef}
      triggerClassName={triggerClassName}
      actions={actions}
    />
  );
}

/** Live status badges for the Tasks spawned from a message, folding past 3 into `+N`. */
export function OriginTaskChips({
  tasks,
  myHandle,
}: {
  readonly tasks: readonly TaskDto[];
  readonly myHandle: string;
}) {
  const chips = useMemo(() => originTaskChips(tasks, myHandle), [tasks, myHandle]);
  const [showAll, setShowAll] = useState(false);
  if (chips.length === 0) return null;
  const shown = showAll ? chips : chips.slice(0, MAX_VISIBLE_ORIGIN_TASKS);
  const hidden = chips.length - MAX_VISIBLE_ORIGIN_TASKS;

  return (
    <>
      {shown.map((chip) => (
        <TaskLink
          key={chip.ref}
          taskRef={chip.ref}
          data-origin-task={chip.ref}
          title={chip.promptHeadline !== undefined ? `${chip.ref}: ${chip.promptHeadline}` : `${chip.ref}: ${chip.title}`}
          className={`${CHIP} max-w-full min-w-0 gap-1 no-underline transition-opacity hover:opacity-85 ${TONE[chip.tone]}`}
        >
          {chip.waitingOnMe && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />}
          {chip.tone === "sea" && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-sky-500" />}
          <span className="shrink-0 font-mono font-semibold tabular-nums">{chip.ref}</span>
          <span aria-hidden="true" className="shrink-0 opacity-50">
            ·
          </span>
          <span className="truncate">{chip.statusText}</span>
        </TaskLink>
      ))}
      {hidden > 0 && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((now) => !now)}
          className={`${CHIP} cursor-pointer ${TONE.neutral} hover:bg-ink-100 dark:hover:bg-ink-800`}
        >
          {showAll ? "Show less" : `+${hidden}`}
        </button>
      )}
    </>
  );
}

const THREAD_CHIP = `${CHIP} max-w-full min-w-0 gap-1 no-underline transition-colors`;

/** Under a message: graded compact thread badge matching `OriginTaskChips` (quiet read, active open, signal unread, red `@` mention, or hover/tap starter). */
function ThreadLink({
  seq,
  presentation,
  threads,
  starterPlacement = "toolbar",
}: {
  readonly seq: number;
  readonly presentation: ThreadLinkPresentation;
  readonly threads: ThreadControls;
  readonly starterPlacement?: "toolbar" | "touchBar";
}) {
  const open = threads.open === seq;
  const href = threads.href(seq);
  if (href === undefined) return null;
  const handleClick = (event: { currentTarget: HTMLAnchorElement }): void => threads.onOpen?.(event.currentTarget);

  if (presentation.tone === "starter") {
    return (
      <a
        href={href}
        data-thread-trigger={seq}
        data-thread-tone={presentation.tone}
        onClick={handleClick}
        aria-current={open ? "true" : undefined}
        className={
          starterPlacement === "touchBar"
            ? `${THREAD_CHIP} bg-white text-ink-700 shadow-2xs ring-ink-300/80 active:bg-ink-100 dark:bg-ink-800 dark:text-ink-200 dark:ring-ink-700`
            : "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-ink-600 no-underline transition-colors hover:bg-ink-100 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-700/70 dark:hover:text-ink-100"
        }
      >
        <Icon name="thread" className={starterPlacement === "touchBar" ? "size-3 text-ink-400 dark:text-ink-400" : "size-3.5 text-ink-400 dark:text-ink-400"} />
        <span>{presentation.label}</span>
      </a>
    );
  }

  if (presentation.tone === "mentioned") {
    return (
      <a
        href={href}
        data-thread-trigger={seq}
        data-thread-tone={presentation.tone}
        onClick={handleClick}
        aria-label={presentation.ariaLabel}
        aria-current={open ? "true" : undefined}
        className={`${THREAD_CHIP} bg-red-50 text-red-700 ring-red-600/25 hover:bg-red-100 dark:bg-red-950/60 dark:text-red-300 dark:ring-red-400/35 dark:hover:bg-red-900/50`}
      >
        <span
          aria-hidden="true"
          className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-red-600 text-[9.5px] leading-none font-bold text-white"
        >
          @
        </span>
        <span className="truncate font-semibold tabular-nums">{presentation.label}</span>
      </a>
    );
  }

  if (presentation.tone === "unread") {
    return (
      <a
        href={href}
        data-thread-trigger={seq}
        data-thread-tone={presentation.tone}
        onClick={handleClick}
        aria-current={open ? "true" : undefined}
        className={`${THREAD_CHIP} bg-signal-50 text-signal-700 ring-signal-500/30 hover:bg-signal-100 dark:bg-signal-950/60 dark:text-signal-300 dark:ring-signal-400/35 dark:hover:bg-signal-900/60`}
      >
        <Icon name="thread" className="size-3 text-signal-600 dark:text-signal-400" />
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-signal-500" />
        <span className="truncate font-semibold tabular-nums">{presentation.label}</span>
      </a>
    );
  }

  if (presentation.tone === "open") {
    return (
      <a
        href={href}
        data-thread-trigger={seq}
        data-thread-tone={presentation.tone}
        onClick={handleClick}
        aria-current="true"
        className={`${THREAD_CHIP} bg-white text-signal-700 shadow-2xs ring-signal-500/55 hover:bg-signal-50/70 dark:bg-ink-900 dark:text-signal-300 dark:ring-signal-400/55 dark:hover:bg-ink-800`}
      >
        <Icon name="thread" className="size-3 text-signal-600 dark:text-signal-400" />
        <span className="truncate font-semibold tabular-nums">{presentation.label}</span>
      </a>
    );
  }

  return (
    <a
      href={href}
      data-thread-trigger={seq}
      data-thread-tone={presentation.tone}
      onClick={handleClick}
      aria-current={open ? "true" : undefined}
      className={`${THREAD_CHIP} ${TONE.neutral} hover:bg-ink-100 hover:text-ink-900 dark:hover:bg-ink-800 dark:hover:text-white`}
    >
      <Icon name="thread" className="size-3 text-ink-400 dark:text-ink-400" />
      <span className="truncate tabular-nums">{presentation.label}</span>
    </a>
  );
}

/** Pulsing beacon beside `ThreadLink` when one or more agents are actively working inside `#channel:seq`. */
function ThreadWorkingIndicator({
  working,
  threads,
}: {
  readonly working: ThreadWorkingSummary;
  readonly threads: ThreadControls;
}) {
  const href = threads.href(working.seq);
  if (href === undefined) return null;
  return (
    <a
      href={href}
      data-thread-working={working.seq}
      title={working.label}
      onClick={(event) => threads.onOpen?.(event.currentTarget)}
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-[11px] font-medium text-ink-600 no-underline transition-colors hover:text-ink-900 dark:text-ink-300 dark:hover:text-ink-100"
    >
      <Working label={working.label} />
      <span className="truncate">{working.inlineText}</span>
    </a>
  );
}

function projectionDotClass(entry: ProjectionEntry): string {
  if (entry.superseded) return "size-1.5 bg-ink-300 dark:bg-ink-600";
  if (entry.waitingOnMe) return "size-2 bg-amber-500 ring-2 ring-amber-500/25";
  if (entry.activeWaiting) return "size-2 bg-amber-400";
  const effective = entry.liveTask?.status ?? entry.parsed.projectedStatus;
  if (effective === "done") return "size-2 bg-emerald-500";
  if (effective === "canceled") return "size-2 bg-ink-400 dark:bg-ink-500";
  if (effective === "in_progress") return "size-2 bg-sky-500";
  return "size-1.5 bg-ink-300 dark:bg-ink-600";
}

function EventRow({
  message,
  debugOpen,
  onDebug,
  coarsePointer,
  touchSelected,
  onTouchSelect,
}: {
  readonly message: MessageDto;
  readonly debugOpen: boolean;
  readonly onDebug: MessageDebugHandler | undefined;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  // What the system says about a conversation: a mention joining someone, a Task transition, a Doc version, a due pier wake, a Run that failed.
  const join = parseJoinEvent(message.content);
  return (
    <li
      data-conv-seq={message.conv_seq}
      onClick={
        coarsePointer && onDebug !== undefined && onTouchSelect !== undefined
          ? (event) => {
              if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
              onTouchSelect(message.conv_seq);
            }
          : undefined
      }
      className={`group flex items-start gap-3 px-4 py-0.5 text-xs text-ink-400 dark:text-ink-500 ${
        debugOpen
          ? "bg-signal-50 dark:bg-signal-900/30"
          : touchSelected
            ? "bg-ink-100/70 dark:bg-ink-800/40"
            : ""
      }`}
    >
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-1.5">
        <span className="size-1 rounded-full bg-ink-300 dark:bg-ink-600" />
      </span>
      <p className="min-w-0 flex-1 break-words">
        {/* What the server recorded on its own is its own line, not the actor it is stored under. */}
        <span className="font-medium text-ink-500 dark:text-ink-400">
          {message.by_server === true ? "Pier server" : `@${message.sender_handle}`}
        </span>{" "}
        {join === undefined ? (
          message.content
        ) : (
          <>
            added{" "}
            {join.handles.map((handle, index) => (
              <Fragment key={handle}>
                {index > 0 && ", "}
                <span className="font-medium text-ink-600 dark:text-ink-300">@{handle}</span>
              </Fragment>
            ))}{" "}
            to <span className="font-medium text-ink-500 dark:text-ink-400">#{join.channel}</span>
          </>
        )}{" "}
        · <time dateTime={message.created_at}>{formatTime(message.created_at)}</time>
      </p>
      {(!coarsePointer || touchSelected || debugOpen) && (
        <MessageMoreMenu
          message={message}
          selected={debugOpen}
          onDebug={onDebug}
          variant={coarsePointer ? "touchBar" : "compact"}
        />
      )}
    </li>
  );
}

function ProjectionRow({
  entry,
  debugOpen,
  onDebug,
  coarsePointer,
  touchSelected,
  onTouchSelect,
}: {
  readonly entry: ProjectionEntry;
  readonly debugOpen: boolean;
  readonly onDebug: MessageDebugHandler | undefined;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const { me, taskDrafts } = useSession();
  const openTaskSidebar = useContext(TaskSidebarContext);
  const { message, parsed, liveTask, superseded, activeWaiting, waitingOnMe } = entry;
  const [expanded, setExpanded] = useState(false);

  const activeNote = activeWaiting && liveTask !== undefined ? (liveTask.waiting_note ?? parsed.detail) : undefined;
  const wholeNote = liveTask?.waiting_action != null;
  const activePrompt = useMemo(
    () => (activeNote === undefined ? { headline: null, full: null, hasMore: false } : splitWaitingPrompt(activeNote, { whole: wholeNote })),
    [activeNote, wholeNote],
  );

  if (activeWaiting && liveTask !== undefined) {
    const answerable = mayAnswer(liveTask, me.handle);
    const mayDecide = mayDecideApproval(liveTask);
    const options = offeredOptions(liveTask, { answerable, mayDecide });
    const actionable = waitingOnMe || answerable || mayDecide;
    const request = requestKeyForTask(liveTask);
    const heading = waitingHeading(liveTask, message.sender_handle);
    const shownPrompt = expanded ? activePrompt.full : activePrompt.headline;

    const openReply = (choice: TaskReplyChoice): void => {
      taskDrafts.chooseDecision(liveTask.ref, choice, request);
      if (openTaskSidebar !== undefined) openTaskSidebar(liveTask.ref);
      else navigateHash(hashForTarget(liveTask.ref), "push");
    };

    return (
      <li
        data-conv-seq={message.conv_seq}
        data-projection-waiting={liveTask.ref}
        onClick={
          coarsePointer && onDebug !== undefined && onTouchSelect !== undefined
            ? (event) => {
                if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
                onTouchSelect(message.conv_seq);
              }
            : undefined
        }
        className={`group flex items-start gap-3 px-4 py-1 ${
          debugOpen
            ? "bg-signal-50 dark:bg-signal-900/30"
            : touchSelected
              ? "bg-ink-100/70 dark:bg-ink-800/40"
              : ""
        }`}
      >
        <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-2.5">
          <span className={`rounded-full ${projectionDotClass(entry)}`} />
        </span>
        <div
          className={`min-w-0 flex-1 rounded-r-md border-l-2 px-3 py-2 ${
            actionable
              ? "border-amber-500 bg-amber-50/75 dark:border-amber-400 dark:bg-amber-950/40"
              : "border-ink-300 bg-ink-50/70 dark:border-ink-600 dark:bg-ink-900/50"
          }`}
        >
          <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs break-words">
            <span className={`font-semibold ${actionable ? "text-amber-950 dark:text-amber-100" : "text-ink-800 dark:text-ink-200"}`}>
              {heading}
            </span>
            <span aria-hidden="true" className="text-ink-400">
              ·
            </span>
            <TaskLink taskRef={liveTask.ref} data-pier-ref={liveTask.ref} className={INLINE_REF_TAG}>
              {liveTask.ref}
            </TaskLink>
            <span className="min-w-0 text-ink-600 dark:text-ink-300">{liveTask.title}</span>
            <span className="text-ink-400 dark:text-ink-500">
              · <time dateTime={message.created_at}>{formatTime(message.created_at)}</time>
            </span>
          </p>
          {shownPrompt !== null && (
            <div
              className={`mt-1 min-w-0 break-words text-sm ${
                actionable ? "text-amber-950 dark:text-amber-50" : "text-ink-900 dark:text-ink-100"
              }`}
            >
              <Markdown text={shownPrompt} deferMedia={!expanded} />
            </div>
          )}
          {(answerable || mayDecide || activePrompt.hasMore) && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {options.length > 0 && (
                <>
                  <WaitingOptionButtons task={liveTask} options={options} compact />
                  <button
                    type="button"
                    className={`${QUIET_BUTTON} px-2.5 py-1 text-xs`}
                    onClick={() => openReply(answerable ? "answer" : "approve")}
                  >
                    Other…
                  </button>
                </>
              )}
              {answerable && options.length === 0 && (
                <button
                  type="button"
                  className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`}
                  onClick={() => openReply("answer")}
                >
                  Answer…
                </button>
              )}
              {mayDecide && options.length === 0 && (
                <>
                  <button
                    type="button"
                    className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`}
                    onClick={() => openReply("approve")}
                  >
                    Approve…
                  </button>
                  <button
                    type="button"
                    className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
                    onClick={() => openReply("decline")}
                  >
                    Decline…
                  </button>
                </>
              )}
              {activePrompt.hasMore && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((now) => !now)}
                  className={`${QUIET_BUTTON} px-2 py-1 text-xs font-medium`}
                >
                  {expanded ? "Show less" : "Show full request"}
                </button>
              )}
            </div>
          )}
        </div>
        {(!coarsePointer || touchSelected || debugOpen) && (
          <MessageMoreMenu
            message={message}
            selected={debugOpen}
            onDebug={onDebug}
            variant={coarsePointer ? "touchBar" : "compact"}
          />
        )}
      </li>
    );
  }

  const showLiveNow = showsLiveStatus(parsed.projectedStatus, liveTask?.status, superseded);
  const actionWords = parsed.action;

  return (
    <li
      data-conv-seq={message.conv_seq}
      onClick={
        coarsePointer && onDebug !== undefined && onTouchSelect !== undefined
          ? (event) => {
              if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
              onTouchSelect(message.conv_seq);
            }
          : undefined
      }
      className={`group flex items-start gap-3 px-4 py-0.5 ${
        debugOpen
          ? "bg-signal-50 dark:bg-signal-900/30"
          : touchSelected
            ? "bg-ink-100/70 dark:bg-ink-800/40"
            : ""
      }`}
    >
      <span aria-hidden="true" className="flex w-9 shrink-0 justify-center pt-1.5">
        <span className={`rounded-full ${projectionDotClass(entry)}`} />
      </span>
      <div className="min-w-0 flex-1">
        <p
          className={`min-w-0 break-words text-xs ${
            superseded ? "text-ink-400 dark:text-ink-500" : "text-ink-600 dark:text-ink-300"
          }`}
        >
          {parsed.ref !== undefined && actionWords !== undefined && parsed.title !== undefined ? (
            <>
              <TaskLink taskRef={parsed.ref} data-pier-ref={parsed.ref} className={INLINE_REF_TAG}>
                {parsed.ref}
              </TaskLink>{" "}
              <span>{actionWords}:</span>{" "}
              <span
                className={
                  superseded
                    ? "text-ink-500 dark:text-ink-400"
                    : "font-medium text-ink-900 dark:text-ink-100"
                }
              >
                {parsed.title}
              </span>
            </>
          ) : (
            <>
              {parsed.ref !== undefined && (
                <>
                  <TaskLink taskRef={parsed.ref} data-pier-ref={parsed.ref} className={INLINE_REF_TAG}>
                    {parsed.ref}
                  </TaskLink>{" "}
                </>
              )}
              <span className={superseded ? "" : "font-medium text-ink-900 dark:text-ink-100"}>{parsed.headline}</span>
            </>
          )}
          <span className="text-ink-400 dark:text-ink-500">
            {" · "}@{message.sender_handle} · <time dateTime={message.created_at}>{formatTime(message.created_at)}</time>
            {showLiveNow && liveTask !== undefined && (
              <>
                {" · "}
                <span className="font-medium text-ink-600 dark:text-ink-300">Now: {statusLabel(liveTask)}</span>
              </>
            )}
            {parsed.detail !== undefined && (
              <>
                {" · "}
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((now) => !now)}
                  className="cursor-pointer font-medium text-ink-500 underline decoration-ink-300 underline-offset-2 hover:text-ink-900 dark:text-ink-400 dark:decoration-ink-600 dark:hover:text-ink-100"
                >
                  {expanded ? "Hide" : "Details"}
                </button>
              </>
            )}
          </span>
        </p>
        {!expanded && !superseded && parsed.projectedStatus !== "waiting" && parsed.preview !== undefined && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="mt-0.5 line-clamp-2 w-full cursor-pointer text-left text-xs break-words text-ink-500 hover:text-ink-700 dark:text-ink-400 dark:hover:text-ink-200"
          >
            {parsed.preview}
          </button>
        )}
        {expanded && parsed.detail !== undefined && (
          <div className="mt-1.5 rounded-md border border-ink-200/80 bg-ink-50/60 px-3 py-2 text-sm text-ink-900 dark:border-ink-800 dark:bg-ink-900/70 dark:text-ink-100">
            <Markdown text={parsed.detail} />
            {parsed.where !== undefined && <p className="mt-1 text-xs break-words text-ink-500">{parsed.where}</p>}
          </div>
        )}
      </div>
      {(!coarsePointer || touchSelected || debugOpen) && (
        <MessageMoreMenu
          message={message}
          selected={debugOpen}
          onDebug={onDebug}
          variant={coarsePointer ? "touchBar" : "compact"}
        />
      )}
    </li>
  );
}

function ActivityRow({
  entry,
  debugMessageId,
  onDebug,
  coarsePointer,
  touchActiveSeq,
  onTouchSelect,
}: {
  readonly entry: ActivityEntry;
  readonly debugMessageId: string | undefined;
  readonly onDebug: MessageDebugHandler | undefined;
  readonly coarsePointer: boolean;
  readonly touchActiveSeq: number | undefined;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const debugOpen = debugMessageId === entry.message.id;
  const touchSelected = touchActiveSeq === entry.message.conv_seq;
  return entry.kind === "projection" ? (
    <ProjectionRow
      entry={entry}
      debugOpen={debugOpen}
      onDebug={onDebug}
      coarsePointer={coarsePointer}
      touchSelected={touchSelected}
      onTouchSelect={onTouchSelect}
    />
  ) : (
    <EventRow
      message={entry.message}
      debugOpen={debugOpen}
      onDebug={onDebug}
      coarsePointer={coarsePointer}
      touchSelected={touchSelected}
      onTouchSelect={onTouchSelect}
    />
  );
}

function ActivityGroupRows({
  id,
  entries,
  summary,
  latestAt,
  debugMessageId,
  onDebug,
  coarsePointer,
  touchActiveSeq,
  onTouchSelect,
}: {
  readonly id: string;
  readonly entries: readonly ActivityEntry[];
  readonly summary: string;
  readonly latestAt: string;
  readonly debugMessageId: string | undefined;
  readonly onDebug: MessageDebugHandler | undefined;
  readonly coarsePointer: boolean;
  readonly touchActiveSeq: number | undefined;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const hasDebug = debugMessageId !== undefined && entries.some((entry) => entry.message.id === debugMessageId);
  const expanded = open || hasDebug;

  if (!expanded) {
    return (
      <li
        data-conv-seq={entries[0]?.message.conv_seq}
        className="group flex items-center gap-3 px-4 py-0.5 text-xs text-ink-500 dark:text-ink-400"
      >
        <span aria-hidden="true" className="flex w-9 shrink-0 justify-center">
          <span className="inline-flex items-center gap-0.5">
            <span className="size-1 rounded-full bg-ink-300 dark:bg-ink-600" />
            <span className="size-1 rounded-full bg-ink-300 dark:bg-ink-600" />
          </span>
        </span>
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="-mx-1.5 inline-flex min-w-0 cursor-pointer items-baseline gap-1.5 rounded px-1.5 py-0.5 text-left transition-colors hover:bg-ink-100 hover:text-ink-800 dark:hover:bg-ink-800/70 dark:hover:text-ink-200"
        >
          <span aria-hidden="true" className="text-[10px] text-ink-400">
            ▸
          </span>
          <span className="truncate font-medium">{summary}</span>
          <span className="shrink-0 text-ink-400 dark:text-ink-500">
            · <time dateTime={latestAt}>{formatTime(latestAt)}</time>
          </span>
        </button>
      </li>
    );
  }

  return (
    <>
      <li key={`${id}:head`} className="flex items-center gap-3 px-4 pt-1 pb-0.5 text-xs text-ink-500 dark:text-ink-400">
        <span aria-hidden="true" className="flex w-9 shrink-0 justify-center">
          <span className="inline-flex items-center gap-0.5">
            <span className="size-1 rounded-full bg-ink-400 dark:bg-ink-500" />
            <span className="size-1 rounded-full bg-ink-400 dark:bg-ink-500" />
          </span>
        </span>
        <button
          type="button"
          aria-expanded={true}
          disabled={hasDebug}
          onClick={() => setOpen(false)}
          className="-mx-1.5 inline-flex min-w-0 cursor-pointer items-baseline gap-1.5 rounded px-1.5 py-0.5 text-left transition-colors hover:bg-ink-100 hover:text-ink-800 disabled:cursor-default dark:hover:bg-ink-800/70 dark:hover:text-ink-200"
        >
          <span aria-hidden="true" className="text-[10px] text-ink-400">
            ▾
          </span>
          <span className="truncate font-medium">{summary}</span>
          {!hasDebug && <span className="shrink-0 text-ink-400">· Hide</span>}
        </button>
      </li>
      {entries.map((entry) => (
        <ActivityRow
          key={entry.message.id}
          entry={entry}
          debugMessageId={debugMessageId}
          onDebug={onDebug}
          coarsePointer={coarsePointer}
          touchActiveSeq={touchActiveSeq}
          onTouchSelect={onTouchSelect}
        />
      ))}
    </>
  );
}

type PendingBodyToggle =
  | { readonly kind: "expand"; readonly rowTopBefore: number | undefined }
  | { readonly kind: "expand-focus"; readonly rowTopBefore: number | undefined; readonly focused: HTMLElement }
  | { readonly kind: "collapse" };

/**
 * Wraps a message's `<Markdown>` body: in a channel's top-level stream (`collapsible === true`),
 * messages taller than `LONG_MESSAGE_COLLAPSE_THRESHOLD_PX` collapse behind a soft bottom alpha mask
 * with `Show full message` / `Show less` controls; threads, Tasks, and DMs always render in full.
 */
function CollapsibleMessageBody({
  text,
  mentions,
  collapsible,
  rowRef,
  onUserResize,
}: {
  readonly text: string;
  readonly mentions: MarkdownMentionOptions | undefined;
  readonly collapsible: boolean;
  readonly rowRef: RefObject<HTMLLIElement | null>;
  readonly onUserResize?: (() => void) | undefined;
}) {
  const clampRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const pendingToggleRef = useRef<PendingBodyToggle | undefined>(undefined);
  const [tall, setTall] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    if (!collapsible) {
      setTall(false);
      return;
    }
    const element = innerRef.current;
    if (element === null) return;
    const sync = (): void => {
      setTall(element.offsetHeight > LONG_MESSAGE_COLLAPSE_THRESHOLD_PX);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [collapsible, text]);

  useLayoutEffect(() => {
    const pending = pendingToggleRef.current;
    if (pending === undefined) return;
    pendingToggleRef.current = undefined;

    if (clampRef.current !== null) clampRef.current.scrollTop = 0;
    const row = rowRef.current;
    const scroller = row?.closest<HTMLElement>("[data-message-scroller]") ?? null;

    if (scroller !== null && row !== null) {
      if (pending.kind === "collapse") {
        const scrollerTop = scroller.getBoundingClientRect().top;
        const rowTop = row.getBoundingClientRect().top;
        if (rowTop < scrollerTop) {
          scroller.scrollTop += rowTop - scrollerTop;
        }
      } else {
        if (pending.rowTopBefore !== undefined) {
          const delta = row.getBoundingClientRect().top - pending.rowTopBefore;
          if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
        }
        if (pending.kind === "expand-focus" && pending.focused.isConnected) {
          const scrollerRect = scroller.getBoundingClientRect();
          const targetRect = pending.focused.getBoundingClientRect();
          if (targetRect.bottom > scrollerRect.bottom) {
            scroller.scrollTop += targetRect.bottom - scrollerRect.bottom + 24;
          } else if (targetRect.top < scrollerRect.top) {
            scroller.scrollTop += targetRect.top - scrollerRect.top - 24;
          }
        }
      }
    }

    // Update `place` and `useStayAtEnd` synchronously before `ResizeObserver` runs so expanding the
    // bottom message preserves the reader's position in the preview instead of jumping to `scrollHeight`.
    onUserResize?.();
  }, [expanded, onUserResize, rowRef]);

  if (!collapsible) {
    return (
      <div className="text-sm">
        <Markdown text={text} mentions={mentions} />
      </div>
    );
  }

  const clamped = tall && !expanded;
  const toggle = (): void => {
    if (expanded) {
      pendingToggleRef.current = { kind: "collapse" };
      setExpanded(false);
    } else {
      pendingToggleRef.current = {
        kind: "expand",
        rowTopBefore: rowRef.current?.getBoundingClientRect().top,
      };
      setExpanded(true);
    }
  };

  const handleClampedFocus = (event: FocusEvent<HTMLDivElement>): void => {
    const wrapper = clampRef.current;
    const inner = innerRef.current;
    const target = event.target;
    if (wrapper === null || inner === null || !(target instanceof HTMLElement) || target === wrapper) return;
    const naturalBottom = target.getBoundingClientRect().bottom - inner.getBoundingClientRect().top;
    if (wrapper.scrollTop > 0 || naturalBottom > LONG_MESSAGE_CLAMP_HEIGHT_PX - LONG_MESSAGE_FADE_PX) {
      wrapper.scrollTop = 0;
      pendingToggleRef.current = {
        kind: "expand-focus",
        rowTopBefore: rowRef.current?.getBoundingClientRect().top,
        focused: target,
      };
      setExpanded(true);
    }
  };

  return (
    <div>
      <div
        ref={clampRef}
        data-message-body-clamp={clamped ? "collapsed" : tall ? "expanded" : undefined}
        onFocusCapture={clamped ? handleClampedFocus : undefined}
        style={clamped ? { maxHeight: `${LONG_MESSAGE_CLAMP_HEIGHT_PX}px` } : undefined}
        className={
          clamped
            ? "overflow-hidden [mask-image:linear-gradient(to_bottom,#000_calc(100%-3.5rem),transparent)] [-webkit-mask-image:linear-gradient(to_bottom,#000_calc(100%-3.5rem),transparent)]"
            : undefined
        }
      >
        <div ref={innerRef} className="text-sm">
          <Markdown text={text} mentions={mentions} />
        </div>
      </div>
      {tall && (
        <button
          type="button"
          data-long-message-toggle={expanded ? "collapse" : "expand"}
          aria-expanded={expanded}
          onClick={toggle}
          className="mt-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-signal-700 transition-colors hover:bg-signal-50 hover:text-signal-800 dark:text-signal-400 dark:hover:bg-signal-950/50 dark:hover:text-signal-300"
        >
          <span aria-hidden="true" className="text-[10px]">
            {expanded ? "▴" : "▾"}
          </span>
          {expanded ? "Show less" : "Show full message"}
        </button>
      )}
    </div>
  );
}

interface ChatRowProps {
  readonly message: MessageDto;
  readonly sender: ActorDto | undefined;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly me: Pick<ActorDto, "id" | "handle">;
  /** Shown without its sender's name, under the message before it. */
  readonly continued: boolean;
  readonly mentionsMe: boolean;
  readonly myId: string;
  readonly isLatestOwnReceiptMessage: boolean;
  readonly originTasks: readonly TaskDto[] | undefined;
  readonly threads?: ThreadControls | undefined;
  /** Optional fragment link for copying a link to the enclosing thread when inside `Thread.tsx`. */
  readonly enclosingThreadHash?: string | undefined;
  readonly located: boolean;
  readonly debugOpen: boolean;
  readonly onDebug?: MessageDebugHandler | undefined;
  readonly receiptsOpen: boolean;
  readonly onReceipts?: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onTouchSelect?: ((seq: number) => void) | undefined;
  readonly onUserBodyResize?: (() => void) | undefined;
}

function ChatRow({
  message,
  sender,
  actors,
  me,
  continued,
  mentionsMe,
  myId,
  isLatestOwnReceiptMessage,
  originTasks,
  threads,
  enclosingThreadHash,
  located,
  debugOpen,
  onDebug,
  receiptsOpen,
  onReceipts,
  coarsePointer,
  touchSelected,
  onTouchSelect,
  onUserBodyResize,
}: ChatRowProps) {
  const rowRef = useRef<HTMLLIElement>(null);
  const agent = sender?.kind === "agent";
  const mentionedActors = useMemo(
    () => mentionedActorsForMessage(message.mentions, actors, me),
    [message.mentions, actors, me],
  );
  const markdownMentions = useMemo<MarkdownMentionOptions | undefined>(
    () =>
      mentionedActors === undefined
        ? undefined
        : { actors: mentionedActors, myHandle: me.handle, onCopySelf: copySelfMentionHandle },
    [mentionedActors, me.handle],
  );
  const threadOpen = threads?.open === message.conv_seq;
  const menuSelected = debugOpen || receiptsOpen;
  const ownReceipts = useMemo(() => ownMessageReceipts(message, myId), [message, myId]);
  const inlineReceipt = useMemo(
    () => (isLatestOwnReceiptMessage && ownReceipts !== undefined ? summarizeInlineReceipts(ownReceipts) : null),
    [isLatestOwnReceiptMessage, ownReceipts],
  );
  const rowOnReceipts = ownReceipts !== undefined ? onReceipts : undefined;
  const leftAccent =
    threadOpen || debugOpen || located
      ? "before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-signal-500 dark:before:bg-signal-400"
      : "";
  const highlight = located
    ? "bg-signal-100/80 ring-1 ring-signal-400/50 ring-inset dark:bg-signal-900/45 dark:ring-signal-500/45"
    : threadOpen || debugOpen
      ? "bg-signal-50/90 dark:bg-signal-950/35"
      : mentionsMe
        ? "bg-amber-50 hover:bg-amber-100/60 dark:bg-amber-950/40 dark:hover:bg-amber-950/55"
        : touchSelected
          ? "bg-ink-100/70 dark:bg-ink-800/45"
          : "hover:bg-ink-100/60 dark:hover:bg-ink-800/35";
  const hasOriginTasks = originTasks !== undefined && originTasks.length > 0;
  const threadWorking = threads?.working?.(message.conv_seq);
  const threadPresentation =
    threads === undefined
      ? undefined
      : describeThreadLink({
          counts: threads.counts(message),
          inbox: threads.inbox?.(message.conv_seq),
          open: threadOpen,
          hasOriginTasks,
          hasWorkingRun: threadWorking !== undefined,
        });
  const isStarterThread = threads !== undefined && threads.readOnly !== true && threadPresentation?.tone === "starter";
  const threadHref = threads?.href(message.conv_seq);
  const hasPersistentThreadLink =
    threads !== undefined && threadHref !== undefined && threadPresentation !== undefined && threadPresentation.tone !== "starter";
  const hasPersistentChips =
    hasPersistentThreadLink || (threads !== undefined && threadWorking !== undefined) || hasOriginTasks;
  const hasPersistentFooter = hasPersistentChips || inlineReceipt !== null;
  const threadCopyHref = threads?.copyHref !== undefined ? threads.copyHref(message.conv_seq) : threadHref;
  const copyLink =
    threadCopyHref !== undefined
      ? { hash: threadCopyHref, label: "Copy thread link" }
      : enclosingThreadHash !== undefined
        ? { hash: enclosingThreadHash, label: "Copy thread link" }
        : undefined;
  const showTouchActionRow =
    coarsePointer && (touchSelected || menuSelected) && (isStarterThread || continued);

  const onRowClick =
    coarsePointer && onTouchSelect !== undefined && (isStarterThread || continued)
      ? (event: MouseEvent<HTMLLIElement>): void => {
          if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
          const selection = window.getSelection();
          if (selection !== null && !selection.isCollapsed) return;
          onTouchSelect(message.conv_seq);
        }
      : undefined;

  return (
    <li
      ref={rowRef}
      data-conv-seq={message.conv_seq}
      data-message-located={located ? "true" : undefined}
      onClick={onRowClick}
      className={`group relative flex gap-3 px-4 transition-colors ${
        continued ? (hasPersistentFooter ? "pt-0.5 pb-2" : "py-0.5") : hasPersistentFooter ? "pt-2 pb-2" : "pt-2 pb-1"
      } ${leftAccent} ${highlight}`}
    >
      {continued ? (
        <span className="flex w-9 shrink-0 items-start justify-end pt-0.5 select-none">
          <time
            dateTime={message.created_at}
            title={
              threads === undefined
                ? formatTime(message.created_at)
                : `#${message.conv_seq} · ${formatTime(message.created_at)}`
            }
            className="font-mono text-[10px] leading-4 text-ink-400 tabular-nums opacity-0 transition-opacity group-hover:opacity-100 dark:text-ink-500"
          >
            {formatHourMinute(message.created_at)}
          </time>
        </span>
      ) : (
        <MemberFingerPopover
          handle={message.sender_handle}
          actor={sender}
          fallbackKind={agent ? "agent" : "human"}
          triggerProps={{
            tabIndex: -1,
            "aria-label": fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
            title: fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
            "data-finger-avatar-trigger": message.sender_handle,
            className: `shrink-0 cursor-pointer self-start ${agent ? "rounded-lg" : "rounded-full"} outline-signal-500 transition-opacity hover:opacity-85 focus-visible:outline-offset-2`,
          }}
        >
          <Avatar handle={message.sender_handle} agent={agent} seed={sender?.avatar_seed} />
        </MemberFingerPopover>
      )}
      <div className="min-w-0 flex-1">
        {!continued && (
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <MemberFingerPopover
              handle={message.sender_handle}
              actor={sender}
              fallbackKind={agent ? "agent" : "human"}
              triggerProps={{
                "data-finger-trigger": message.sender_handle,
                title: fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
                className:
                  "min-w-0 cursor-pointer rounded text-left text-sm font-semibold break-words text-ink-900 decoration-ink-300 underline-offset-2 outline-signal-500 transition-colors hover:underline focus-visible:outline-offset-2 dark:text-ink-50 dark:decoration-ink-600",
              }}
            >
              {sender?.display_name ?? message.sender_handle}
            </MemberFingerPopover>
            {agent && <AgentTag />}
            <time dateTime={message.created_at} className="text-xs text-ink-500">
              {formatTime(message.created_at)}
            </time>
            {threads !== undefined &&
              (threadHref !== undefined ? (
                <a
                  href={threadHref}
                  data-seq-anchor={message.conv_seq}
                  title={threads.readOnly === true ? `Open thread (#${message.conv_seq})` : `Reply in thread (#${message.conv_seq})`}
                  onClick={(event) => threads.onOpen?.(event.currentTarget)}
                  className="font-mono text-[11px] text-ink-400 tabular-nums no-underline transition-colors hover:text-ink-700 hover:underline dark:text-ink-500 dark:hover:text-ink-300"
                >
                  #{message.conv_seq}
                </a>
              ) : (
                <span
                  data-seq-anchor={message.conv_seq}
                  className="font-mono text-[11px] text-ink-400 tabular-nums dark:text-ink-500"
                >
                  #{message.conv_seq}
                </span>
              ))}
            {coarsePointer && (
              <span className="ml-auto flex items-center">
                <MessageMoreMenu
                  message={message}
                  selected={menuSelected}
                  onDebug={onDebug}
                  onReceipts={rowOnReceipts}
                  copyText={message.content}
                  copyLink={copyLink}
                  variant="quietTouch"
                />
              </span>
            )}
          </p>
        )}
        <CollapsibleMessageBody
          text={message.content}
          mentions={markdownMentions}
          collapsible={threads !== undefined}
          rowRef={rowRef}
          onUserResize={onUserBodyResize}
        />
        {hasPersistentFooter && (
          <div className={`${hasPersistentChips ? "mt-1.5" : "mt-1"} flex flex-wrap items-center gap-x-2 gap-y-1`}>
            {hasPersistentThreadLink && threads !== undefined && threadPresentation !== undefined && (
              <ThreadLink seq={message.conv_seq} presentation={threadPresentation} threads={threads} />
            )}
            {threads !== undefined && threadWorking !== undefined && (
              <ThreadWorkingIndicator working={threadWorking} threads={threads} />
            )}
            {hasOriginTasks && <OriginTaskChips tasks={originTasks} myHandle={me.handle} />}
            {inlineReceipt !== null && ownReceipts !== undefined && (
              <InlineReceipts summary={inlineReceipt} receipts={ownReceipts} />
            )}
          </div>
        )}
        {showTouchActionRow && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {isStarterThread && threadPresentation !== undefined && threads !== undefined && (
              <ThreadLink
                seq={message.conv_seq}
                presentation={threadPresentation}
                threads={threads}
                starterPlacement="touchBar"
              />
            )}
            {continued && (
              <MessageMoreMenu
                message={message}
                selected={menuSelected}
                onDebug={onDebug}
                onReceipts={rowOnReceipts}
                copyText={message.content}
                copyLink={copyLink}
                variant="touchBar"
              />
            )}
          </div>
        )}
      </div>
      {!coarsePointer && (
        <div
          className={`absolute ${continued ? "-top-3" : "-top-2.5"} right-3 z-10 flex items-center gap-0.5 rounded-md border border-ink-200/90 bg-white/95 px-1 py-0.5 shadow-xs transition-opacity dark:border-ink-700 dark:bg-ink-800/95 ${
            menuSelected
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-[[data-popup-open]]:opacity-100"
          }`}
        >
          {isStarterThread && threadPresentation !== undefined && threads !== undefined && (
            <ThreadLink
              seq={message.conv_seq}
              presentation={threadPresentation}
              threads={threads}
              starterPlacement="toolbar"
            />
          )}
          {hasPersistentThreadLink && threadHref !== undefined && threadPresentation !== undefined && threads !== undefined && (
            <Tip label={threadOpen ? `Thread #${message.conv_seq} is open` : `Open thread (#${message.conv_seq} · ${threadPresentation.label})`}>
              <a
                href={threadHref}
                data-thread-quick-open={message.conv_seq}
                aria-label={threadOpen ? `Thread #${message.conv_seq} is open` : `Open thread (#${message.conv_seq})`}
                onClick={(event) => threads.onOpen?.(event.currentTarget)}
                className={`inline-flex size-6 items-center justify-center rounded no-underline transition-colors ${
                  threadOpen
                    ? "bg-signal-50 text-signal-700 dark:bg-signal-950/60 dark:text-signal-300"
                    : "text-ink-500 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-700/70 dark:hover:text-ink-100"
                }`}
              >
                <Icon name="thread" className="size-3.5" />
              </a>
            </Tip>
          )}
          <MessageMoreMenu
            message={message}
            selected={menuSelected}
            onDebug={onDebug}
            onReceipts={rowOnReceipts}
            copyText={message.content}
            copyLink={copyLink}
            variant="toolbar"
          />
        </div>
      )}
    </li>
  );
}

/** Quiet persistent receipt caption on the latest own message with recipients ("Seen by tibo · Received by max"). */
function InlineReceipts({
  summary,
  receipts,
}: {
  readonly summary: InlineReceiptSummary;
  readonly receipts: readonly ReceiptDto[];
}) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const title = useMemo(
    () => formatInlineReceiptTitle(receipts, (iso) => formatTime(iso, undefined, displayTimeZone)),
    [receipts, displayTimeZone],
  );
  return (
    <span
      data-message-receipts="inline"
      aria-label="Receipts"
      title={title}
      className="min-w-0 text-[11px] leading-4 break-words text-ink-400 dark:text-ink-500"
    >
      {summary.text}
    </span>
  );
}

function receiptStatusTone(state: ReceiptDto["state"]): keyof typeof TONE {
  switch (state) {
    case "read":
      return "emerald";
    case "received":
      return "sea";
    case "pending":
      return "neutral";
  }
}

/** Per-message recipient breakdown opened from a sent message's "⋯ → Receipts" action. */
export function MessageReceiptsDialog({
  message,
  myId,
  actors,
  openerRef,
  onClose,
}: {
  readonly message: MessageDto | undefined;
  readonly myId: string;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly openerRef: RefObject<HTMLElement | null>;
  onClose(): void;
}) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const lastShownRef = useRef<MessageDto | undefined>(message);
  if (message !== undefined) lastShownRef.current = message;
  const shown = message ?? lastShownRef.current;
  const details = useMemo(() => {
    if (shown === undefined) return [];
    const own = ownMessageReceipts(shown, myId);
    return own === undefined ? [] : buildReceiptDetails(own, (iso) => formatTime(iso, undefined, displayTimeZone));
  }, [shown, myId, displayTimeZone]);

  return (
    <ModalDialog
      open={message !== undefined}
      onClose={onClose}
      finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
      title="Receipts"
      subtitle={
        shown === undefined
          ? undefined
          : `Message #${shown.conv_seq} · ${formatTime(shown.created_at, undefined, displayTimeZone)}`
      }
    >
      {details.length === 0 ? (
        <p className="px-4 py-5 text-sm text-ink-500 dark:text-ink-400">No recipients recorded for this message.</p>
      ) : (
        <ul aria-label="Message recipients" className="divide-y divide-ink-200/80 dark:divide-ink-700/70">
          {details.map((entry) => {
            const actor = actors.get(entry.actorId);
            return (
              <li
                key={entry.actorId}
                data-receipt-actor={entry.handle}
                data-receipt-state={entry.state}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar handle={entry.handle} agent={entry.kind === "agent"} size="small" seed={actor?.avatar_seed} />
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-1.5 text-sm">
                      <span className="truncate font-medium text-ink-900 dark:text-ink-100">@{entry.handle}</span>
                      {entry.kind === "agent" && <AgentTag />}
                    </p>
                    {actor?.display_name != null && actor.display_name !== entry.handle && (
                      <p className="truncate text-xs text-ink-500 dark:text-ink-400">{actor.display_name}</p>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className={`${CHIP} ${TONE[receiptStatusTone(entry.state)]}`}>{entry.statusLabel}</span>
                  {entry.timeLabel !== undefined && (
                    <span className="text-xs text-ink-400 tabular-nums dark:text-ink-500">{entry.timeLabel}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </ModalDialog>
  );
}

function measureScrollBox(scroller: HTMLElement): {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly boxTop: number;
} {
  return {
    scrollHeight: scroller.scrollHeight,
    scrollTop: scroller.scrollTop,
    clientHeight: scroller.clientHeight,
    boxTop: Math.round(scroller.getBoundingClientRect().top),
  };
}

function measureRenderedRows(listElement: HTMLOListElement | null): RowBox[] {
  if (listElement === null) return [];
  const rows: RowBox[] = [];
  for (const child of listElement.children) {
    if (!(child instanceof HTMLElement)) continue;
    const raw = child.dataset.convSeq;
    if (raw === undefined) continue;
    const seq = Number(raw);
    if (!Number.isFinite(seq)) continue;
    rows.push({ seq, offsetTop: child.offsetTop, offsetHeight: child.offsetHeight });
  }
  return rows;
}

export interface LocateMessageRequest {
  readonly seq: number;
  readonly nonce: number;
}

export interface MessageListProps {
  readonly timeline: Timeline;
  readonly title: string;
  readonly myId: string;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly loadingEarlier?: boolean | undefined;
  onLoadEarlier(): void | Promise<void>;
  /** Fetches earlier pages until the unread start (`readSeqAtOpen + 1`) is loaded. */
  readonly onLoadToUnread?: (() => Promise<void>) | undefined;
  /** The user has the conversation in front of them up to this message. */
  onSeen(seq: number): void | Promise<void>;
  /** In a channel: the threads under its messages. */
  readonly threads?: ThreadControls | undefined;
  /** When inside a Thread (`#channel:seq`), fragment URL used for "Copy thread link" on replies. */
  readonly enclosingThreadHash?: string | undefined;
  /** Rich channel welcome header shown at the very beginning of a channel (`!timeline.hasEarlier`). */
  readonly welcome?: ReactNode;
  /** Scrolls to `seq` and briefly highlights it when `nonce` increments (e.g. "Show message in channel"). */
  readonly locateRequest?: LocateMessageRequest | undefined;
  /** Shown above the messages instead of where the conversation starts: the message a thread is under. */
  readonly head?: ReactNode;
  /** Shown at the top of the scrollable stream (even when earlier messages remain), such as a Task's overview in a sidebar. */
  readonly top?: ReactNode;
  /** Opens the wake trace sidebar for a message or event. */
  readonly onDebug?: MessageDebugHandler | undefined;
  /** The message whose wake trace sidebar is currently open, if any. */
  readonly debugMessageId?: string | undefined;
}

export function MessageList({
  timeline,
  title,
  myId,
  actors,
  loadingEarlier: loadingEarlierProp = false,
  onLoadEarlier,
  onLoadToUnread,
  onSeen,
  threads,
  enclosingThreadHash,
  welcome,
  locateRequest,
  head,
  top,
  onDebug,
  debugMessageId,
}: MessageListProps) {
  const { me } = useSession();
  const coarsePointer = useCoarsePointer();
  const [touchActiveSeq, setTouchActiveSeq] = useState<number | undefined>();
  const toggleTouchActiveSeq = useCallback((seq: number): void => {
    setTouchActiveSeq((prev) => (prev === seq ? undefined : seq));
  }, []);
  const receiptsOpenerRef = useRef<HTMLElement | null>(null);
  const [receiptsSnapshot, setReceiptsSnapshot] = useState<MessageDto | undefined>(undefined);
  const openReceiptsDialog = useCallback((message: MessageDto, opener?: HTMLElement | null): void => {
    receiptsOpenerRef.current = opener ?? null;
    setReceiptsSnapshot(message);
  }, []);
  const closeReceiptsDialog = useCallback((): void => {
    setReceiptsSnapshot(undefined);
  }, []);
  const latestReceiptMsgId = useMemo(
    () => latestOwnReceiptMessageId(timeline.messages, myId),
    [timeline.messages, myId],
  );
  const activeReceiptsMessage = useMemo(() => {
    if (receiptsSnapshot === undefined) return undefined;
    return timeline.messages.find((message) => message.id === receiptsSnapshot.id) ?? receiptsSnapshot;
  }, [receiptsSnapshot, timeline.messages]);
  const box = useRef<HTMLDivElement>(null);
  const preambleRef = useRef<HTMLDivElement>(null);
  const newLine = useRef<HTMLLIElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const handledLocateNonceRef = useRef<number | undefined>(undefined);
  const [locatedSeq, setLocatedSeq] = useState<number | undefined>(undefined);
  const locateTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(locateTimerRef.current), []);
  // Sequence bounds when the conversation was opened: only messages up to `openedLastSeq` were unread at open.
  const [openedLastSeq] = useState(() => lastSeq(timeline));
  const [acknowledgedReadSeq, setAcknowledgedReadSeq] = useState(() => timeline.readSeqAtOpen);
  const [loadingEarlierHere, setLoadingEarlierHere] = useState(false);
  const [seekingUnread, setSeekingUnread] = useState(false);
  const [markingRead, setMarkingRead] = useState(false);
  const loadingEarlier = loadingEarlierProp || loadingEarlierHere;
  const wantJumpToUnread = useRef(false);

  const ownSentSeq = useMemo(() => lastOwnChatAfter(timeline, myId, openedLastSeq), [timeline, myId, openedLastSeq]);
  const readThrough = effectiveReadThroughSeq(timeline, myId, openedLastSeq, acknowledgedReadSeq);
  const earlierUnread = hasEarlierUnread(timeline, readThrough);
  const mayAutoMarkSeen = canAutoMarkSeen(timeline, myId, openedLastSeq, acknowledgedReadSeq);
  // Where "new" began when the conversation was opened: withheld while truncated, then latched once revealed.
  const candidateNewFrom = useMemo(
    () => firstNewSeq(timeline, myId, { maxSeq: openedLastSeq, readThroughSeq: readThrough }),
    [timeline, myId, openedLastSeq, readThrough],
  );
  const latchedNewFrom = useRef<number | undefined>(candidateNewFrom);
  if (latchedNewFrom.current === undefined && candidateNewFrom !== undefined) {
    latchedNewFrom.current = candidateNewFrom;
  }
  const newFrom = latchedNewFrom.current;

  const inboxEntries = useInbox().data?.entries;
  const conversationId = timeline.conversation?.id;
  const inboxEntry = useMemo(
    () => (conversationId === undefined ? undefined : inboxEntries?.find((entry) => entry.conversation.id === conversationId)),
    [conversationId, inboxEntries],
  );
  const loadedUnreadMentionsMe = useMemo(
    () =>
      timeline.messages.some(
        (message) => message.conv_seq > readThrough && message.sender_id !== myId && message.mentions.includes(myId),
      ),
    [timeline.messages, readThrough, myId],
  );
  const hasUnloadedMention = earlierUnread && inboxEntry?.mentioned === true && !loadedUnreadMentionsMe;

  const [atBottom, setAtBottom] = useState(true);
  const [seenSeq, setSeenSeq] = useState(0);
  /** Whether the list takes up room on the page: not while an agent's details are shown in its place. */
  const [shown, setShown] = useState(false);
  const shownRef = useRef(false);
  const visible = usePageVisible();

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { tasksByOrigin, tasksByRef } = useTimelineTasks(timeline.messages);
  const items = useMemo(
    () =>
      buildTimelineItems(timeline.messages, {
        newFrom,
        readSeqAtOpen: readThrough,
        myHandle: me.handle,
        tasksByRef,
        timeZone: displayTimeZone,
      }),
    [timeline.messages, readThrough, newFrom, me.handle, tasksByRef, displayTimeZone],
  );
  const firstItemStartsNew = items[0]?.startsNew === true;

  const livePreferredSeq = useMemo(() => {
    if (threads?.open !== undefined) return threads.open;
    if (debugMessageId !== undefined) {
      return timeline.messages.find((message) => message.id === debugMessageId)?.conv_seq;
    }
    return undefined;
  }, [threads?.open, debugMessageId, timeline.messages]);

  const first = firstSeq(timeline);
  const last = lastSeq(timeline);
  const lastMessage = timeline.messages.at(-1);
  const lastIsMine = lastMessage?.sender_id === myId && lastMessage.by_server !== true;
  const [place] = useState(trackPlace);
  const placedRef = useRef(false);
  const shownFirst = useRef(first);
  const shownLast = useRef(last);
  const prevOwnSent = useRef(ownSentSeq);
  const heightBeforeEarlier = useRef<number | undefined>(undefined);
  /** The size of the list's box when it was last seen to change. */
  const boxSize = useRef({ width: 0, height: 0 });
  const lastShownWidth = useRef(0);
  const anchorSnapshot = useRef<ScrollAnchorSnapshot | undefined>(undefined);
  const lastPreferredSeq = useRef<number | undefined>(livePreferredSeq);

  // What is shown grew on its own, a diagram drawn or a picture loaded: whoever was reading the end goes on reading it.
  const syncStayAtEnd = useStayAtEnd(box, list, atEnd);

  const captureAnchor = useCallback((): void => {
    const scroller = box.current;
    if (scroller === null || !isShown(scroller)) return;
    anchorSnapshot.current = captureScrollAnchor(measureScrollBox(scroller), measureRenderedRows(list.current));
  }, []);

  const onUserBodyResize = useCallback((): void => {
    const scroller = box.current;
    if (scroller === null || !isShown(scroller)) return;
    place.scrolled(scroller);
    setAtBottom(place.atEnd);
    syncStayAtEnd();
    captureAnchor();
  }, [place, syncStayAtEnd, captureAnchor]);

  const emptyWithTop = top !== undefined && timeline.messages.length === 0;
  const syncBoxLayout = useCallback((): void => {
    const scroller = box.current;
    if (scroller === null) return;
    const width = scroller.clientWidth;
    const height = scroller.clientHeight;
    const currentlyShown = isShown(scroller);
    if (currentlyShown !== shownRef.current) {
      shownRef.current = currentlyShown;
      setShown(currentlyShown);
    }

    if (!currentlyShown) {
      boxSize.current = { width: 0, height: 0 };
      place.sized(scroller, undefined);
      return;
    }

    const prevBox = boxSize.current;
    const wasHidden = prevBox.height === 0;
    const prevShownWidth = lastShownWidth.current;
    const widthChanged = prevShownWidth > 0 && width !== prevShownWidth;
    boxSize.current = { width, height };
    lastShownWidth.current = width;

    if (!placedRef.current) {
      placedRef.current = true;
      const targetLineTop = initialTargetLineTop({
        emptyWithTop,
        hasEarlierUnread: earlierUnread,
        firstItemStartsNew,
        newLineOffsetTop: newLine.current?.offsetTop,
        preambleOffsetTop: preambleRef.current?.offsetTop ?? 0,
      });
      const initialTop = place.sized(scroller, targetLineTop);
      if (initialTop !== undefined) scroller.scrollTop = initialTop;
      place.scrolled(scroller);
      setAtBottom(place.atEnd);
      syncStayAtEnd();
      captureAnchor();
      lastPreferredSeq.current = livePreferredSeq;
      return;
    }

    if (widthChanged) {
      if (wasHidden) place.sized(scroller, undefined);
      const effectivePreferred = livePreferredSeq ?? lastPreferredSeq.current;
      const nextTop = anchoredScrollTop({
        snapshot: anchorSnapshot.current,
        nextBox: measureScrollBox(scroller),
        nextRows: measureRenderedRows(list.current),
        atEnd: place.atEnd,
        preferredSeq: effectivePreferred,
      });
      if (nextTop !== undefined) {
        scroller.scrollTop = nextTop;
        place.scrolled(scroller);
        setAtBottom(place.atEnd);
        syncStayAtEnd();
      }
      if (livePreferredSeq !== lastPreferredSeq.current) {
        captureAnchor();
        lastPreferredSeq.current = livePreferredSeq;
      }
      return;
    }

    if (wasHidden || height !== prevBox.height) {
      const nextTop = place.sized(scroller, undefined);
      if (nextTop !== undefined) {
        scroller.scrollTop = nextTop;
        place.scrolled(scroller);
        setAtBottom(place.atEnd);
        syncStayAtEnd();
      }
      captureAnchor();
      lastPreferredSeq.current = livePreferredSeq;
      return;
    }

    if (livePreferredSeq !== lastPreferredSeq.current) {
      captureAnchor();
      lastPreferredSeq.current = livePreferredSeq;
    }
  }, [
    captureAnchor,
    earlierUnread,
    emptyWithTop,
    firstItemStartsNew,
    livePreferredSeq,
    place,
    syncStayAtEnd,
  ]);

  // Synchronously place on mount and compensate before paint whenever opening or closing a docked SidePane changes width.
  useLayoutEffect(() => {
    syncBoxLayout();
  });

  // Earlier messages were added above: stay on the message that was at the top (unless jumping to the unread divider).
  useLayoutEffect(() => {
    const scroller = box.current;
    if (scroller !== null && first !== shownFirst.current) {
      if (!wantJumpToUnread.current && heightBeforeEarlier.current !== undefined) {
        scroller.scrollTop += scroller.scrollHeight - heightBeforeEarlier.current;
        place.scrolled(scroller);
        setAtBottom(place.atEnd);
        syncStayAtEnd();
        captureAnchor();
      }
    }
    heightBeforeEarlier.current = undefined;
    shownFirst.current = first;
  }, [first, place, syncStayAtEnd, captureAnchor]);

  // Complete a `Jump to first unread` request once the unread boundary is loaded (or a batch finishes).
  useLayoutEffect(() => {
    const scroller = box.current;
    if (!wantJumpToUnread.current || scroller === null || !isShown(scroller)) return;
    if (earlierUnread && seekingUnread) return;
    wantJumpToUnread.current = false;
    const preambleTop = preambleRef.current?.offsetTop ?? 0;
    const targetTop =
      !earlierUnread && newLine.current !== null && !firstItemStartsNew
        ? Math.max(0, newLine.current.offsetTop - 24)
        : preambleTop;
    scroller.scrollTop = targetTop;
    place.scrolled(scroller);
    setAtBottom(place.atEnd);
    syncStayAtEnd();
    captureAnchor();
  }, [earlierUnread, seekingUnread, firstItemStartsNew, first, place, syncStayAtEnd, captureAnchor]);

  // Complete a `locateRequest` ("Show message in channel") once the scroller is visible and the row is rendered.
  useLayoutEffect(() => {
    if (locateRequest === undefined || locateRequest.nonce === handledLocateNonceRef.current) return;
    const scroller = box.current;
    if (scroller === null || !isShown(scroller)) return;
    const row = list.current?.querySelector<HTMLElement>(`li[data-conv-seq="${locateRequest.seq}"]`);
    if (row === null || row === undefined) return;
    handledLocateNonceRef.current = locateRequest.nonce;

    const scrollerHeight = scroller.clientHeight;
    const rowHeight = row.offsetHeight;
    const padTop = rowHeight >= scrollerHeight * 0.7 ? 20 : Math.max(24, Math.round((scrollerHeight - rowHeight) / 3));
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scrollerHeight);
    scroller.scrollTop = Math.max(0, Math.min(maxScrollTop, row.offsetTop - padTop));
    place.scrolled(scroller);
    setAtBottom(place.atEnd);
    syncStayAtEnd();
    captureAnchor();

    setLocatedSeq(locateRequest.seq);
    clearTimeout(locateTimerRef.current);
    locateTimerRef.current = setTimeout(() => {
      setLocatedSeq((current) => (current === locateRequest.seq ? undefined : current));
    }, 1_800);
  }, [locateRequest, shown, items, place, syncStayAtEnd, captureAnchor]);

  // Later messages were added below: follow them if the end was in view, or the user wrote a new chat message.
  useLayoutEffect(() => {
    const scroller = box.current;
    const sentOwnNow = ownSentSeq !== undefined && ownSentSeq !== prevOwnSent.current;
    prevOwnSent.current = ownSentSeq;
    if (scroller !== null && last !== shownLast.current) {
      if (place.atEnd || lastIsMine || sentOwnNow) {
        scroller.scrollTop = scroller.scrollHeight;
        place.scrolled(scroller);
        setAtBottom(place.atEnd);
        syncStayAtEnd();
      }
      captureAnchor();
    }
    shownLast.current = last;
  }, [last, lastIsMine, ownSentSeq, place, syncStayAtEnd, captureAnchor]);

  // Dragging SidePane's resize handle or resizing the browser window changes width without re-rendering MessageList.
  useEffect(() => {
    const scroller = box.current;
    if (scroller === null) return;
    const observer = new ResizeObserver(() => {
      syncBoxLayout();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [syncBoxLayout]);

  useEffect(() => {
    // The scroller is asked as well: on opening, `atBottom` is still what it was before the first unread message was scrolled to.
    // A hidden list shows its reader nothing, whatever arrives in it. `shown` asks again once it is back.
    if (!atBottom || !visible || !shown || last === 0 || box.current === null || !endInView(box.current)) return;
    setSeenSeq((prev) => Math.max(prev, last));
    if (!mayAutoMarkSeen) return;
    void Promise.resolve(onSeen(last)).catch(() => undefined);
  }, [atBottom, visible, shown, last, mayAutoMarkSeen, onSeen]);

  const onScroll = (): void => {
    if (box.current === null) return;
    // A box that changed size moves its text, and the browser scrolls to keep the reader's place: that is not
    // the reader leaving the end. The observer above has not seen the new size yet, and decides when it has.
    if (box.current.clientWidth !== boxSize.current.width || box.current.clientHeight !== boxSize.current.height) return;
    place.scrolled(box.current);
    setAtBottom(place.atEnd);
    captureAnchor();
  };
  const loadEarlier = async (): Promise<void> => {
    if (seekingUnread || loadingEarlier) return;
    heightBeforeEarlier.current = box.current?.scrollHeight;
    setLoadingEarlierHere(true);
    try {
      await onLoadEarlier();
    } catch (error) {
      heightBeforeEarlier.current = undefined;
      console.error("Loading earlier messages failed:", error);
      if (!isUnauthenticatedError(error)) {
        reportFailure("Could not load earlier messages", messageOf(error));
      }
    } finally {
      setLoadingEarlierHere(false);
    }
  };
  const jumpToFirstUnread = async (): Promise<void> => {
    if (seekingUnread || loadingEarlier) return;
    wantJumpToUnread.current = true;
    if (!earlierUnread) return;
    if (onLoadToUnread === undefined) {
      await loadEarlier();
      return;
    }
    setSeekingUnread(true);
    try {
      await onLoadToUnread();
    } catch (error) {
      wantJumpToUnread.current = false;
      console.error("Loading earlier unread messages failed:", error);
      if (!isUnauthenticatedError(error)) {
        reportFailure("Could not load earlier unread messages", messageOf(error));
      }
    } finally {
      setSeekingUnread(false);
    }
  };
  const markAllRead = async (): Promise<void> => {
    if (markingRead || last === 0) return;
    const targetSeq = last;
    setMarkingRead(true);
    try {
      await onSeen(targetSeq);
      setAcknowledgedReadSeq((prev) => Math.max(prev, targetSeq));
      setSeenSeq((prev) => Math.max(prev, targetSeq));
    } catch (error) {
      if (!isUnauthenticatedError(error)) {
        reportFailure("Could not mark messages as read", messageOf(error));
      }
    } finally {
      setMarkingRead(false);
    }
  };
  const jumpToEnd = (): void => box.current?.scrollTo({ top: box.current.scrollHeight });
  const busyLoadingEarlier = loadingEarlier || seekingUnread;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {earlierUnread && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-amber-200/80 bg-amber-50/85 px-4 py-2 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/45 dark:text-amber-100"
        >
          <p className="flex min-w-0 items-center gap-1.5 font-medium">
            {hasUnloadedMention && (
              <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-md bg-red-600 text-[10px] leading-none font-bold text-white">
                @
              </span>
            )}
            <span className="break-words">
              {hasUnloadedMention
                ? "Unread messages start earlier in this conversation, including a mention."
                : "Unread messages start earlier in this conversation."}
            </span>
          </p>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
              disabled={busyLoadingEarlier || markingRead}
              onClick={() => void jumpToFirstUnread()}
            >
              {seekingUnread ? "Loading unread…" : "Jump to first unread"}
            </button>
            <button
              type="button"
              className={`${QUIET_BUTTON} px-2 py-1 text-xs`}
              disabled={markingRead || busyLoadingEarlier}
              onClick={() => void markAllRead()}
            >
              {markingRead ? "Marking…" : "Mark all read"}
            </button>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={box} onScroll={onScroll} data-message-scroller className="relative h-full overflow-y-auto overscroll-contain pb-2">
          {top}
          {head}
          {timeline.hasEarlier ? (
            <div
              ref={preambleRef}
              className={`px-4 pb-3 text-center text-xs break-words text-ink-400 ${top === undefined && head === undefined ? "pt-6" : "pt-3"}`}
            >
              <button type="button" className={QUIET_BUTTON} disabled={busyLoadingEarlier} onClick={() => void loadEarlier()}>
                {busyLoadingEarlier ? "Loading…" : "Load earlier messages"}
              </button>
            </div>
          ) : head === undefined && welcome !== undefined ? (
            <div ref={preambleRef}>{welcome}</div>
          ) : head === undefined && (top === undefined || timeline.messages.length === 0) ? (
            <div
              ref={preambleRef}
              className={`px-4 pb-3 text-center text-xs break-words text-ink-400 ${top === undefined ? "pt-6" : "pt-4"}`}
            >
              {timeline.messages.length === 0 ? `Nothing has been said in ${title} yet.` : `This is the start of ${title}.`}
            </div>
          ) : null}
          <ol ref={list} aria-label={`Messages in ${title}`}>
            {items.flatMap((item) => {
              const itemSeq =
                item.kind === "chat"
                  ? item.message.conv_seq
                  : item.kind === "activity"
                    ? item.entry.message.conv_seq
                    : (item.entries[0]?.message.conv_seq ?? 0);
              const row =
                item.kind === "chat" ? (
                  <ChatRow
                    key={item.message.id}
                    message={item.message}
                    sender={actors.get(item.message.sender_id)}
                    actors={actors}
                    me={me}
                    continued={item.continued}
                    mentionsMe={item.message.mentions.includes(myId)}
                    myId={myId}
                    isLatestOwnReceiptMessage={item.message.id === latestReceiptMsgId}
                    originTasks={tasksByOrigin.get(item.message.id)}
                    threads={threads}
                    enclosingThreadHash={enclosingThreadHash}
                    located={locatedSeq === item.message.conv_seq}
                    debugOpen={debugMessageId === item.message.id}
                    onDebug={onDebug}
                    receiptsOpen={activeReceiptsMessage?.id === item.message.id}
                    onReceipts={openReceiptsDialog}
                    coarsePointer={coarsePointer}
                    touchSelected={touchActiveSeq === item.message.conv_seq}
                    onTouchSelect={toggleTouchActiveSeq}
                    onUserBodyResize={onUserBodyResize}
                  />
                ) : item.kind === "activity" ? (
                  <ActivityRow
                    key={item.entry.message.id}
                    entry={item.entry}
                    debugMessageId={debugMessageId}
                    onDebug={onDebug}
                    coarsePointer={coarsePointer}
                    touchActiveSeq={touchActiveSeq}
                    onTouchSelect={toggleTouchActiveSeq}
                  />
                ) : (
                  <ActivityGroupRows
                    key={item.id}
                    id={item.id}
                    entries={item.entries}
                    summary={item.summary}
                    latestAt={item.latestAt}
                    debugMessageId={debugMessageId}
                    onDebug={onDebug}
                    coarsePointer={coarsePointer}
                    touchActiveSeq={touchActiveSeq}
                    onTouchSelect={toggleTouchActiveSeq}
                  />
                );
              const out: ReactNode[] = [];
              if (item.dayDivider !== undefined) {
                out.push(
                  <li
                    key={`day:${itemSeq}`}
                    data-day-divider={item.dayDivider}
                    className="flex items-center gap-3 px-4 pt-3 pb-1 text-[11px] font-medium text-ink-400 select-none dark:text-ink-500"
                  >
                    <span aria-hidden="true" className="h-px flex-1 bg-ink-200/80 dark:bg-ink-800" />
                    <span>{item.dayDivider}</span>
                    <span aria-hidden="true" className="h-px flex-1 bg-ink-200/80 dark:bg-ink-800" />
                  </li>,
                );
              }
              if (item.startsNew) {
                out.push(
                  <li key="new" ref={newLine} className="flex items-center gap-2 px-4 pt-2 text-xs font-semibold text-red-600">
                    <span className="h-px flex-1 bg-red-300 dark:bg-red-800" />
                    New
                    <span className="h-px flex-1 bg-red-300 dark:bg-red-800" />
                  </li>,
                );
              }
              out.push(row);
              return out;
            })}
          </ol>
        </div>
        {!atBottom && (
          <button
            type="button"
            onClick={jumpToEnd}
            className={`absolute bottom-3 left-1/2 inline-flex h-6 max-w-[calc(100%-1rem)] -translate-x-1/2 items-center truncate rounded-md px-2.5 text-xs font-medium whitespace-nowrap shadow-md ring-1 ${
              last > seenSeq
                ? "bg-signal-600 text-white ring-signal-700"
                : "bg-white text-ink-700 ring-ink-300 dark:bg-ink-800 dark:text-ink-200 dark:ring-ink-600"
            }`}
          >
            {last > seenSeq ? "New messages ↓" : "Jump to the newest ↓"}
          </button>
        )}
      </div>
      <MessageReceiptsDialog
        message={activeReceiptsMessage}
        myId={myId}
        actors={actors}
        openerRef={receiptsOpenerRef}
        onClose={closeReceiptsDialog}
      />
    </div>
  );
}
