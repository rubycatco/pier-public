import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { formatWakeWait, outcomeOf, type MeResponse, type RunDto, type TaskView } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import { LaterMenuSlot } from "./LazyLater.tsx";
import { hashForTarget, isPlainLeftClick } from "../routes.ts";
import { describeTaskActivity, WAKE_WAIT_LABEL } from "../runs/activity.ts";
import { channelBareName } from "../sidebar.ts";
import {
  asksAnAgent,
  describeScheduledTaskWake,
  mayAnswer,
  mayDecideApproval,
  statusLabel,
  type TaskCard,
} from "../tasks/board.ts";
import { handoffLabel, returnLabel, waitAge, waitLabel, wakePreview } from "../tasks/liveLabels.ts";
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { answerButtonLabel, questionsAsked } from "../tasks/questionCard.ts";
import { offeredOptions, reviewedOnTaskPage } from "../tasks/waitingOptions.ts";
import { requestKeyForTask, shortenPullRequestLinks, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import {
  ChannelIcon,
  formatTime,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  UnreadBadge,
  Working,
} from "./bits.tsx";
import { BoardIcon } from "./BoardIcon.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";
import { OutcomeDocLink } from "./TaskLabels.tsx";
import { boardStageStep, taskStage } from "../tasks/stage.ts";
import { BoardStageStep } from "./TaskStage.tsx";
import { Who, WhoText } from "./Who.tsx";

const SECONDARY = "mt-[5px] text-xs leading-[17px] text-ink-500 dark:text-ink-300";
const FOLLOW_UP = "mt-[5px] flex min-w-0 gap-[5px] text-xs leading-[17px] font-semibold text-sky-800 dark:text-sky-300";

/** An urgent request's hairline ring, with its tint (T-699): no bar down an edge (packages/web/AGENTS.md「Look」). */
const URGENT_EDGE = "ring-1 ring-signal-300 ring-inset dark:ring-signal-800";

export function Card({
  card,
  compact = false,
  desktopRow = false,
  me,
  agents,
  runs,
  now,
  displayTimeZone,
  selected,
  onRegisterCard,
  onSelectCard,
  onOpenReply,
  inView,
}: {
  readonly card: TaskCard;
  /** Backlog and Closed use shorter rows on wide screens. */
  readonly compact?: boolean;
  /** The desktop Board lines up the Task, its request and the replies. Phones and Doc views keep the card. */
  readonly desktopRow?: boolean;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string>;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selected: boolean;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  /** Opens the Task, with the reply box for `choice` open; none opens it as it is. */
  onOpenReply(ref: string, choice: TaskReplyChoice | undefined, request: string | null): void;
  /**
   * The card is in a Doc's `pier-view` block (T-705): it offers no answer or decision, which are given on the Task,
   * and shows the assignee, the pull requests and the labels the view names.
   */
  readonly inView?: TaskView["show"] | undefined;
}) {
  const { task, inbox, queued, scheduledWakes, heldUpBy, waitsOnMe } = card;
  const nobody = card.ball.state === "nobody";
  const closed = task.status === "done" || task.status === "canceled";
  // An open Task's pull requests are said as its step (T-918); a closed one keeps its merged chip.
  const merged = inView?.pr === false || !closed ? null : mergedPrsChip(task.merged_prs, task.status);
  const outcome = outcomeOf(task.labels);
  const liveActivity = card.working ? describeTaskActivity(task, runs, now) : null;
  const scheduledWake = useMemo(
    () =>
      scheduledWakes.length === 0
        ? null
        : describeScheduledTaskWake(
            scheduledWakes,
            task.assignee,
            now,
            (iso) => formatTime(iso, new Date(now), displayTimeZone),
          ),
    [scheduledWakes, task.assignee, now, displayTimeZone],
  );
  const isWaiting = task.status === "waiting";
  const asking = asksAnAgent(task);
  const answerable = inView === undefined && mayAnswer(task, me.handle);
  const mayDecide = inView === undefined && mayDecideApproval(task);
  const options = isWaiting ? offeredOptions(task, { answerable, mayDecide }) : [];
  // Several questions asked at once are answered on the Task's own card (T-473).
  const asked = isWaiting ? questionsAsked(task) : 0;
  const request = requestKeyForTask(task);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor !== null && expandedFor === request;
  // Ready answers and decisions take effect on the first tap, so keep their context visible.
  const whole = task.waiting_action != null || options.length > 0;
  const prompt = useMemo(
    () => (isWaiting ? splitWaitingPrompt(task.waiting_note, { whole }) : { headline: null, full: null, hasMore: false }),
    [isWaiting, task.waiting_note, whole],
  );
  // A question to an agent reads as handed to it, in Running and in Waiting alike (D-166 ①).
  const handoff = asking ? handoffLabel(task.waiting_for, card.handedOffAtWork) : null;
  const heading = isWaiting ? (handoff ?? waitingHeading(task)) : "";
  const age = waitAge(task, now);
  const stageStep = useMemo(
    () => (inView?.pr === false ? undefined : boardStageStep(taskStage(task, { now, me: me.handle }), task.status)),
    [inView?.pr, task, now, me.handle],
  );
  const shownPrompt = expanded ? prompt.full : prompt.headline;
  // A request the server carries out on approval is always shown whole where it can be approved (DESIGN.md §4.5).
  const clamp = !expanded && !whole;
  const promptRef = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  // The request shows two lines until expanded; offer "Full request" whenever that cut anything off.
  useLayoutEffect(() => {
    const element = promptRef.current;
    if (element === null || !clamp) return;
    const check = (): void => setClipped(element.scrollHeight > element.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [shownPrompt, clamp, desktopRow]);
  const canExpand = prompt.hasMore || (task.waiting_action == null && clipped);
  const boardRequest = waitsOnMe && inView === undefined;
  const showWaitingBox = isWaiting && (shownPrompt !== null || answerable || mayDecide);

  const reason = wakePreview(task.ref, scheduledWake?.reason ?? null);
  // Asked as urgent by its agent (T-699): first in Waiting on you, larger, tinted, with why.
  const urgent = isWaiting ? (task.waiting_urgent ?? null) : null;
  const urgentMine = urgent !== null && waitsOnMe;
  const rowTone = selected
    ? "bg-signal-50 ring-1 ring-signal-500 ring-inset dark:bg-signal-950/70 dark:ring-signal-300"
    : urgentMine
      ? "bg-signal-50/70 hover:bg-signal-50 dark:bg-signal-950/30 dark:hover:bg-signal-950/60"
      : waitsOnMe
        ? "hover:bg-signal-50 dark:hover:bg-signal-950/60"
        : "hover:bg-ink-50 dark:hover:bg-ink-800/60";

  const nonBusyTitle =
    queued !== undefined && queued.reason !== "busy"
      ? `@${queued.agent_handle}: ${formatWakeWait(queued, queued.heldBy, (iso) => formatTime(iso, new Date(now), displayTimeZone))}`
      : undefined;
  const nobodyTitle = nobody ? "No Run, queue, scheduled return, open PR or check-in is coming." : undefined;
  const cardTitle = nonBusyTitle ?? scheduledWake?.title ?? nobodyTitle;
  const activityText =
    liveActivity === null
      ? null
      : liveActivity.byOtherAgent
        ? `@${liveActivity.agentHandle}: ${liveActivity.summary ?? (liveActivity.status === "starting" ? "Starting…" : "Working")}`
        : (liveActivity.summary ?? (liveActivity.status === "starting" ? "Starting…" : "Working"));

  // Actions and links sit above the stretched Task link.
  const later = waitsOnMe && (
    <LaterMenuSlot
      target={{ conversationId: task.workroom_conversation_id, waitingEventId: task.waiting_event_id, seq: inbox?.needs_me_message?.seq }}
      name={task.ref}
      iconOnly={desktopRow}
      className={desktopRow ? "relative z-10" : "ml-auto"}
    />
  );
  const badge = (
    <UnreadBadge
      unread={inbox === undefined ? undefined : { count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }}
      className="mt-px shrink-0"
    />
  );
  const subject = (
    <>
      {urgent !== null && (
        <p className="mb-1.5 flex items-start gap-1.5 text-[13px] leading-[18px] font-semibold text-signal-800 dark:text-signal-200">
          <span className="shrink-0 rounded bg-signal-700 px-1.5 text-[11px] leading-[18px] text-white dark:bg-signal-300 dark:text-ink-950">Urgent</span>
          <span className="min-w-0 break-words">{urgent}</span>
        </p>
      )}
      <p
        className={`board-request-title flex items-start gap-2 font-semibold leading-[1.42] break-words tracking-[-0.006em] ${urgentMine ? "text-[17px]" : "text-[15px]"} ${waitsOnMe ? "" : "sm:text-[14px]"} ${compact ? "lg:font-[650]" : ""} ${
          task.status === "canceled" ? "text-ink-500 line-through decoration-ink-300 dark:decoration-ink-600" : closed ? "text-ink-600 dark:text-ink-300" : ""
        }`}
      >
        <a
          ref={(element) => onRegisterCard(task.ref, element)}
          href={hashForTarget(task.ref)}
          data-task-card={task.ref}
          aria-current={selected ? "true" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onSelectCard(task.ref);
          }}
          className={`min-w-0 flex-1 outline-none after:absolute after:inset-0 ${compact && !whole ? "lg:line-clamp-2" : ""}`}
        >
          {task.title}
        </a>
        {!desktopRow && badge}
      </p>
    </>
  );
  const sameAsker = boardRequest && showWaitingBox && task.waiting_by != null && task.waiting_by === task.assignee;
  const labels = (
    <p className={desktopRow ? "board-request-meta text-ink-500 dark:text-ink-300" : `${SECONDARY} flex min-w-0 items-center gap-1.5`}>
      {desktopRow && (
        <>
          {task.waiting_by && <Who handle={task.waiting_by} size="icon" className="max-w-full truncate font-medium" />}
          {task.waiting_on === "approval" && <span className="rounded bg-signal-50 px-1 font-semibold text-signal-800 dark:bg-signal-950 dark:text-signal-200">Approval</span>}
          <span className="font-mono text-[11px]">{task.ref}</span>
        </>
      )}
      {task.home !== null && (
        <span className={`inline-flex min-w-0 items-center gap-px ${desktopRow ? "font-medium" : "font-[685]"}`} title={channelBareName(task.home)}>
          <ChannelIcon kind={task.home.kind === "private" ? "private" : "channel"} className="size-3" />
          <span className="truncate">{channelBareName(task.home)}</span>
          {task.home.archived_at != null && <span className="shrink-0">(archived)</span>}
          {task.home.kind === "private" && <span className="sr-only"> (private channel)</span>}
        </span>
      )}
      {outcome !== undefined && (
        <OutcomeDocLink doc={outcome} className="relative z-10 shrink-0 font-mono text-[11px] underline decoration-ink-300 underline-offset-2 hover:text-ink-900 hover:decoration-ink-500 dark:decoration-ink-600 dark:hover:text-ink-100" />
      )}
      {inView?.labels.map((name) =>
        !Object.hasOwn(task.labels, name) ? null : (
          <span key={name} className="min-w-0 shrink truncate font-mono text-[11px]" title={`${name}=${task.labels[name]}`}>
            {name}={task.labels[name]}
          </span>
        ),
      )}
      {inView?.assignee === false || (desktopRow && sameAsker) ? null : task.assignee === null ? (
        <span className="truncate">Nobody's</span>
      ) : (
        <span data-card-assignee className={`min-w-0 truncate ${sameAsker ? "max-sm:hidden" : ""}`} title={`@${task.assignee}${agents.has(task.assignee) ? " (agent)" : ""}`}>
          {desktopRow && "Assigned to "}<Who handle={task.assignee} />
        </span>
      )}
      {task.status === "canceled" && <span className="shrink-0">{statusLabel(task)}</span>}
      {desktopRow ? (
        <>
          {inbox !== undefined && <span className="board-unread" data-mentioned={inbox.mentioned || undefined}>{badge}<span aria-hidden="true">unread</span></span>}
          {age && <span className="tabular-nums"><span className="sr-only">Waiting for </span>{age}</span>}
          {later}
        </>
      ) : (
        <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums">{task.ref}</span>
      )}
    </p>
  );
  const message = shownPrompt !== null && (
    <div
      ref={promptRef}
      data-board-prompt={desktopRow || undefined}
      className={`min-w-0 break-words text-[13px] leading-5 [&_a]:relative [&_a]:z-10 ${clamp ? "line-clamp-2" : ""} ${
        asking ? "text-ink-700 dark:text-ink-200" : "text-ink-800 dark:text-ink-100"
      }`}
    >
      <Markdown text={shortenPullRequestLinks(shownPrompt)} deferMedia deferBlocks />
    </div>
  );
  // Both layouts use the same options, waiting event, and reply draft.
  const replies = (answerable || mayDecide || canExpand) && (
    <div className={`relative z-10 flex flex-wrap items-center ${desktopRow ? "board-replies" : "mt-2 gap-1.5"} ${boardRequest ? "max-[350px]:gap-1 max-[350px]:[&>button]:px-1.5" : ""}`}>
      {options.length > 0 && (
        <>
          <WaitingOptionButtons task={task} options={options} compact />
          <button
            type="button"
            className={`${QUIET_BUTTON} px-2.5 py-1 text-xs`}
            onClick={() => onOpenReply(task.ref, answerable ? "answer" : "approve", request)}
          >
            Other…
          </button>
        </>
      )}
      {answerable && options.length === 0 && (
        <button
          type="button"
          className={PRIMARY_BUTTON}
          onClick={() => onOpenReply(task.ref, asked === 0 ? "answer" : undefined, request)}
        >
          {answerButtonLabel(asked)}
        </button>
      )}
      {mayDecide && reviewedOnTaskPage(task) && (
        <button type="button" className={PRIMARY_BUTTON} onClick={() => onOpenReply(task.ref, undefined, request)}>
          Review Docs…
        </button>
      )}
      {mayDecide && options.length === 0 && !reviewedOnTaskPage(task) && (
        <>
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={() => onOpenReply(task.ref, "approve", request)}
          >
            Approve…
          </button>
          <button
            type="button"
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            onClick={() => onOpenReply(task.ref, "decline", request)}
          >
            Decline…
          </button>
          <button
            type="button"
            className={`${QUIET_BUTTON} px-2.5 py-1 text-xs`}
            title="Discuss it first: nothing is approved, and the agent can ask again"
            onClick={() => onOpenReply(task.ref, "discuss", request)}
          >
            Discuss…
          </button>
        </>
      )}
      {!desktopRow && later}
      {canExpand && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpandedFor(expanded ? null : request)}
          className={`${QUIET_BUTTON} px-2 py-1 text-xs font-medium`}
        >
          {expanded ? "Show less" : "Full request"}
        </button>
      )}
    </div>
  );
  const progress = (
    <>
      {liveActivity !== null && activityText !== null && (
        <p data-task-live-state="working" className={`${SECONDARY} flex min-w-0 items-center gap-1`}>
          <span className="inline-flex [&_[role=status]>span]:size-1 dark:[&_[role=status]>span]:bg-purple-300">
            <Working label={`@${liveActivity.agentHandle} is working on ${task.ref}`} />
          </span>
          <span className="min-w-0 truncate font-semibold text-working dark:text-purple-300">{activityText}</span>
          {liveActivity.age !== null && (
            <span className={`shrink-0 ${liveActivity.stale ? "font-medium text-amber-700 dark:text-amber-400" : ""}`}>
              · {liveActivity.age}
            </span>
          )}
        </p>
      )}
      {queued !== undefined && (
        <p data-task-live-state="queued" className="mt-1.5 text-xs font-medium break-words text-amber-800 dark:text-amber-300" title={nonBusyTitle}>
          {queued.reason === "busy" ? (
            <><Who handle={queued.agent_handle} />: <BusyWaitNote target={queued.busyTarget} linkClassName={`relative z-10 ${LINK}`} /></>
          ) : WAKE_WAIT_LABEL[queued.reason]}
        </p>
      )}
      {scheduledWake !== null && (
        <p data-task-live-state="scheduled" title={scheduledWake.title} className={`${FOLLOW_UP} items-center`}>
          <Icon name="clock" className="size-3.5" />
          <span className="shrink-0">{returnLabel(scheduledWakes[0]!, now, displayTimeZone)}</span>
          {scheduledWake.extraCount > 0 && <span className="shrink-0 tabular-nums">+{scheduledWake.extraCount}</span>}
          {(reason !== null || scheduledWake.byOtherAgent) && (
            <span className="truncate font-normal text-ink-500 dark:text-ink-300">
              · {scheduledWake.byOtherAgent ? `@${scheduledWake.agentHandle}${reason ? `: ${reason}` : ""}` : reason}
            </span>
          )}
        </p>
      )}
      {nobody && <span data-task-live-state="nobody" className="sr-only">Nobody on it</span>}
      {stageStep !== undefined && (
        <p data-task-stage={stageStep.key} className={`${FOLLOW_UP} items-baseline`} title={stageStep.links?.map((link) => link.url).join("\n")}>
          <BoardIcon name="pr" className="size-3.5 self-center" />
          <BoardStageStep step={stageStep} />
        </p>
      )}
      {heldUpBy.length > 0 && <p className={`${SECONDARY} font-medium break-words`}>Needs {heldUpBy.join(", ")} first</p>}
      {merged !== null && (
        <p className={`${SECONDARY} break-words ${merged.tone === "sea" ? "text-sky-800 dark:text-sky-300" : ""}`} title={merged.title} aria-label={merged.title}>
          {merged.text}
        </p>
      )}
    </>
  );

  return (
    <li>
      <div
        title={cardTitle}
        data-task-nobody={nobody ? "true" : undefined}
        data-urgent={urgent === null ? undefined : true}
        className={`relative transition-colors ${desktopRow ? "board-request" : boardRequest ? "px-3 py-2.5" : "px-3.5 py-3"} ${urgentMine && !selected ? URGENT_EDGE : ""} ${compact ? "lg:py-2.5" : ""} has-[[data-task-card]:focus-visible]:ring-2 has-[[data-task-card]:focus-visible]:ring-signal-500 has-[[data-task-card]:focus-visible]:ring-inset ${rowTone}`}
      >
        {desktopRow ? (
          <>
            <div className="min-w-0">
              {subject}
              {labels}
            </div>
            <div className="min-w-0">
              {message}
              {progress}
            </div>
            {replies}
          </>
        ) : (
          <>
            {isWaiting && (
              <p className={`mb-1.5 flex items-baseline justify-between gap-2 text-xs leading-[17px] font-semibold ${waitsOnMe ? "text-signal-700 dark:text-signal-300" : "text-ink-600 dark:text-ink-300"}`}>
                <WhoText text={handoff ?? (showWaitingBox ? heading : waitLabel(task, waitsOnMe))} className="min-w-0 break-words" />
                {age && <span className="shrink-0 tabular-nums"><span className="sr-only">{handoff === null ? "Waiting for " : "Handed over for "}</span>{age}</span>}
              </p>
            )}
            {subject}
            {showWaitingBox && (
              <div className="mt-1.5 mb-2.5">
                {message}
                {replies}
              </div>
            )}
            {progress}
            {labels}
          </>
        )}
      </div>
    </li>
  );
}
