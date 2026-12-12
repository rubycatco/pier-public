import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { formatWakeWait, type MeResponse, type RunDto } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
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
import { mergedPrsChip } from "../tasks/mergedPrs.ts";
import type { TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { offeredOptions } from "../tasks/waitingOptions.ts";
import { requestKeyForTask, shortenPullRequestLinks, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import {
  ChannelIcon,
  CHIP,
  formatTime,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF,
  TONE,
  UnreadBadge,
  Working,
} from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";

const CHIP_TONE = {
  waiting: TONE.amber,
  asking: TONE.sea,
  heldUp: TONE.rose,
  canceled: TONE.neutral,
} as const;

/** One Task on the Board: its title, its request if it waits (two lines until expanded), what is happening on it now, and which Task it is, who has it, where. */
export function Card({
  card,
  compact = false,
  me,
  agents,
  runs,
  now,
  displayTimeZone,
  selected,
  onRegisterCard,
  onSelectCard,
  onOpenReply,
}: {
  readonly card: TaskCard;
  /** Drawn shorter from `lg`, in a narrow column that is scanned rather than worked in. */
  readonly compact?: boolean;
  readonly me: MeResponse["actor"];
  readonly agents: ReadonlySet<string>;
  readonly runs: readonly RunDto[] | undefined;
  readonly now: number;
  readonly displayTimeZone: string;
  readonly selected: boolean;
  onRegisterCard(ref: string, element: HTMLAnchorElement | null): void;
  onSelectCard(ref: string): void;
  onOpenReply(ref: string, choice: TaskReplyChoice, request: string | null): void;
}) {
  const { task, inbox, working, queued, scheduledWakes, unattended, heldUpBy, waitsOnMe } = card;
  const merged = mergedPrsChip(task.merged_prs, task.status);
  const closed = task.status === "done" || task.status === "canceled";
  const liveActivity = working ? describeTaskActivity(task, runs, now) : null;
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
  const answerable = mayAnswer(task, me.handle);
  const mayDecide = mayDecideApproval(task);
  const options = isWaiting ? offeredOptions(task, { answerable, mayDecide }) : [];
  const request = requestKeyForTask(task);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor !== null && expandedFor === request;
  const prompt = useMemo(
    () => (isWaiting ? splitWaitingPrompt(task.waiting_note, { whole: task.waiting_action != null }) : { headline: null, full: null, hasMore: false }),
    [isWaiting, task.waiting_note, task.waiting_action],
  );
  const heading = isWaiting ? waitingHeading(task) : "";
  const shownPrompt = expanded ? prompt.full : prompt.headline;
  // A request the server carries out on approval is always shown whole where it can be approved (DESIGN.md §4.5).
  const clamp = !expanded && task.waiting_action == null;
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
  }, [shownPrompt, clamp]);
  const canExpand = prompt.hasMore || (task.waiting_action == null && clipped);
  const showWaitingBox = isWaiting && (shownPrompt !== null || answerable || mayDecide);

  const borderTone = selected
    ? "border-signal-500 bg-signal-50/40 ring-2 ring-signal-500/25 dark:border-signal-400 dark:bg-signal-950/25 dark:ring-signal-400/25"
    : waitsOnMe
      ? "border-amber-400 bg-amber-50/35 ring-1 ring-amber-400/35 hover:border-amber-500 hover:shadow-sm dark:border-amber-500/70 dark:bg-amber-950/20 dark:ring-amber-500/30 dark:hover:border-amber-400"
      : "border-ink-200 bg-white hover:border-ink-300 hover:shadow-sm dark:border-ink-800 dark:bg-ink-900 dark:hover:border-ink-700";

  const nonBusyTitle =
    queued !== undefined && queued.reason !== "busy"
      ? `@${queued.agent_handle}: ${formatWakeWait(queued, queued.heldBy, (iso) => formatTime(iso, new Date(now), displayTimeZone))}`
      : undefined;
  const unattendedTitle = unattended
    ? "In progress with no active Run, queued wake, or scheduled return"
    : undefined;
  const cardTitle = nonBusyTitle ?? scheduledWake?.title ?? unattendedTitle;
  const activityText =
    liveActivity === null
      ? null
      : liveActivity.byOtherAgent
        ? `@${liveActivity.agentHandle}: ${liveActivity.summary ?? (liveActivity.status === "starting" ? "Starting…" : "Working")}`
        : (liveActivity.summary ?? (liveActivity.status === "starting" ? "Starting…" : "Working"));

  return (
    <li>
      <div
        title={cardTitle}
        data-task-unattended={unattended ? "true" : undefined}
        className={`relative rounded-lg border px-3 py-2.5 shadow-xs transition ${compact ? "lg:px-2.5 lg:py-2" : ""} has-[[data-task-card]:focus-visible]:border-signal-500 has-[[data-task-card]:focus-visible]:ring-2 has-[[data-task-card]:focus-visible]:ring-signal-500/35 ${borderTone}`}
      >
        <p
          className={`flex items-start gap-2 text-sm leading-snug font-medium break-words ${compact ? "lg:text-[13px]" : ""} ${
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
            className={`min-w-0 flex-1 outline-none after:absolute after:inset-0 after:rounded-lg ${compact ? "lg:line-clamp-2" : ""}`}
          >
            {task.title}
          </a>
          <UnreadBadge
            unread={inbox === undefined ? undefined : { count: inbox.unread, capped: inbox.unread_capped, mentioned: inbox.mentioned }}
            className="mt-px shrink-0"
          />
        </p>
        {showWaitingBox && (
          <div
            className={`mt-2 rounded-md px-2.5 py-2 ring-1 ring-inset ${
              asking
                ? "bg-ink-50 ring-ink-200 dark:bg-ink-800/50 dark:ring-ink-700/60"
                : "bg-amber-50/90 ring-amber-500/25 dark:bg-amber-950/45 dark:ring-amber-400/25"
            }`}
          >
            <p className={`text-xs font-semibold ${asking ? "text-ink-700 dark:text-ink-200" : "text-amber-950 dark:text-amber-100"}`}>
              {heading}
            </p>
            {shownPrompt !== null && (
              <div
                ref={promptRef}
                className={`mt-0.5 min-w-0 break-words text-xs [&_a]:relative [&_a]:z-10 ${clamp ? "line-clamp-2" : ""} ${
                  asking ? "text-ink-700 dark:text-ink-200" : "text-amber-950 dark:text-amber-50"
                }`}
              >
                <Markdown text={shortenPullRequestLinks(shownPrompt)} deferMedia />
              </div>
            )}
            {(answerable || mayDecide || canExpand) && (
              <div className="relative z-10 mt-2 flex flex-wrap items-center gap-1.5">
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
                    className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`}
                    onClick={() => onOpenReply(task.ref, "answer", request)}
                  >
                    Answer…
                  </button>
                )}
                {mayDecide && options.length === 0 && (
                  <>
                    <button
                      type="button"
                      className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`}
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
                  </>
                )}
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
            )}
          </div>
        )}
        {liveActivity !== null && activityText !== null && (
          <p
            data-task-live-state="working"
            className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11px] text-ink-600 dark:text-ink-300"
          >
            <span
              className={`min-w-0 truncate ${
                liveActivity.summary !== null ? "font-mono" : "font-medium text-ink-500 dark:text-ink-400"
              }`}
            >
              {activityText}
            </span>
            {liveActivity.age !== null && (
              <span className={`shrink-0 ${liveActivity.stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-ink-400 dark:text-ink-500"}`}>
                · {liveActivity.age}
              </span>
            )}
          </p>
        )}
        {queued?.reason === "busy" && (
          <p data-task-live-state="queued" className={`mt-1.5 rounded-md px-2 py-1 text-xs leading-snug break-words ${TONE.amber}`}>
            @{queued.agent_handle}: <BusyWaitNote target={queued.busyTarget} linkClassName={`relative z-10 ${LINK}`} />
          </p>
        )}
        {queued !== undefined && queued.reason !== "busy" && (
          <p data-task-live-state="queued" className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={`${CHIP} max-w-full break-words ${CHIP_TONE.waiting}`} title={nonBusyTitle}>
              {WAKE_WAIT_LABEL[queued.reason]}
            </span>
          </p>
        )}
        {scheduledWake !== null && (
          <div data-task-live-state="scheduled" title={scheduledWake.title} className="mt-1.5 min-w-0 space-y-0.5">
            <p className="flex min-w-0 items-center gap-1.5">
              <span className={`${CHIP} max-w-full gap-1 ${TONE.sea}`}>
                <Icon name="clock" className="size-3" />
                <span className="truncate">{scheduledWake.label}</span>
                {scheduledWake.extraCount > 0 && (
                  <span className="shrink-0 opacity-75 tabular-nums">+{scheduledWake.extraCount}</span>
                )}
              </span>
            </p>
            {(scheduledWake.reason !== null || scheduledWake.byOtherAgent) && (
              <p className="truncate text-[11px] text-ink-500 dark:text-ink-400">
                {scheduledWake.byOtherAgent
                  ? `@${scheduledWake.agentHandle}${scheduledWake.reason === null ? "" : `: ${scheduledWake.reason}`}`
                  : scheduledWake.reason}
              </p>
            )}
          </div>
        )}
        {unattended && (
          <p
            data-task-live-state="unattended"
            className="mt-1.5 flex items-center gap-1 text-[11px] font-medium text-rose-700 dark:text-rose-400"
            title={unattendedTitle}
          >
            <Icon name="alert" className="size-3 shrink-0" />
            <span>No active Run or wake</span>
          </p>
        )}
        {/* Card metadata and status chips: reference, assignee, Home, blockers, and the pull requests a done Task merged. */}
        <p className={`mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ink-500 ${compact ? "lg:mt-1" : ""}`}>
          <span className={REF}>{task.ref}</span>
          {working && (
            <Working
              label={
                liveActivity !== null
                  ? `@${liveActivity.agentHandle} is working on ${task.ref}`
                  : `An agent is working on ${task.ref}`
              }
            />
          )}
          {task.assignee === null ? (
            <span className="text-ink-400">Nobody's</span>
          ) : (
            <span className="min-w-0 truncate" title={agents.has(task.assignee) ? `@${task.assignee} (agent)` : undefined}>
              @{task.assignee}
            </span>
          )}
          {task.home !== null && (
            <span className="inline-flex min-w-0 items-center gap-0.5 text-ink-400 dark:text-ink-500">
              <ChannelIcon kind={task.home.kind === "private" ? "private" : "channel"} className="size-3" />
              <span className="truncate">{channelBareName(task.home)}</span>
              {task.home.archived_at != null && <span className="shrink-0">(archived)</span>}
              {task.home.kind === "private" && <span className="sr-only"> (private channel)</span>}
            </span>
          )}
          {isWaiting && !showWaitingBox && (
            <span className={`${CHIP} max-w-full truncate ${asking ? CHIP_TONE.asking : CHIP_TONE.waiting}`}>{statusLabel(task)}</span>
          )}
          {heldUpBy.length > 0 && <span className={`${CHIP} max-w-full break-words ${CHIP_TONE.heldUp}`}>Needs {heldUpBy.join(", ")} first</span>}
          {task.status === "canceled" && <span className={`${CHIP} ${CHIP_TONE.canceled}`}>{statusLabel(task)}</span>}
          {merged !== null && (
            <span className={`${CHIP} max-w-full truncate ${TONE[merged.tone]} font-mono`} title={merged.title} aria-label={merged.title}>
              {merged.text}
            </span>
          )}
        </p>
      </div>
    </li>
  );
}

