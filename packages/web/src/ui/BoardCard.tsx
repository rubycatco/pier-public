import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { formatWakeWait, outcomeOf, type MeResponse, type RunDto, type TaskView } from "@pier/shared/protocol";
import {
  ChannelIcon,
  CHIP,
  Icon,
  QUIET_BUTTON,
  TONE,
  UnreadBadge,
  Working,
} from "@pier/design/bits";

import { LaterMenuSlot } from "./LazyLater.tsx";
import { taskLaterTarget } from "../later.ts";
import { hashForTarget, isPlainLeftClick } from "../routes.ts";
import { describeTaskActivity, doingNow, wakeWaitLabel } from "../runs/activity.ts";
import { channelBareName } from "../sidebar.ts";
import {
  asksAnAgent,
  describeScheduledTaskWake,
  statusLabel,
  type TaskCard,
} from "../tasks/board.ts";
import { agentsAsked, asksOf } from "../tasks/asks.ts";
import { commandLabel, handoffLabel, returnLabel, waitAge, waitLabel, wakePreview } from "../tasks/liveLabels.ts";
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import { requestKeyForTask, shortenPullRequestLinks, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { formatTime } from "../time.ts";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { CardAsks } from "./CardAsks.tsx";
import { ModelName } from "./ModelName.tsx";
import { OutcomeDocLink } from "./TaskLabels.tsx";
import { boardStageStep, taskStage } from "../tasks/stage.ts";
import { BoardStageStep } from "./TaskStage.tsx";
import { Who, WhoText } from "./Who.tsx";
import { RefStub } from "./RefStub.tsx";
import { RequestText } from "./RequestText.tsx";

const SECONDARY = "mt-[5px] text-xs leading-[17px] text-ink-500 dark:text-ink-300";
const FOLLOW_UP = "mt-[5px] flex min-w-0 gap-[5px] text-xs leading-[17px] font-semibold text-ink-900 dark:text-ink-50";

export function Card({
  card,
  desktopRow = false,
  me,
  agents,
  runs,
  now,
  displayTimeZone,
  selected,
  onRegisterCard,
  onSelectCard,
  inView,
}: {
  readonly card: TaskCard;
  /** A wide Board shows the Task and its request side by side. Phones and embedded views keep the card. */
  readonly desktopRow?: boolean;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string>;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selected: boolean;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  /**
   * The card is in a Doc's `pier-view` block (T-705): it offers no answer or decision, which are given on the Task,
   * and shows the assignee, the pull requests and the labels the view names.
   */
  readonly inView?: TaskView["show"] | undefined;
}) {
  const { task, inbox, queued, scheduledWakes, awaitedCommands, heldUpBy, waitsOnMe } = card;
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
  // Several things asked at once are listed, each in short: the Task and Decisions have them whole.
  const asks = asksOf(task);
  const several = asks.length > 1;
  const first = card.asksMe[0] ?? task;
  const asking = asksAnAgent(task);
  const request = requestKeyForTask(task);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor !== null && expandedFor === request;
  const boardRequest = waitsOnMe && inView === undefined;
  // Keep preset requests intact, including controls for diagrams and Task views in their text.
  const whole = task.waiting_action != null || (boardRequest && Boolean(task.waiting_options?.length));
  const prompt = useMemo(
    () => (isWaiting ? splitWaitingPrompt(task.waiting_note, { whole: whole || task.waiting_on === "approval" }) : { headline: null, full: null, hasMore: false }),
    [isWaiting, task.waiting_note, task.waiting_on, whole],
  );
  // A question to an agent reads as handed to it, in Running and in Waiting alike (D-166 ①).
  const handoff = asking ? handoffLabel(agentsAsked(task), card.handedOffAtWork) : null;
  const heading = isWaiting ? (handoff ?? waitingHeading(task)) : "";
  const age = waitAge(first, now);
  const stageStep = useMemo(
    () => (inView?.pr === false ? undefined : boardStageStep(taskStage(task, { now, me: me.handle }), task.status)),
    [inView?.pr, task, now, me.handle],
  );
  const shownPrompt = expanded ? prompt.full : prompt.headline;
  // Keep the full text of actions the server would carry out on approval (DESIGN.md §4.5).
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
  const canExpand = !whole && (prompt.hasMore || clipped);
  const showWaitingBox = isWaiting && (several || shownPrompt !== null);

  const reason = wakePreview(task.ref, scheduledWake?.reason ?? null);
  const rowTone = selected
    ? "bg-ink-100 dark:bg-ink-700"
    : "hover:bg-ink-50 dark:hover:bg-ink-800/60";

  const nonBusyTitle =
    queued !== undefined && queued.reason !== "busy"
      ? `@${queued.agent_handle}: ${formatWakeWait(queued, queued.heldBy, (iso) => formatTime(iso, new Date(now), displayTimeZone))}`
      : undefined;
  const nobodyTitle = nobody ? "No Run, queue, command, scheduled return, open PR or check-in is coming." : undefined;
  const cardTitle = nonBusyTitle ?? scheduledWake?.title ?? nobodyTitle;
  const doing = liveActivity && (doingNow(liveActivity, now) ?? (liveActivity.status === "starting" ? "Starting…" : "Working"));
  const activityText = liveActivity?.byOtherAgent ? `@${liveActivity.agentHandle}: ${doing}` : doing;

  // Actions and links sit above the stretched Task link.
  const badge = (
    <UnreadBadge
      unread={inbox === undefined ? undefined : { count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }}
      className="mt-px shrink-0"
    />
  );
  const subject = (
    <>
      <p
        className={`board-request-title flex items-start gap-2 font-semibold leading-[1.42] break-words tracking-[-0.006em] text-[15px] ${waitsOnMe ? "" : "sm:text-[14px]"} ${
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
          className="min-w-0 flex-1 outline-none after:absolute after:inset-0"
        >
          {task.title}
        </a>
        {!desktopRow && badge}
      </p>
    </>
  );
  const sameAsker = boardRequest && showWaitingBox && !several && task.waiting_by != null && task.waiting_by === task.assignee;
  const labels = (
    <p className={desktopRow ? "board-request-meta text-ink-500 dark:text-ink-300" : `${SECONDARY} flex min-w-0 items-center gap-1.5`}>
      {desktopRow && (
        <>
          {!several && task.waiting_by && <Who handle={task.waiting_by} size="icon" className="max-w-full truncate font-medium" />}
          {!several && task.waiting_on === "approval" && <span className={`${CHIP} ${TONE.active}`}>Approval</span>}
          <RefStub text={task.ref} />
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
        <OutcomeDocLink doc={outcome} className="relative z-10" />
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
          {age && <span className="font-mono tabular-nums"><span className="sr-only">Waiting for </span>{age}</span>}
        </>
      ) : (
        <RefStub text={task.ref} className="ml-auto" />
      )}
    </p>
  );
  const message = several ? <CardAsks asks={asks} mine={card.asksMe} now={now} /> : shownPrompt !== null && (
    <div
      ref={promptRef}
      data-board-prompt={desktopRow || undefined}
      className={`min-w-0 break-words text-[13px] leading-5 [&_a]:relative [&_a]:z-10 ${clamp ? "line-clamp-2" : ""} ${
        asking ? "text-ink-700 dark:text-ink-200" : "text-ink-800 dark:text-ink-100"
      }`}
    >
      <RequestText task={task} text={shortenPullRequestLinks(shownPrompt)} deferMedia deferBlocks />
    </div>
  );
  const details = canExpand && !several && (
    <div className="relative z-10 mt-2 flex flex-wrap items-center gap-1.5">
      {inView !== undefined && waitsOnMe && (
        <LaterMenuSlot
          target={taskLaterTarget(card.asksMe, task.workroom_conversation_id, inbox?.needs_me_message?.seq)}
          name={task.ref}
          className="ml-auto"
        />
      )}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpandedFor(expanded ? null : request)}
        className={QUIET_BUTTON}
      >
        {expanded ? "Show less" : "Full request"}
      </button>
    </div>
  );
  const progress = (
    <>
      {liveActivity !== null && activityText !== null && (
        <p data-task-live-state="working" className={`${SECONDARY} flex min-w-0 items-center gap-1`}>
          <span className="inline-flex [&_[role=status]>span]:size-1 dark:[&_[role=status]>span]:bg-purple-300">
            <Working label={`@${liveActivity.agentHandle} is working on ${task.ref}`} />
          </span>
          {card.activeRun?.model && <ModelName model={card.activeRun.model} words="text-[0px]" className="pointer-events-none shrink-0" />}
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
            <><Who handle={queued.agent_handle} />: <BusyWaitNote target={queued.busyTarget} className="relative z-10" /></>
          ) : wakeWaitLabel(queued)}
        </p>
      )}
      {awaitedCommands.length > 0 && (
        <p data-task-live-state="scheduled" className={`${FOLLOW_UP} items-center`}>
          <Icon name="waiting" className="size-3.5" />
          <span className="truncate">Waiting for {commandLabel(awaitedCommands)}</span>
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
          <Icon name="pr" className="size-3.5 self-center" />
          <BoardStageStep step={stageStep} />
        </p>
      )}
      {heldUpBy.length > 0 && <p className={`${SECONDARY} font-medium break-words`}>Needs {heldUpBy.join(", ")} first</p>}
      {merged !== null && (
        <p className={`${SECONDARY} break-words ${merged.tone === "active" ? "font-medium text-ink-900 dark:text-ink-50" : ""}`} title={merged.title} aria-label={merged.title}>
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
        className={`relative transition-colors ${desktopRow ? "board-request" : boardRequest ? "px-3 py-2.5" : "px-3.5 py-3"} has-[[data-task-card]:focus-visible]:ring-2 has-[[data-task-card]:focus-visible]:ring-focus has-[[data-task-card]:focus-visible]:ring-inset ${rowTone}`}
      >
        {desktopRow ? (
          <>
            <div className="min-w-0">
              {subject}
              {labels}
            </div>
            <div className="min-w-0">
              {message}
              {details}
              {progress}
            </div>
          </>
        ) : (
          <>
            {isWaiting && (
              <p className={`mb-1.5 flex items-baseline justify-between gap-2 text-xs leading-[17px] font-semibold ${waitsOnMe ? "text-you" : "text-ink-600 dark:text-ink-300"}`}>
                <WhoText text={handoff ?? (several ? (waitsOnMe ? `Waits on you for ${card.asksMe.length === 1 ? "1 thing" : `${card.asksMe.length} things`}` : "Waiting") : showWaitingBox ? heading : waitLabel(task, waitsOnMe))} className="min-w-0 break-words" />
                {age && <span className="shrink-0 font-mono tabular-nums"><span className="sr-only">{handoff === null ? "Waiting for " : "Handed over for "}</span>{age}</span>}
              </p>
            )}
            {subject}
            {showWaitingBox && (
              <div className="mt-1.5 mb-2.5">
                {message}
                {details}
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
