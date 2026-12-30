import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import type { ActorDto, ConversationDto, MessageDto, ReceiptDto, TaskDto, TaskReportDto } from "@pier/shared/protocol";
import {
  AgentTag,
  ALERT_TEXT,
  ANSWER_BUTTON,
  AskedOfYou,
  DECLINE_BUTTON,
  CHIP,
  Icon,
  LINK,
  MESSAGE_ROW,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUESTION_BOX,
  QUIET_BUTTON,
  TONE,
  Working,
} from "@pier/design/bits";
import { PierMark } from "@pier/design/brand";
import { type MenuAction, ModalDialog, MoreMenu, reportFailure, Tip, toasts } from "@pier/design/kit";

import { fingerTriggerTitle } from "../agents/fingerCard.ts";
import { isUnauthenticatedError } from "../api/client.ts";

import {
  buildTimelineItems,
  formatHourMinute,
  isRelease,
  parseJoinEvent,
  visibleOriginTasks,
  type ActivityEntry,
  type EventEntry,
  type ProjectionEntry,
} from "../messages/activity.ts";
import {
  anchoredScrollTop,
  atEnd,
  captureScrollAnchor,
  endInView,
  heldAtSteadyRow,
  initialTargetLineTop,
  isShown,
  trackPlace,
  type ScrollAnchorSnapshot,
} from "../messages/listEnd.ts";
import { messageText } from "../messages/docReview.ts";
import { Markdown, type MarkdownMentionOptions } from "../messages/Markdown.tsx";
import { everyoneMentionOf, mentionedActorsForMessage } from "../messages/pierRefs.ts";
import { PaintGroupsContext } from "../messages/paintGroups.ts";
import { calendarDayKey, formatFullDateTime, formatTime } from "../time.ts";
import {
  buildReceiptDetails,
  latestOwnReceiptMessageId,
  ownMessageReceipts,
  thinkingInThread,
  unansweredBroadcast,
} from "../messages/receipts.ts";
import { repoPullLine } from "../messages/repoPullLine.ts";
import {
  describeThreadLink,
  threadWorkNotOnAvatars,
  type ThreadLinkPresentation,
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
import { liveRequests } from "../messages/ownerRequests.ts";
import { LiveRequestsContext, RequestFooter } from "./RequestCard.tsx";
import { mayAnswer, mayDecideApproval, waitsOnMeNow } from "../tasks/board.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { requestKeyForTask, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { Avatar } from "./Avatar.tsx";
import { DiscussionDocLink } from "./DiscussionDocLink.tsx";
import { Who, WhoText } from "./Who.tsx";
import { MemberFingerPopover } from "./MemberFingerCard.tsx";
import { MessageRefsProvider, useReferenceActions } from "./References.tsx";
import { SavedIdsContext, useSavedIds, useSaveActions } from "./savedActions.ts";
import {
  messageOf,
  useCoarsePointer,
  useCompactViewport,
  useDisplayTimeZone,
  useInbox,
  usePageVisible,
  useSession,
  useTimelineTasks,
} from "./session.ts";
import { keepLongRepliesPainted } from "./longReplyPaint.ts";
import { measureRenderedRows, measureRowsInView, measureScrollBox } from "./listRows.ts";
import { ImageSizesContext } from "./Attachments.tsx";
import { UnsentDraft } from "./Composer.tsx";
import { CollapsibleMessageBody, MessageTime, RowTime } from "./MessageBody.tsx";
import { useStayAtEnd } from "./stayAtEnd.ts";
import { canceledReminder } from "../messages/followUps.ts";
import { CanceledReminder, FollowUpRow, showsFollowUp } from "./FollowUpRow.tsx";
import { ActivitySummary, flashRow, JumpDown, RevealSeqContext, TaskUpdate, TaskWaitUpdate, useActivityFold } from "./TaskUpdates.tsx";
import { ReleaseGroup, ReleaseRow } from "./ReleaseRows.tsx";
import type { PrState } from "../messages/prEvents.ts";
import { usePaneCovered } from "./PaneContext.ts";
import { ReceiptAvatars, ReceiptWaitLine, UnwokenHint, useUnwokenMessage } from "./ReceiptAvatars.tsx";
import { ReplyBar } from "./ReplyBar.tsx";
import { scrollItself } from "./pageScroll.ts";
import { useRequestsGuard } from "./requestGuard.ts";
import { rowThread, sameRow, TimelineTasksContext, type RowThread, type ThreadControls } from "./rowThread.ts";
import { ShortTaskLines } from "./ShortTaskLines.tsx";
import { TaskLink, TaskSidebarContext } from "./TaskLink.tsx";
import { answerButtonLabel, questionsAsked } from "../tasks/questionCard.ts";
import { offeredOptions } from "../tasks/waitingOptions.ts";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";
import { AllContextButton } from "./decisionContextOpen.tsx";
import { DocChangeLines } from "./DocChangeLines.tsx";
import { InsetRowResizeContext } from "./InsetRow.tsx";
import { PanelRow } from "./PanelRow.tsx";

function isInteractiveRowTarget(target: EventTarget | null, row: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest(
    'a, button, input, textarea, select, summary, label, iframe, [role="button"], [role="menuitem"], [data-doc-change-lines]',
  );
  return hit !== null && hit !== row;
}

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

/** "⋯" action menu for a message or event row: copy text/link/reference, what refers to it, and sender receipts. */
export function MessageMoreMenu({
  message,
  selected,
  onReceipts,
  copyText,
  copyLink,
  refTarget,
  variant = "row",
}: {
  readonly message: MessageDto;
  readonly selected?: boolean;
  readonly onReceipts?: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
  readonly copyText?: string | undefined;
  readonly copyLink?: { readonly hash: string; readonly label?: string | undefined } | undefined;
  /** The target of the conversation the message is in, where it differs from the list's (a thread's root message). */
  readonly refTarget?: string | undefined;
  readonly variant?: MoreMenuVariant;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const referenceActions = useReferenceActions(message, refTarget, triggerRef, copyMessageClipboard);
  const actions: MenuAction[] = [...useSaveActions(message)];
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
  actions.push(...referenceActions);
  if (onReceipts !== undefined) {
    actions.push({
      label: "Receipts",
      handsOffFocus: true,
      onSelect: () => onReceipts(message, triggerRef.current),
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
        : "text-ink-500 hover:text-ink-700 data-popup-open:text-ink-700 dark:text-ink-400 dark:hover:text-ink-200 dark:data-popup-open:text-ink-200"
    }`;
  } else if (variant === "touchBar") {
    triggerClassName = `size-6 ${
      selected ? "bg-ink-100 text-ink-900 dark:bg-ink-800 dark:text-ink-100" : "text-ink-500 dark:text-ink-400"
    }`;
  } else {
    const spacing = `${MESSAGE_ROW.menu} ${variant === "compact" ? "size-6 -my-1 self-start" : "size-6 -my-0.5 self-start"}`;
    triggerClassName = `${spacing} ${
      selected
        ? "bg-ink-100 text-ink-900 opacity-100 dark:bg-ink-800 dark:text-ink-100"
        : variant === "compact"
          ? "opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100"
          : "opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:text-ink-500 pointer-coarse:opacity-100 dark:pointer-coarse:text-ink-400"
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

const THREAD_CHIP = `${CHIP} max-w-full min-w-0 gap-1 no-underline transition-colors`;

/** On a message without replies: the hover or tap action that starts a thread. A thread with replies has a `ReplyBar`. */
function ThreadLink({
  seq,
  presentation,
  thread: { open, href },
  starterPlacement = "toolbar",
}: {
  readonly seq: number;
  readonly presentation: ThreadLinkPresentation;
  readonly thread: Pick<RowThread, "open" | "href">;
  readonly starterPlacement?: "toolbar" | "touchBar" | "row";
}) {
  if (href === undefined) return null;
  return (
    <a
      href={href}
      data-thread-trigger={seq}
      data-thread-tone={presentation.tone}
      aria-label={presentation.tone === "starter" ? undefined : `${presentation.ariaLabel ?? presentation.label}. View thread #${seq}`}
      data-pane-link="thread"
      aria-current={open ? "true" : undefined}
      className={
        starterPlacement === "touchBar"
          ? `${THREAD_CHIP} bg-paper text-ink-700 ring-line active:bg-ink-100 dark:text-ink-200 dark:active:bg-ink-800`
          : `${starterPlacement === "row" ? "-my-0.5 " : ""}inline-flex items-baseline gap-1 rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-ink-600 no-underline transition-colors hover:bg-ink-100 hover:text-ink-900 dark:text-ink-300 dark:hover:bg-ink-700/70 dark:hover:text-ink-100`
      }
    >
      {/* Centered by itself, so that the link stands on the line of its words, not of its icon. */}
      <Icon name="thread" className={starterPlacement === "touchBar" ? "size-3 text-ink-400 dark:text-ink-400" : "size-3.5 self-center text-ink-400 dark:text-ink-400"} />
      <span>{presentation.label}</span>
    </a>
  );
}

/** Pulsing beacon beside `ThreadLink` when one or more agents are actively working inside `#channel:seq`. */
function ThreadWorkingIndicator({ working, href }: { readonly working: ThreadWorkingSummary; readonly href: string | undefined }) {
  if (href === undefined) return null;
  return (
    <a
      href={href}
      data-thread-working={working.seq}
      title={working.label}
      data-pane-link="thread"
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-[11px] font-medium text-ink-600 no-underline transition-colors hover:text-ink-900 dark:text-ink-300 dark:hover:text-ink-100"
    >
      <Working label={working.label} />
      <span className="truncate">{working.inlineText}</span>
    </a>
  );
}

/** Events can be the roots of existing threads, including those with updates but no chat replies. */
function EventThreadLink({ message, threads }: { readonly message: MessageDto; readonly threads: ThreadControls }) {
  const counts = threads.counts(message);
  if (counts.totalEntries === 0) return null;
  const seq = message.conv_seq;
  const presentation = describeThreadLink({
    counts,
    inbox: threads.inbox?.(seq),
    open: threads.open === seq,
    hasOriginTasks: false,
    hasWorkingRun: threads.working?.(seq) !== undefined,
  });
  return <ThreadLink seq={seq} presentation={presentation} thread={{ open: threads.open === seq, href: threads.href(seq) }} starterPlacement="row" />;
}

function EventRow({
  entry,
  phoneChannel,
  locate,
  onUserBodyResize,
  threads,
  inThread,
  coarsePointer,
  touchSelected,
  onTouchSelect,
}: {
  readonly entry: EventEntry;
  readonly phoneChannel?: boolean | undefined;
  readonly locate?: LocateMessageRequest | undefined;
  readonly onUserBodyResize: () => void;
  readonly threads: ThreadControls | undefined;
  readonly inThread: boolean;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  // What the system says about a conversation: a mention joining someone, a Task transition, a Doc version, a due pier wake, a Run that failed.
  const { message, failure, wait, release } = entry;
  const reminder = phoneChannel ? canceledReminder(entry.follow) : undefined;
  const reveal = reminder && locate && (locate.seq === message.conv_seq || locate.seq === entry.follow?.absorbedSeq) ? locate.nonce : undefined;
  const { expanded, anchor, toggle } = useActivityFold(onUserBodyResize, { reveal });
  const menu = (
    <MessageMoreMenu
      message={message}
      variant={coarsePointer ? "touchBar" : "compact"}
    />
  );
  if (message.panel !== undefined) {
    const panelMenu = <MessageMoreMenu message={message} copyText={message.content} variant={coarsePointer ? "quietTouch" : "compact"} />;
    return <PanelRow message={message} panel={message.panel} anchor={anchor} menu={panelMenu} onResize={onUserBodyResize} />;
  }
  if (release) {
    return <ReleaseRow release={release} message={message} menu={menu} coarsePointer={coarsePointer} onUserBodyResize={onUserBodyResize} />;
  }
  if (reminder) {
    return (
      <li ref={anchor} data-conv-seq={message.conv_seq} data-reply-seq={entry.follow?.absorbedSeq} className="px-3">
        <CanceledReminder reminder={reminder} message={message} expanded={expanded} toggle={toggle} menu={menu} />
      </li>
    );
  }
  const join = parseJoinEvent(message.content);
  const serverLine = inThread && message.by_server === true;
  const pull = serverLine ? repoPullLine(message.content) : undefined;
  // One with a thread, such as the day's record of merged pull requests, is read by itself: in line with the messages, and as far from the row above as a release.
  const threaded = threads !== undefined && threads.counts(message).totalEntries > 0;
  return (
    <li
      ref={anchor}
      data-conv-seq={message.conv_seq}
      // The reply this request shows in place of its own row, so a link to the reply finds it here.
      data-reply-seq={entry.handoff?.absorbed === true ? entry.handoff.reply?.seq : entry.follow?.absorbedSeq}
      onClick={
        coarsePointer && onTouchSelect !== undefined
          ? (event) => {
              if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
              onTouchSelect(message.conv_seq);
            }
          : undefined
      }
      className={`group ${MESSAGE_ROW.row} px-3 text-xs text-ink-600 sm:px-4 dark:text-ink-300 ${failure || wait || entry.follow?.start ? "py-1.5" : "py-0.5"} ${threaded ? "pt-3.5 @3xl/messages:px-6" : ""} ${
        touchSelected ? "bg-ink-100/70 dark:bg-ink-800/40" : ""
      }`}
    >
      {wait ? (
        <TaskWaitUpdate wait={wait} handoff={entry.handoff} message={message} expanded={expanded} toggle={toggle} rowRef={anchor} onResize={onUserBodyResize} />
      ) : showsFollowUp(entry.follow) ? (
        <FollowUpRow follow={entry.follow} message={message} said={entry.said ?? message.content} />
      ) : (
        <>
          <span aria-hidden="true" className={MESSAGE_ROW.mark}>
            {serverLine ? (
              <PierMark className="size-3.5 opacity-70" />
            ) : failure === "stopped" ? (
              <Icon name="alert" className={`size-5 ${ALERT_TEXT}`} />
            ) : failure === "retrying" ? (
              <Icon name="clock" className="size-4 text-ink-500 dark:text-ink-300" />
            ) : (
              <span className="mt-1.5 size-1 rounded-full bg-ink-300 dark:bg-ink-600" />
            )}
          </span>
          {/* One run of text, with its time inside it. On one line, the time and a thread's link stand after it. */}
          <div className={MESSAGE_ROW.words}>
            <div className="break-words whitespace-pre-line @line/messages:flex @line/messages:items-baseline @line/messages:gap-2">
              <span className="@line/messages:min-w-0">
              {/* What the server recorded on its own is its own line, not the actor it is stored under. */}
              <span className={serverLine ? "sr-only" : "font-medium text-ink-500 dark:text-ink-400"}>
                {message.by_server === true ? "Pier server" : <Who handle={message.sender_handle} />}
              </span>{" "}
              {pull ? (
                <>
                  {pull.action} <a className={LINK} href={pull.url} target="_blank" rel="noreferrer">#{pull.number}</a>{pull.rest}
                </>
              ) : serverLine ? (
                // GitHub titles and logins are plain text. A handle in one names nobody in Pier.
                message.content
              ) : failure !== undefined ? (
                <>
                  <strong className={failure === "stopped" ? ALERT_TEXT : ""}>Run failed</strong>
                  {message.content.slice("Run failed".length)}
                </>
              ) : join === undefined ? (
                <WhoText text={entry.said ?? message.content} />
              ) : (
                <>
                  added{" "}
                  {join.handles.map((handle, index) => (
                    <Fragment key={handle}>
                      {index > 0 && ", "}
                      <Who handle={handle} className="font-medium text-ink-600 dark:text-ink-300" />
                    </Fragment>
                  ))}{" "}
                  to <span className="font-medium text-ink-500 dark:text-ink-400">#{join.channel}</span>
                </>
              )}
              </span>{" "}
              <span className="@line/messages:contents"><span className="@line/messages:hidden">· </span><RowTime at={message.created_at} /></span>
              {message.thread_deleted ? (
                <>
                  <UnsentDraft draftKey={`${message.conversation_id}:${message.conv_seq}`} deleted />
                  {threads?.draftParent && <UnsentDraft draftKey={`${threads.draftParent}:${message.conv_seq}`} legacy deleted />}
                </>
              ) : threads && <EventThreadLink message={message} threads={threads} />}
            </div>
            <DocChangeLines changes={message.doc_changes} label="Docs changed for this message" />
          </div>
        </>
      )}
      {(!coarsePointer || touchSelected) && menu}
    </li>
  );
}

function ProjectionRow({
  entry,
  coarsePointer,
  touchSelected,
  onTouchSelect,
  onUserBodyResize,
}: {
  readonly entry: ProjectionEntry;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onUserBodyResize: () => void;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const { me, taskDrafts } = useSession();
  const openTaskSidebar = useContext(TaskSidebarContext);
  const { message, parsed, liveTask, activeWaiting, waitingOnMe } = entry;
  const { expanded, anchor, toggle } = useActivityFold(onUserBodyResize, { initiallyExpanded: activeWaiting });

  const activeNote = activeWaiting && liveTask !== undefined ? (liveTask.waiting_note ?? parsed.detail) : undefined;
  const wholeNote = liveTask?.waiting_action != null || (liveTask?.waiting_options?.length ?? 0) > 0;
  const activePrompt = useMemo(
    () => (activeNote === undefined ? { headline: null, full: null, hasMore: false } : splitWaitingPrompt(activeNote, { whole: wholeNote })),
    [activeNote, wholeNote],
  );

  if (activeWaiting && liveTask !== undefined) {
    const answerable = mayAnswer(liveTask, me.handle);
    const mayDecide = mayDecideApproval(liveTask);
    const options = offeredOptions(liveTask, { answerable, mayDecide });
    const actionable = waitingOnMe || answerable || mayDecide;
    const waitsNow = waitsOnMeNow(liveTask, me.handle);
    const request = requestKeyForTask(liveTask);
    const heading = waitingHeading(liveTask, message.sender_handle);
    const shownPrompt = expanded ? activePrompt.full : activePrompt.headline;

    const asked = questionsAsked(liveTask);
    const question = asked === 1 ? liveTask.waiting_questions?.[0]?.text : undefined;
    const openReply = (choice: TaskReplyChoice | undefined): void => {
      taskDrafts.chooseDecision(liveTask.ref, choice, request);
      taskDrafts.askToOpen(liveTask.ref, request);
      if (openTaskSidebar !== undefined) openTaskSidebar(liveTask.ref);
      else navigateHash(hashForTarget(liveTask.ref), "push");
    };

    return (
      <li
        data-conv-seq={message.conv_seq}
        ref={anchor}
        data-projection-waiting={liveTask.ref}
        data-request-card={request ?? ""}
        onClick={
          coarsePointer && onTouchSelect !== undefined
            ? (event) => {
                if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
                onTouchSelect(message.conv_seq);
              }
            : undefined
        }
        className={`group ${MESSAGE_ROW.row} px-3 py-2 sm:px-4 ${
          touchSelected ? "bg-ink-100/70 dark:bg-ink-800/40" : ""
        }`}
      >
        <span aria-hidden="true" className={`${MESSAGE_ROW.mark} pt-1 max-sm:hidden`}>
          <span className={`grid size-5 place-items-center rounded-full text-sm font-bold ${TONE.neutral}`}>?</span>
        </span>
        <div
          className={`min-w-0 flex-1 ${actionable ? QUESTION_BOX.yours : QUESTION_BOX.others}`}
        >
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs @2xl/messages:flex-nowrap">
            <span className="min-w-0 flex-1 break-words @2xl/messages:max-w-[55%] @2xl/messages:flex-none">
              <span className={`mr-1.5 font-semibold ${actionable ? "text-you" : "text-ink-800 dark:text-ink-200"}`}>
                <WhoText text={heading} />
              </span>
              <MessageTime at={message.created_at} />
            </span>
            <span className="order-last basis-full truncate text-ink-600 @2xl/messages:order-none @2xl/messages:flex-1 dark:text-ink-300">
              {liveTask.title}
            </span>
            <TaskLink taskRef={liveTask.ref} data-pier-ref={liveTask.ref} title={liveTask.title} className={`${OUTLINE_BUTTON} shrink-0 gap-1 px-2`}>
              Open Task {liveTask.ref}<Icon name="next" className="size-3.5" />
            </TaskLink>
          </p>
          {question && <p className={`${QUESTION_BOX.title} mt-2`}>{waitsNow ? <AskedOfYou text={question} /> : question}</p>}
          {shownPrompt !== null && (
            <div className="request-prose mt-1.5">
              <Markdown chat text={shownPrompt} tldr={!actionable} requestLead={actionable && asked !== 1} youDot={waitsNow && asked !== 1} deferBlocks />
            </div>
          )}
          {(answerable || mayDecide || activePrompt.hasMore || shownPrompt !== null) && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {options.length > 0 && (
                <WaitingOptionButtons task={liveTask} options={options} onOther={() => openReply(answerable ? "answer" : "approve")} />
              )}
              {answerable && options.length === 0 && (
                <button
                  type="button"
                  className={ANSWER_BUTTON}
                  onClick={() => openReply(asked === 0 ? "answer" : undefined)}
                >
                  {answerButtonLabel(asked)}
                </button>
              )}
              {mayDecide && options.length === 0 && (
                <>
                  <button
                    type="button"
                    className={ANSWER_BUTTON}
                    onClick={() => openReply("approve")}
                  >
                    Approve…
                  </button>
                  <button
                    type="button"
                    className={DECLINE_BUTTON}
                    onClick={() => openReply("decline")}
                  >
                    Decline…
                  </button>
                  <button
                    type="button"
                    className={`${QUIET_BUTTON} px-2.5 py-1 text-xs`}
                    title="Discuss it first: nothing is approved, and the agent can ask again"
                    onClick={() => openReply("discuss")}
                  >
                    Discuss…
                  </button>
                </>
              )}
              <AllContextButton task={liveTask} className="ml-auto" />
              {activePrompt.hasMore && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={toggle}
                  className={`${QUIET_BUTTON} px-1`}
                >
                  {expanded ? "Show less" : "Show full request"}
                </button>
              )}
            </div>
          )}
        </div>
        {(!coarsePointer || touchSelected) && (
          <MessageMoreMenu
            message={message}
            variant={coarsePointer ? "touchBar" : "compact"}
          />
        )}
      </li>
    );
  }

  return (
    <li
      ref={anchor}
      data-conv-seq={message.conv_seq}
      data-folded-seqs={entry.folded?.join(" ")}
      onClick={
        coarsePointer && onTouchSelect !== undefined
          ? (event) => {
              if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
              onTouchSelect(message.conv_seq);
            }
          : undefined
      }
      className={`group ${MESSAGE_ROW.row} px-3 py-1.5 sm:px-4 ${
        touchSelected ? "bg-ink-100/70 dark:bg-ink-800/40" : ""
      }`}
    >
      <TaskUpdate entry={entry} expanded={expanded} toggle={toggle} />
      {(!coarsePointer || touchSelected) && (
        <MessageMoreMenu
          message={message}
          variant={coarsePointer ? "touchBar" : "compact"}
        />
      )}
    </li>
  );
}

function ActivityRow({
  entry,
  phoneChannel,
  locate,
  threads,
  inThread,
  coarsePointer,
  touchActiveSeq,
  onTouchSelect,
  onUserBodyResize,
}: {
  readonly entry: ActivityEntry;
  readonly phoneChannel?: boolean;
  readonly locate?: LocateMessageRequest | undefined;
  readonly threads: ThreadControls | undefined;
  readonly inThread: boolean;
  readonly coarsePointer: boolean;
  readonly touchActiveSeq: number | undefined;
  readonly onUserBodyResize: () => void;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const touchSelected = touchActiveSeq === entry.message.conv_seq;
  return entry.kind === "projection" ? (
    <ProjectionRow
      key={entry.activeWaiting ? entry.liveTask?.waiting_event_id ?? "active" : "history"}
      entry={entry}
      onUserBodyResize={onUserBodyResize}
      coarsePointer={coarsePointer}
      touchSelected={touchSelected}
      onTouchSelect={onTouchSelect}
    />
  ) : (
    <EventRow
      threads={threads}
      inThread={inThread}
      entry={entry}
      phoneChannel={phoneChannel}
      locate={locate}
      onUserBodyResize={onUserBodyResize}
      coarsePointer={coarsePointer}
      touchSelected={touchSelected}
      onTouchSelect={onTouchSelect}
    />
  );
}

function ActivityGroupRows({
  entries,
  summary,
  prs,
  latestAt,
  threads,
  inThread,
  coarsePointer,
  touchActiveSeq,
  onTouchSelect,
  onUserBodyResize,
  locate,
}: {
  readonly entries: readonly ActivityEntry[];
  readonly summary: string;
  readonly prs: readonly PrState[] | undefined;
  readonly latestAt: string;
  /** The message a link asks to be shown: when it is one of these, they are unfolded for it once, so it can be. */
  readonly locate: LocateMessageRequest | undefined;
  readonly threads: ThreadControls | undefined;
  readonly inThread: boolean;
  readonly coarsePointer: boolean;
  readonly touchActiveSeq: number | undefined;
  readonly onUserBodyResize: () => void;
  readonly onTouchSelect: ((seq: number) => void) | undefined;
}) {
  const reveal = locate && entries.some((entry) => entry.message.conv_seq === locate.seq) ? locate.nonce : undefined;
  const releases = entries.every(isRelease);
  const fold = useActivityFold(onUserBodyResize, { reveal, scrollOnOpen: releases });
  if (releases) {
    return (
      <ReleaseGroup
        entries={entries}
        summary={summary}
        fold={fold}
        coarsePointer={coarsePointer}
        onUserBodyResize={onUserBodyResize}
        menu={(message) => <MessageMoreMenu message={message} variant={coarsePointer ? "touchBar" : "compact"} />}
      />
    );
  }
  const { expanded, anchor, toggle } = fold;
  return (
    <>
      <li ref={anchor} data-conv-seq={expanded ? undefined : entries[0]?.message.conv_seq} className="flex gap-2.5 px-3 py-0.5 sm:gap-3 sm:px-4">
        <ActivitySummary
          entries={entries}
          summary={summary}
          prs={prs}
          latestAt={latestAt}
          expanded={expanded}
          toggle={toggle}
        />
        {/* As wide as the menu of the rows around it, so their times line up. */}
        {!coarsePointer && <span aria-hidden="true" className="w-6 shrink-0" />}
      </li>
      {expanded && entries.map((entry) => (
        <ActivityRow
          key={entry.message.id}
          threads={threads}
          inThread={inThread}
          entry={entry}
          onUserBodyResize={onUserBodyResize}
          coarsePointer={coarsePointer}
          touchActiveSeq={touchActiveSeq}
          onTouchSelect={onTouchSelect}
        />
      ))}
    </>
  );
}

/**
 * For a message's words on a touch screen, whose taps the row answers. A browser gives a tap near several things that
 * take one to the innermost, so without this the name above the words or the Task below them got it. It goes on to the row.
 */
const takeTap = (): void => undefined;

interface ChatRowProps {
  readonly message: MessageDto;
  readonly sender: ActorDto | undefined;
  readonly actors: ReadonlyMap<string, ActorDto>;
  readonly me: Pick<ActorDto, "id" | "handle">;
  readonly channel: boolean;
  readonly phoneChannel: boolean;
  /** Shown without its sender's name, under the message before it. */
  readonly continued: boolean;
  /** Set on the first unread message: where its "New" is. */
  readonly newLine: RefObject<HTMLSpanElement | null> | undefined;
  /** The reader's time zone and today's date, by which the row writes its times. */
  readonly day: string;
  readonly mentionsMe: boolean;
  readonly myId: string;
  readonly isLatestOwnReceiptMessage: boolean;
  readonly unwokenMessageId: string | undefined;
  readonly originTasks: readonly TaskDto[] | undefined;
  readonly tasksFresh: boolean;
  readonly thread: RowThread | undefined;
  /** Optional fragment link for copying a link to the enclosing thread when inside `Thread.tsx`. */
  readonly enclosingThreadHash?: string | undefined;
  readonly located: boolean;
  readonly receiptsOpen: boolean;
  readonly onReceipts?: ((message: MessageDto, opener?: HTMLElement | null) => void) | undefined;
  readonly coarsePointer: boolean;
  readonly touchSelected: boolean;
  readonly onTouchSelect?: ((seq: number) => void) | undefined;
  readonly onUserBodyResize?: (() => void) | undefined;
}

function NewMark({ at }: { readonly at: RefObject<HTMLSpanElement | null> }) {
  return <span ref={at} data-new-divider className={MESSAGE_ROW.unread}>New</span>;
}

const ChatRow = memo(function ChatRow({
  message,
  sender,
  actors,
  me,
  channel,
  phoneChannel,
  continued,
  newLine,
  mentionsMe,
  myId,
  isLatestOwnReceiptMessage,
  unwokenMessageId,
  originTasks,
  tasksFresh,
  thread,
  enclosingThreadHash,
  located,
  receiptsOpen,
  onReceipts,
  coarsePointer,
  touchSelected,
  onTouchSelect,
  onUserBodyResize,
}: ChatRowProps) {
  const rowRef = useRef<HTMLLIElement>(null);
  const agent = sender?.kind === "agent";
  const text = messageText(message);
  const review = message.doc_review;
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
  const threadOpen = thread?.open === true;
  const ownReceipts = useMemo(() => ownMessageReceipts(message, myId), [message, myId]);
  const inlineReceipts = isLatestOwnReceiptMessage ? ownReceipts : undefined;
  const showHint = message.id === unwokenMessageId;
  const rowOnReceipts = ownReceipts !== undefined ? onReceipts : undefined;
  const highlight = located
    ? "bg-ink-200/70 ring-1 ring-line ring-inset dark:bg-ink-700/70"
    : threadOpen
      ? "bg-ink-100 dark:bg-ink-800"
      : touchSelected
        ? "bg-ink-100/70 dark:bg-ink-800/45"
        : "hover:bg-ink-100/60 dark:hover:bg-ink-800/35";
  const hasOriginTasks = originTasks !== undefined && originTasks.length > 0;
  const threadWorkingAll = thread?.working;
  // The owner sees a called agent at work in this thread as a thinking receipt avatar, so not again beside it (T-948).
  const { me: viewer } = useSession();
  const avatarsShowWork = inlineReceipts !== undefined && viewer.kind === "human" && viewer.role === "owner";
  const threadWorking = avatarsShowWork
    ? threadWorkNotOnAvatars(threadWorkingAll, new Set(thinkingInThread(inlineReceipts, threadWorkingAll?.runIds).keys()))
    : threadWorkingAll;
  const threadPresentation =
    thread === undefined
      ? undefined
      : describeThreadLink({
          counts: thread.counts,
          inbox: thread.inbox,
          open: threadOpen,
          hasOriginTasks,
          hasWorkingRun: threadWorkingAll !== undefined,
          hasReport: thread.summary?.preview?.report !== undefined,
        });
  const isStarterThread = thread?.readOnly === false && threadPresentation?.tone === "starter";
  const threadHref = thread?.href;
  const hasPersistentThreadLink =
    threadHref !== undefined && threadPresentation !== undefined && threadPresentation.tone !== "starter";
  const threadCopyHref = thread?.copyHref;
  const copyLink =
    threadCopyHref !== undefined
      ? { hash: threadCopyHref, label: "Copy thread link" }
      : enclosingThreadHash !== undefined
        ? { hash: enclosingThreadHash, label: "Copy thread link" }
        : undefined;
  // On a phone a message with replies opens its thread wherever it is tapped (T-655).
  // On a phone channel, continuation lines keep their own visible menu even without a reply bar.
  const menuBesideText = phoneChannel && continued && !hasPersistentThreadLink;
  const showTouchActionRow =
    coarsePointer && (touchSelected || receiptsOpen) && (isStarterThread || continued) && !hasPersistentThreadLink;
  const tapOpensThread = coarsePointer && hasPersistentThreadLink;

  const onRowClick =
    tapOpensThread || (coarsePointer && onTouchSelect !== undefined && (isStarterThread || continued))
      ? (event: MouseEvent<HTMLLIElement>): void => {
          if (event.defaultPrevented || isInteractiveRowTarget(event.target, event.currentTarget)) return;
          const selection = window.getSelection();
          if (selection !== null && !selection.isCollapsed) return;
          if (tapOpensThread) event.currentTarget.querySelector<HTMLAnchorElement>("a[data-reply-bar]")?.click();
          else onTouchSelect?.(message.conv_seq);
        }
      : undefined;
  const hasOtherChips = threadWorking !== undefined || hasOriginTasks || (!channel && inlineReceipts !== undefined);
  const receipts = inlineReceipts !== undefined && (
    <ReceiptAvatars message={message} receipts={inlineReceipts} threadRunIds={threadWorkingAll?.runIds} thinkingOnly={unwokenMessageId !== undefined}
      onDetails={channel && rowOnReceipts ? (opener) => rowOnReceipts(message, opener) : undefined} />
  );

  /** The timestamp remains a link even when the byline is shared with the preceding message. */
  const when = (time: ReactNode) => thread !== undefined && threadHref !== undefined ? (
    <a
      href={threadHref}
      data-seq-anchor={message.conv_seq}
      title={`${thread.readOnly ? "Open thread" : "Reply in thread"} (#${message.conv_seq}) · ${formatFullDateTime(message.created_at)}`}
      data-pane-link="thread"
      className="inline-flex rounded no-underline hover:underline focus-visible:underline"
    >
      <span className="sr-only">{thread.readOnly ? "Open thread" : "Reply in thread"} #{message.conv_seq} · </span>
      {time}
    </a>
  ) : time;

  const avatar = !continued && (
    <MemberFingerPopover
      handle={message.sender_handle}
      actor={sender}
      fallbackKind={agent ? "agent" : "human"}
      triggerProps={{
        tabIndex: -1,
        "aria-label": fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
        title: fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
        "data-finger-avatar-trigger": message.sender_handle,
        className: `shrink-0 cursor-pointer self-start ${agent ? "rounded-lg" : "rounded-full"} outline-focus transition-opacity hover:opacity-85 focus-visible:outline-offset-2`,
      }}
    >
      <Avatar handle={message.sender_handle} agent={agent} size="message" seed={sender?.avatar_seed} runtime={sender?.runtime} />
    </MemberFingerPopover>
  );

  const branched = channel && hasOriginTasks;
  /** The row under the text and the reply bar. `reports` are the Task reports that bar shows. */
  const otherChips = (reports?: readonly TaskReportDto[], shared = false) => {
    if (!hasOtherChips) return null;
    const working = threadWorking && <ThreadWorkingIndicator working={threadWorking} href={threadHref} />;
    const seen = !channel && receipts;
    const lines = hasOriginTasks && !shared
      ? <ShortTaskLines tasks={originTasks} tasksFresh={tasksFresh} reports={reports} branched={branched} after={seen} />
      : seen;
    return branched ? <>{working}{lines}</> : (
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">
        {working}{lines}
      </div>
    );
  };

  const touchMenu = coarsePointer && (
    <MessageMoreMenu
      message={message}
      selected={receiptsOpen}
      onReceipts={rowOnReceipts}
      copyText={text}
      copyLink={copyLink}
      variant="quietTouch"
    />
  );

  const toolbar = !coarsePointer && (
    <span
      className={`ml-auto -my-0.5 flex items-center gap-0.5 transition-opacity ${MESSAGE_ROW.menu} ${
        receiptsOpen
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-[[data-popup-open]]:opacity-100"
      }`}
    >
      {isStarterThread && threadPresentation !== undefined && (
        <ThreadLink seq={message.conv_seq} presentation={threadPresentation} thread={thread} starterPlacement="toolbar" />
      )}
      {hasPersistentThreadLink && threadHref !== undefined && threadPresentation !== undefined && (
        <Tip label={threadOpen ? `Thread #${message.conv_seq} is open` : `Open thread (#${message.conv_seq} · ${threadPresentation.label})`}>
          <a
            href={threadHref}
            data-thread-quick-open={message.conv_seq}
            aria-label={threadOpen ? `Thread #${message.conv_seq} is open` : `Open thread (#${message.conv_seq})`}
            data-pane-link="thread"
            className={`inline-flex size-6 items-center justify-center rounded no-underline transition-colors ${
              threadOpen
                ? "bg-ink-200 text-ink-950 dark:bg-ink-700 dark:text-ink-50"
                : "text-ink-500 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-700/70 dark:hover:text-ink-100"
            }`}
          >
            <Icon name="thread" className="size-3.5" />
          </a>
        </Tip>
      )}
      <MessageMoreMenu
        message={message}
        selected={receiptsOpen}
        onReceipts={rowOnReceipts}
        copyText={text}
        copyLink={copyLink}
        variant="toolbar"
      />
    </span>
  );

  return (
    <li
      ref={rowRef}
      data-conv-seq={message.conv_seq}
      data-phone-topic={phoneChannel || undefined}
      data-mentions-me={mentionsMe || undefined}
      data-message-located={located ? "true" : undefined}
      onClick={onRowClick}
      data-chat-row={continued ? "more" : "first"}
      data-in-channel={channel || undefined}
      className={`group ${MESSAGE_ROW.row} px-3 transition-colors sm:px-4 @3xl/messages:px-6 ${continued ? "py-0.5" : "pt-3 pb-1"} ${highlight}`}
    >
      {continued ? (
        <span className={`${MESSAGE_ROW.mark} pt-0.5 select-none`}>
          {when(
            <time
              dateTime={message.created_at}
              title={
                thread === undefined
                  ? formatFullDateTime(message.created_at)
                  : `#${message.conv_seq} · ${formatFullDateTime(message.created_at)}`
              }
              className={`font-mono text-[10px] leading-4 tabular-nums ${mentionsMe ? "font-semibold text-you" : "text-ink-500 dark:text-ink-400"}`}
            >
              {formatHourMinute(message.created_at)}
            </time>,
          )}
        </span>
      ) : avatar}
      <div className={MESSAGE_ROW.words}>
        {!continued && (
          <div className={MESSAGE_ROW.byline}>
            <MemberFingerPopover
              handle={message.sender_handle}
              actor={sender}
              fallbackKind={agent ? "agent" : "human"}
              triggerProps={{
                "data-finger-trigger": message.sender_handle,
                title: fingerTriggerTitle({ handle: message.sender_handle, display_name: sender?.display_name }),
                className: `${MESSAGE_ROW.name} cursor-pointer rounded text-left underline-offset-2 outline-focus transition-colors hover:underline focus-visible:outline-offset-2 ${
                  mentionsMe ? "text-you" : "text-ink-950 decoration-ink-300 dark:text-ink-50 dark:decoration-ink-600"
                }`,
              }}
            >
              {sender?.display_name ?? message.sender_handle}
            </MemberFingerPopover>
            {agent && <span className="sr-only">Agent</span>}
            {when(<MessageTime at={message.created_at} linked={threadHref !== undefined} mentionsMe={mentionsMe} />)}
            {newLine && <NewMark at={newLine} />}
            {channel && receipts}
            {toolbar}
            {coarsePointer && (
              <span className={`ml-auto -my-0.5 flex items-center ${MESSAGE_ROW.menu}`}>
                {touchMenu}
              </span>
            )}
          </div>
        )}
        <div onClick={coarsePointer ? takeTap : undefined}>
          {channel && continued && receipts && <span className="float-right ml-2 max-w-[60%]">{receipts}</span>}
          <CollapsibleMessageBody
            text={text}
            mentions={markdownMentions}
            collapsible={thread !== undefined}
            located={located}
            rowRef={rowRef}
            onUserResize={onUserBodyResize}
          />
          <DocChangeLines changes={message.doc_changes} label="Docs changed for this message" />
          {review?.comments && (
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {review.comments.map((number) => <DiscussionDocLink key={number} docRef={review.ref} comment={number} />)}
            </div>
          )}
          {message.request !== undefined && <RequestFooter message={message} />}
          {showHint && <UnwokenHint />}
        </div>
        <div className={branched ? MESSAGE_ROW.branches : undefined}>
          {hasPersistentThreadLink && thread !== undefined && threadHref !== undefined && threadPresentation !== undefined ? (
            <ReplyBar
              framed={channel}
              className={branched ? "pb-1" : "mt-1"}
              seq={message.conv_seq}
              href={threadHref}
              presentation={threadPresentation}
              summary={thread.summary}
              singleTask={branched && tasksFresh && originTasks.length === 1 && thread.counts.chatReplies === 1 ? originTasks[0] : undefined}
              inbox={thread.inbox}
              actors={actors}
              open={threadOpen}
              after={coarsePointer && continued ? (
                <MessageMoreMenu
                  message={message}
                  selected={receiptsOpen}
                  onReceipts={rowOnReceipts}
                  copyText={text}
                  copyLink={copyLink}
                  variant="touchBar"
                />
              ) : undefined}
              below={otherChips}
            />
          ) : otherChips()}
        </div>
        {showTouchActionRow && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {isStarterThread && threadPresentation !== undefined && (
              <ThreadLink
                seq={message.conv_seq}
                presentation={threadPresentation}
                thread={thread}
                starterPlacement="touchBar"
              />
            )}
            {continued && !menuBesideText && (
              <MessageMoreMenu
                message={message}
                selected={receiptsOpen}
                onReceipts={rowOnReceipts}
                copyText={text}
                copyLink={copyLink}
                variant="touchBar"
              />
            )}
          </div>
        )}
      </div>
      {menuBesideText && touchMenu}
      {continued && toolbar}
    </li>
  );
}, sameRow);

function receiptStatusTone(state: ReceiptDto["state"]): keyof typeof TONE {
  switch (state) {
    case "read":
      return "emerald";
    case "received":
      return "active";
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
        <ul aria-label="Message recipients" className="divide-y divide-hairline">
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
                {shown && <ReceiptWaitLine receipt={entry} conversationId={shown.conversation_id} onFollow={onClose} />}
              </li>
            );
          })}
        </ul>
      )}
    </ModalDialog>
  );
}

export interface LocateMessageRequest {
  readonly deletedRoot?: MessageDto | undefined;
  readonly seq: number;
  readonly nonce: number;
}

export interface MessageListProps {
  /** Only a writable channel or its thread supplies a Home for Tasks made from these messages. */
  readonly taskHome?: ConversationDto | undefined;
  readonly fullWidth?: boolean;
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
  /** Under a Task's request, which grows with what it says: the list keeps a share of a tall window, and nothing of one a keyboard has cut short. */
  readonly keepsRoom?: boolean;
}

export function MessageList({
  taskHome,
  fullWidth = false,
  keepsRoom = false,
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
  locateRequest: askedLocate,
  head,
  top,
}: MessageListProps) {
  const { me, fromKept = false } = useSession();
  const savedIds = useSavedIds();
  // A row's own jump to another message (a Task's ask to how it ended) that may sit folded in a group of updates: it
  // counts until the conversation asks to locate something else. Its nonces are negative, apart from the caller's.
  const [ownLocate, setOwnLocate] = useState<{ readonly request: LocateMessageRequest; readonly over: LocateMessageRequest | undefined }>();
  const locateRequest = ownLocate !== undefined && ownLocate.over === askedLocate ? ownLocate.request : askedLocate;
  const revealSeq = useCallback((seq: number): void => {
    setOwnLocate((current) => ({ request: { seq, nonce: Math.min(0, current?.request.nonce ?? 0) - 1 }, over: askedLocate }));
  }, [askedLocate]);
  const coarsePointer = useCoarsePointer();
  const kind = timeline.conversation?.kind;
  const compact = useCompactViewport();
  // Keep paint groups on touch screens in both orientations so turning the phone never remounts
  // a message's blocks. Only narrow screens need the layer hints (T-1211, T-1488).
  const paintLongMessages = compact && coarsePointer;
  const channel = kind === "channel" || kind === "private";
  const phoneChannel = compact && channel;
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
  // How each request to the owner among these messages stands, as decisions and newer requests arrive (T-1027).
  const liveRequestStates = useMemo(() => liveRequests(timeline.messages), [timeline.messages]);
  const latestReceiptMsgId = useMemo(
    () => latestOwnReceiptMessageId(timeline.messages, myId),
    [timeline.messages, myId],
  );
  const broadcast = useMemo(() => unansweredBroadcast(timeline.messages, myId), [timeline.messages, myId]);
  const unwokenMessageId = useUnwokenMessage(
    broadcast && !fromKept && !timeline.conversation?.archived_at && !threads?.counts(broadcast).chatReplies && !threads?.working?.(broadcast.conv_seq)
      ? broadcast
      : undefined,
  );
  const activeReceiptsMessage = useMemo(() => {
    if (receiptsSnapshot === undefined) return undefined;
    return timeline.messages.find((message) => message.id === receiptsSnapshot.id) ?? receiptsSnapshot;
  }, [receiptsSnapshot, timeline.messages]);
  const box = useRef<HTMLDivElement>(null);
  const preambleRef = useRef<HTMLDivElement>(null);
  const newLine = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const requestGuard = useRequestsGuard(list);
  useEffect(() => {
    if (!paintLongMessages || box.current === null || list.current === null) return;
    return keepLongRepliesPainted(box.current, list.current);
  }, [paintLongMessages]);
  const handledLocateNonceRef = useRef<number | undefined>(undefined);
  const [locatedSeq, setLocatedSeq] = useState<number | undefined>(undefined);
  const locateTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(locateTimerRef.current), []);
  // Sequence bounds when the conversation was opened: only messages up to `openedLastSeq` were unread at open.
  const [openedLastSeq, setOpenedLastSeq] = useState(() => lastSeq(timeline));
  const [acknowledgedReadSeq, setAcknowledgedReadSeq] = useState(() => timeline.readSeqAtOpen);
  // Drawn from what the browser kept, the conversation opens for good with the server's page: what is new, and how far
  // it was read, is taken from there. Mounted anew it would lose the reader's place and what they are writing.
  const [openedFromKept, setOpenedFromKept] = useState(fromKept);
  if (openedFromKept && !fromKept) {
    setOpenedFromKept(false);
    setOpenedLastSeq(lastSeq(timeline));
    setAcknowledgedReadSeq(timeline.readSeqAtOpen);
  }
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
  if (latchedNewFrom.current === undefined && candidateNewFrom !== undefined && !openedFromKept) {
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
  const covered = usePaneCovered();
  const visible = usePageVisible() && !covered;

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const { tasksByOrigin, tasksByRef, tasksFresh } = useTimelineTasks(timeline.messages, threads?.reportRefs);
  const items = useMemo(
    () =>
      buildTimelineItems(timeline.messages, {
        newFrom,
        channel,
        readSeqAtOpen: readThrough,
        myHandle: me.handle,
        tasksByRef,
        timeZone: displayTimeZone,
      }),
    [timeline.messages, readThrough, newFrom, channel, me.handle, tasksByRef, displayTimeZone],
  );
  const day = `${displayTimeZone} ${calendarDayKey(new Date().toISOString(), displayTimeZone)}`;
  const firstItemStartsNew = items[0]?.startsNew === true;

  const livePreferredSeq = threads?.open;

  const first = firstSeq(timeline);
  const detached = locateRequest?.deletedRoot;
  const detachedRef = useRef<HTMLOListElement>(null);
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
    const seen = measureScrollBox(scroller);
    anchorSnapshot.current = captureScrollAnchor(seen, measureRowsInView(list.current, seen));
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
        newLineOffsetTop: newLine.current?.closest("li")?.offsetTop,
        preambleOffsetTop: preambleRef.current?.offsetTop ?? 0,
      });
      const initialTop = place.sized(scroller, targetLineTop);
      if (initialTop !== undefined) scrollItself(scroller, initialTop);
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
        scrollItself(scroller, nextTop);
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
        scrollItself(scroller, nextTop);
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

  // The server's page took the place of the kept one. Whoever read further up stays at the message they were at; for
  // anyone else the conversation opens now, at what is new.
  const placedKept = useRef(fromKept);
  useLayoutEffect(() => {
    const scroller = box.current;
    if (openedFromKept || !placedKept.current || scroller === null) return;
    placedKept.current = false;
    shownFirst.current = first;
    shownLast.current = last;
    const nextRows = measureRenderedRows(list.current);
    const held = place.atEnd || !isShown(scroller) ? undefined : anchoredScrollTop({
      snapshot: heldAtSteadyRow(anchorSnapshot.current, nextRows),
      nextBox: measureScrollBox(scroller),
      nextRows,
      atEnd: false,
      preferredSeq: livePreferredSeq,
    });
    if (held === undefined) {
      place.openAgain();
      placedRef.current = false;
      syncBoxLayout();
      return;
    }
    scrollItself(scroller, held);
    place.scrolled(scroller);
    setAtBottom(place.atEnd);
    syncStayAtEnd();
    captureAnchor();
  }, [openedFromKept, first, last, livePreferredSeq, place, syncBoxLayout, syncStayAtEnd, captureAnchor]);

  // Place on mount, and keep the place as a docked SidePane opens or closes. Any other change of size, and hiding the
  // list or showing it again, is seen by the observer below, also before it is painted.
  useLayoutEffect(() => {
    syncBoxLayout();
  }, [syncBoxLayout, covered]);

  // Earlier messages were added above: stay on the message that was at the top (unless jumping to the unread divider).
  useLayoutEffect(() => {
    const scroller = box.current;
    if (scroller !== null && first !== shownFirst.current) {
      if (!wantJumpToUnread.current && heightBeforeEarlier.current !== undefined) {
        scrollItself(scroller, scroller.scrollTop + scroller.scrollHeight - heightBeforeEarlier.current);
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
        ? Math.max(0, (newLine.current.closest("li")?.offsetTop ?? 0) - 24)
        : preambleTop;
    scrollItself(scroller, targetTop);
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
    const seq = locateRequest.seq;
    const rows = seq < first ? detachedRef : list;
    const row = rows.current?.querySelector<HTMLElement>(`li[data-conv-seq="${seq}"], li[data-reply-seq="${seq}"], li[data-folded-seqs~="${seq}"]`);
    if (row === null || row === undefined) return;
    handledLocateNonceRef.current = locateRequest.nonce;

    const scrollerHeight = scroller.clientHeight;
    const rowHeight = row.offsetHeight;
    const padTop = rowHeight >= scrollerHeight * 0.7 ? 20 : Math.max(24, Math.round((scrollerHeight - rowHeight) / 3));
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scrollerHeight);
    scrollItself(scroller, Math.max(0, Math.min(maxScrollTop, row.offsetTop - padTop)));
    place.scrolled(scroller);
    setAtBottom(place.atEnd);
    syncStayAtEnd();
    captureAnchor();

    if (locateRequest.nonce < 0) flashRow(row);
    setLocatedSeq(locateRequest.seq);
    clearTimeout(locateTimerRef.current);
    locateTimerRef.current = setTimeout(() => {
      setLocatedSeq((current) => (current === locateRequest.seq ? undefined : current));
    }, 1_800);
  }, [locateRequest, first, shown, items, place, syncStayAtEnd, captureAnchor]);

  // Later messages were added below: follow them if the end was in view, or the user wrote a new chat message.
  useLayoutEffect(() => {
    const scroller = box.current;
    const sentOwnNow = ownSentSeq !== undefined && ownSentSeq !== prevOwnSent.current;
    prevOwnSent.current = ownSentSeq;
    if (scroller !== null && last !== shownLast.current) {
      if (place.atEnd || lastIsMine || sentOwnNow) {
        scrollItself(scroller, scroller.scrollHeight);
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
    // What the browser kept tells nothing of now. Once the server's page is here, this asks again whether it is in view.
    if (!mayAutoMarkSeen || fromKept) return;
    void Promise.resolve(onSeen(last)).catch(() => undefined);
  }, [atBottom, visible, shown, last, mayAutoMarkSeen, fromKept, onSeen]);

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
  const jumpToEnd = (): void => { if (box.current) scrollItself(box.current, box.current.scrollHeight); };
  const busyLoadingEarlier = loadingEarlier || seekingUnread;

  return (
    <MessageRefsProvider target={timeline.conversation?.target} taskHome={taskHome}>
    <RevealSeqContext.Provider value={revealSeq}>
    <SavedIdsContext value={savedIds}>
    <div className={`flex flex-1 flex-col overflow-hidden ${keepsRoom ? "min-h-[calc(var(--app-height,100dvh)*0.2-4rem)]" : "min-h-0"}`}>
      {earlierUnread && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-signal-200 bg-signal-50 px-4 py-2 text-xs text-ink-900 dark:border-signal-900 dark:bg-signal-950/50 dark:text-ink-100"
        >
          <p className="flex min-w-0 items-center gap-1.5 font-medium">
            {hasUnloadedMention && (
              <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-md bg-you text-[10px] leading-none font-bold text-on-you">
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
      <div className={`relative min-h-0 flex-1 overflow-hidden ${compact ? "" : "@container/messages"}`}>
        <div ref={box} onScroll={onScroll} data-message-scroller className={`relative h-full overflow-y-auto overscroll-contain pb-2 ${fullWidth ? "chat-stream" : ""}`}>
          <InsetRowResizeContext value={onUserBodyResize}>
          {top}
          {head}
          {/* A very old deleted root sits above Load earlier until its own page arrives. Keep the loaded range contiguous. */}
          {detached && detached.conversation_id === timeline.conversation?.id && detached.conv_seq < first && (
            <ol ref={detachedRef} className={fullWidth ? undefined : "mx-auto max-w-5xl"}>
              <EventRow
                entry={{ kind: "event", message: detached }}
                threads={threads}
                inThread={false}
                onUserBodyResize={onUserBodyResize}
                coarsePointer={coarsePointer}
                touchSelected={touchActiveSeq === detached.conv_seq}
                onTouchSelect={toggleTouchActiveSeq}
              />
            </ol>
          )}
          {timeline.hasEarlier ? (
            <div
              ref={preambleRef}
              className={`px-4 pb-3 text-center text-xs break-words text-ink-400 ${top === undefined && head === undefined ? "pt-6" : "pt-3"}`}
            >
              <button type="button" className={QUIET_BUTTON} disabled={busyLoadingEarlier || fromKept} onClick={() => void loadEarlier()}>
                {busyLoadingEarlier ? "Loading…" : "Load earlier messages"}
              </button>
            </div>
          ) : head === undefined && welcome !== undefined ? (
            <div ref={preambleRef}>{welcome}</div>
          ) : head === undefined && (top === undefined || timeline.messages.length === 0) ? (
            <div
              ref={preambleRef}
              className={`mx-auto max-w-md px-4 pb-3 text-center text-[13px] leading-relaxed break-words text-ink-500 dark:text-ink-400 ${top === undefined ? "pt-6" : "pt-4"}`}
            >
              {timeline.messages.length === 0 ? `Nothing has been said in ${title} yet.` : `This is the start of ${title}.`}
            </div>
          ) : null}
          <ImageSizesContext value={timeline.image_sizes}>
          <LiveRequestsContext value={liveRequestStates}>
          <PaintGroupsContext value={coarsePointer}>
          <TimelineTasksContext value={tasksByRef}>
          <ol ref={list} {...requestGuard} className={`message-list ${fullWidth ? "" : "mx-auto max-w-5xl"}`} aria-label={`Messages in ${title}`}>
            {items.flatMap((item, index) => {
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
                    channel={channel}
                    phoneChannel={phoneChannel}
                    continued={item.continued}
                    newLine={item.startsNew ? newLine : undefined}
                    day={day}
                    mentionsMe={item.message.mentions.includes(myId)}
                    myId={myId}
                    isLatestOwnReceiptMessage={item.message.id === latestReceiptMsgId}
                    unwokenMessageId={unwokenMessageId}
                    originTasks={visibleOriginTasks(tasksByOrigin.get(item.message.id), items[index + 1])}
                    tasksFresh={tasksFresh}
                    thread={rowThread(threads, item.message, tasksByRef)}
                    enclosingThreadHash={enclosingThreadHash}
                    located={locatedSeq === item.message.conv_seq}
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
                    threads={threads}
                    inThread={kind === "thread"}
                    entry={item.entry}
                    phoneChannel={phoneChannel}
                    locate={locateRequest}
                    onUserBodyResize={onUserBodyResize}
                    coarsePointer={coarsePointer}
                    touchActiveSeq={touchActiveSeq}
                    onTouchSelect={toggleTouchActiveSeq}
                  />
                ) : (
                  <ActivityGroupRows
                    key={item.id}
                    locate={locateRequest}
                    onUserBodyResize={onUserBodyResize}
                    threads={threads}
                    inThread={kind === "thread"}
                    entries={item.entries}
                    summary={item.summary}
                    prs={item.prs}
                    latestAt={item.latestAt}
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
                    className="flex items-center gap-3 px-3 pt-3 pb-1 title-type text-[15px] leading-tight text-ink-700 select-none sm:px-4 @3xl/messages:px-6 dark:text-ink-200"
                  >
                    <span>{item.dayDivider}</span>
                  </li>,
                );
              }
              if (item.startsNew && item.kind !== "chat") out.push(<li key="new" className="px-4 pt-2"><NewMark at={newLine} /></li>);
              out.push(row);
              return out;
            })}
          </ol>
          </TimelineTasksContext>
          </PaintGroupsContext>
          </LiveRequestsContext>
          </ImageSizesContext>
          </InsetRowResizeContext>
        </div>
        {!atBottom && (
          <button
            type="button"
            onClick={jumpToEnd}
            className={`absolute bottom-3 left-1/2 max-w-[calc(100%-1rem)] -translate-x-1/2 whitespace-nowrap ${last > seenSeq ? PRIMARY_BUTTON : OUTLINE_BUTTON}`}
          >
            {last > seenSeq ? "New messages" : "Jump to the newest"}
            <span className="ml-1"><JumpDown /></span>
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
    </SavedIdsContext>
    </RevealSeqContext.Provider>
    </MessageRefsProvider>
  );
}
