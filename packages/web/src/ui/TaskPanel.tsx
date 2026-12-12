import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type Ref,
} from "react";

import {
  formatWakeWait,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_RESULT_LENGTH,
  type ActorDto,
  type TaskDto,
  type TaskResponse,
  type UpdateTaskBody,
} from "@pier/shared/protocol";

import { enterKeyAction } from "../keyboard.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { BOARD_HASH, hashForTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { describeTaskActivity, queuedWakeForTask, type ShownTaskQueuedWake, WAKE_WAIT_LABEL } from "../runs/activity.ts";
import { askEntry, liveRunForTask } from "../runs/sideQuestion.ts";
import { asksAnAgent, mayAnswer, mayDecideApproval, movesFrom, statusLabel, stillNeededBy, type TaskMove } from "../tasks/board.ts";
import { activeDecisionFor, type TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { describeTaskMergedPrs } from "../tasks/mergedPrs.ts";
import { requestKeyForTask, splitWaitingPrompt, waitingHeading } from "../tasks/waitingPrompt.ts";
import { ChannelIcon, CHIP, DANGER_BUTTON, FIELD, formatTime, Icon, LINK, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE, Working } from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { useCompositionTracker, useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { MoreMenu, reportFailure, Select } from "./kit.tsx";
import { ReferencesChip } from "./References.tsx";
import { messageOf, useActors, useCoarsePointer, useNow, useRuns, useSession, useTask } from "./session.ts";
import { AskButton, AskPanel } from "./SideQuestion.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { offeredOptions } from "../tasks/waitingOptions.ts";
import { WaitingOptionButtons } from "./WaitingOptions.tsx";
import { isArchived } from "../agents/archived.ts";

export const TASK_STATUS_TONE = {
  backlog: TONE.neutral,
  todo: TONE.neutral,
  in_progress: TONE.sea,
  waiting: TONE.amber,
  done: TONE.emerald,
  canceled: TONE.neutral,
} as const;

const NOTE_FIELD = `${FIELD} w-full resize-y`;
const QUESTION_BOX = {
  person: "bg-amber-50 ring-amber-600/20 dark:bg-amber-950/40 dark:ring-amber-400/20",
  agent: "bg-ink-50 ring-ink-200 dark:bg-ink-800/40 dark:ring-ink-700/60",
} as const;

const REPLY_PLACEHOLDER: Record<TaskReplyChoice, string> = {
  answer: "Your answer: it goes to whoever has the Task, which goes back to work",
  approve: "A note for the agent, such as a condition (optional)",
  decline: "Why not, or what to do instead (optional)",
};
/** Written after "Other…" next to ready options to approve or decline: the decision is chosen with the note. */
const EITHER_DECISION_PLACEHOLDER = "A note: a condition, or why not. Then approve or decline";
const REPLY_LABEL: Record<TaskReplyChoice, string> = {
  answer: "Answer",
  approve: "Note with the approval",
  decline: "Reason for declining",
};
const META = "text-xs text-ink-500 dark:text-ink-400";
/**
 * On a Task's standalone page the panel stays pinned above the conversation: a long
 * question or conclusion scrolls in its own box and leaves the messages their room.
 */
const WRITTEN_PINNED = "max-h-[calc(var(--app-height,100dvh)*0.4)] overflow-y-auto";

export interface TaskActionController {
  readonly task: TaskDto | undefined;
  readonly actors: readonly ActorDto[];
  readonly busy: boolean;
  readonly mayDecide: boolean;
  readonly answerable: boolean;
  readonly deciding: TaskReplyChoice | undefined;
  readonly note: string;
  readonly closing: TaskMove | undefined;
  readonly conclusion: string;
  readonly asking: boolean;
  readonly liveActivity: ReturnType<typeof describeTaskActivity>;
  readonly queued: ShownTaskQueuedWake | undefined;
  readonly askRun: ReturnType<typeof liveRunForTask>;
  readonly ask: ReturnType<typeof askEntry>;
  setDeciding(choice: TaskReplyChoice | undefined): void;
  setNote(note: string): void;
  setClosing(move: TaskMove | undefined): void;
  setConclusion(conclusion: string): void;
  change(body: UpdateTaskBody | TaskReplyChoice): Promise<void>;
  move(to: TaskMove): void;
  close(to: TaskMove): Promise<void>;
}

/** Shared live state, session-scoped form drafts and mutations for both `TaskPanel` and `TaskPane`. */
export function useTaskActions(taskRef: string): TaskActionController {
  const { api, me, taskDrafts } = useSession();
  const queries = useQueryClient();
  const upperRef = taskRef.toUpperCase();
  const task = useTask(upperRef).data?.task;
  const runsResponse = useRuns().data;
  const runs = runsResponse?.runs;
  const hasActiveRun = task !== undefined && describeTaskActivity(task, runs) !== null;
  const now = useNow(hasActiveRun);
  const actors = useActors().data?.actors ?? [];
  const [busy, setBusy] = useState(false);

  const subscribe = useCallback((notify: () => void) => taskDrafts.subscribe(upperRef, notify), [taskDrafts, upperRef]);
  const getSnapshot = useCallback(() => taskDrafts.get(upperRef), [taskDrafts, upperRef]);
  const draft = useSyncExternalStore(subscribe, getSnapshot);

  const mayDecide = task !== undefined && mayDecideApproval(task);
  const answerable = task !== undefined && mayAnswer(task, me.handle);
  const request = task === undefined ? null : requestKeyForTask(task);
  const { choice: deciding, note } = activeDecisionFor(draft, request, mayDecide || answerable);

  const availableMoves = task === undefined ? [] : movesFrom(task.status);
  const closing = draft.closing === undefined ? undefined : availableMoves.find((candidate) => candidate.status === draft.closing && candidate.closes);
  const conclusion = draft.conclusion;

  const setDeciding = useCallback(
    (choice: TaskReplyChoice | undefined) => taskDrafts.chooseDecision(upperRef, choice, request),
    [taskDrafts, upperRef, request],
  );
  const setNote = useCallback(
    (next: string) => taskDrafts.writeNote(upperRef, next, request),
    [taskDrafts, upperRef, request],
  );
  const setClosing = useCallback(
    (to: TaskMove | undefined) => taskDrafts.chooseClosing(upperRef, to?.status),
    [taskDrafts, upperRef],
  );
  const setConclusion = useCallback(
    (next: string) => taskDrafts.writeConclusion(upperRef, next),
    [taskDrafts, upperRef],
  );

  const change = async (body: UpdateTaskBody | TaskReplyChoice): Promise<void> => {
    if (task === undefined) return;
    setBusy(true);
    try {
      const changed =
        body === "answer"
          ? // The answer is to the question shown: asked again since, the server refuses it.
            await api.answerTask(task.ref, {
              answer: note.trim(),
              ...(task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id }),
            })
          : typeof body === "string"
            ? // So is the decision: on a request asked anew since, it decides nothing.
              await api.decideTask(task.ref, body, {
                ...(note.trim() === "" ? {} : { note: note.trim() }),
                ...(task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id }),
              })
            : await api.updateTask(task.ref, body);
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], changed);
      if (typeof body === "string") {
        taskDrafts.clearDecision(task.ref);
      } else if (body.status === "done" || body.status === "canceled") {
        taskDrafts.clearClosing(task.ref);
      }
      void queries.invalidateQueries({ queryKey: ["tasks"] });
      void queries.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      // What was being written stays, to be tried again.
      reportFailure(`${task.ref} was not changed`, messageOf(error));
    }
    setBusy(false);
  };

  const move = (to: TaskMove): void => {
    if (to.closes) {
      setClosing(to);
    } else {
      void change({ status: to.status });
    }
  };
  const close = (to: TaskMove): Promise<void> =>
    change({ status: to.status, ...(conclusion.trim() === "" ? {} : { result: conclusion.trim() }) });

  const asking = task !== undefined && asksAnAgent(task);
  const liveActivity = task === undefined ? null : describeTaskActivity(task, runs, now);
  const queued =
    task !== undefined && liveActivity === null && task.status !== "done" && task.status !== "canceled"
      ? queuedWakeForTask(task, runs, runsResponse?.queued)
      : undefined;
  const askRun = task === undefined || runs === undefined ? undefined : liveRunForTask(task, runs);
  const ask = askEntry(askRun?.side_question);

  return {
    task,
    actors,
    busy,
    mayDecide,
    answerable,
    deciding,
    note,
    closing,
    conclusion,
    asking,
    liveActivity,
    queued,
    askRun,
    ask,
    setDeciding,
    setNote,
    setClosing,
    setConclusion,
    change,
    move,
    close,
  };
}

export function TaskDecisionForm({
  deciding,
  note,
  busy,
  eitherDecision = false,
  onChangeNote,
  onSubmit,
  onCancel,
}: {
  readonly deciding: TaskReplyChoice;
  readonly note: string;
  readonly busy: boolean;
  /** Approve and Decline both, for a note written after "Other…": the person chooses which with it. */
  readonly eitherDecision?: boolean;
  onChangeNote(next: string): void;
  onSubmit(choice: TaskReplyChoice): void;
  onCancel(): void;
}) {
  const either = eitherDecision && deciding !== "answer";
  const coarsePointer = useCoarsePointer();
  const composition = useCompositionTracker();
  const canSubmit = !busy && (deciding !== "answer" || note.trim() !== "");

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (composition.isComposingKey(event.nativeEvent)) return;
    const action = enterKeyAction(event.nativeEvent, { coarsePointer, canSubmit });
    if (action === "passthrough") return;
    event.preventDefault();
    // Enter decides nothing when the note may go either way: the person taps which.
    if (action === "submit" && !either) onSubmit(deciding);
  };

  return (
    <div>
      <textarea
        rows={2}
        autoFocus
        enterKeyHint={coarsePointer ? "enter" : "send"}
        value={note}
        readOnly={busy}
        onChange={(event) => onChangeNote(event.target.value)}
        onCompositionStart={composition.onCompositionStart}
        onCompositionEnd={composition.onCompositionEnd}
        onKeyUp={composition.onKeyUp}
        onBlur={composition.onBlur}
        onKeyDown={onKeyDown}
        maxLength={deciding === "answer" ? MAX_TASK_RESULT_LENGTH : MAX_TASK_NOTE_LENGTH}
        placeholder={either ? EITHER_DECISION_PLACEHOLDER : REPLY_PLACEHOLDER[deciding]}
        aria-label={either ? "Note with the decision" : REPLY_LABEL[deciding]}
        className={NOTE_FIELD}
      />
      <div className="mt-2 flex gap-1.5">
        {either ? (
          <>
            <button type="button" className={PRIMARY_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("approve")}>
              <Icon name="check" />
              Approve
            </button>
            <button type="button" className={DANGER_BUTTON} disabled={!canSubmit} onClick={() => onSubmit("decline")}>
              <Icon name="close" />
              Decline
            </button>
          </>
        ) : (
          <button
            type="button"
            className={deciding === "decline" ? DANGER_BUTTON : PRIMARY_BUTTON}
            disabled={!canSubmit}
            onClick={() => onSubmit(deciding)}
          >
            {deciding === "approve" ? "Approve" : deciding === "decline" ? "Decline" : "Answer"}
          </button>
        )}
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onCancel}>
          Not yet
        </button>
      </div>
    </div>
  );
}

export function TaskWaitingBox({
  task,
  asking,
  mayDecide,
  answerable,
  deciding,
  note,
  busy,
  hidden = false,
  setDeciding,
  setNote,
  onSubmitDecision,
  variant,
}: {
  readonly task: TaskDto;
  readonly asking: boolean;
  readonly mayDecide: boolean;
  readonly answerable: boolean;
  readonly deciding: TaskReplyChoice | undefined;
  readonly note: string;
  readonly busy: boolean;
  readonly hidden?: boolean;
  setDeciding(choice: TaskReplyChoice | undefined): void;
  setNote(note: string): void;
  onSubmitDecision(choice: TaskReplyChoice): void;
  readonly variant: "banner" | "card";
}) {
  const request = requestKeyForTask(task);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor !== null && expandedFor === request;
  const prompt = useMemo(() => splitWaitingPrompt(task.waiting_note, { whole: task.waiting_action != null }), [task.waiting_note, task.waiting_action]);
  const heading = waitingHeading(task);
  const shownText = expanded ? prompt.full : prompt.headline;
  const isBanner = variant === "banner";
  const hasDecisionControls = mayDecide || answerable;
  const options = offeredOptions(task, { answerable, mayDecide });

  const decisionButtonRefs = useRef<Partial<Record<TaskReplyChoice, HTMLButtonElement | null>>>({});
  const pendingFocusChoiceRef = useRef<TaskReplyChoice | undefined>(undefined);
  const cancelDecision = useCallback(() => {
    if (deciding !== undefined) pendingFocusChoiceRef.current = deciding;
    setDeciding(undefined);
  }, [deciding, setDeciding]);

  useEscapeLayer(!hidden && hasDecisionControls && deciding !== undefined && !busy, cancelDecision, "overlay");

  useLayoutEffect(() => {
    if (hidden || !hasDecisionControls || deciding !== undefined || pendingFocusChoiceRef.current === undefined) {
      return;
    }
    const target = decisionButtonRefs.current[pendingFocusChoiceRef.current];
    pendingFocusChoiceRef.current = undefined;
    target?.focus({ preventScroll: true });
  }, [hidden, hasDecisionControls, deciding]);

  return (
    <div
      data-task-waiting={task.ref}
      className={
        isBanner
          ? "shrink-0 border-b border-amber-200/80 bg-amber-50/85 px-4 py-2.5 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/45 dark:text-amber-100"
          : `mt-3 rounded-lg px-3 py-2.5 ring-1 ring-inset ${asking ? QUESTION_BOX.agent : QUESTION_BOX.person}`
      }
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <p className={`text-xs font-semibold ${asking ? "text-ink-700 dark:text-ink-200" : "text-amber-950 dark:text-amber-100"}`}>
          {heading}
          {task.waiting_since !== null && (
            <span className="font-normal text-ink-500 dark:text-ink-400">
              {" · "}
              <time dateTime={task.waiting_since}>{formatTime(task.waiting_since)}</time>
            </span>
          )}
        </p>
        {prompt.hasMore && deciding !== undefined && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpandedFor(expanded ? null : request)}
            className="cursor-pointer text-xs font-medium text-amber-900 underline decoration-amber-400 underline-offset-2 hover:text-amber-950 dark:text-amber-200 dark:decoration-amber-600 dark:hover:text-white"
          >
            {expanded ? "Show less" : "Show full request"}
          </button>
        )}
      </div>
      {shownText !== null && (
        <div
          className={`mt-1 min-w-0 break-words text-sm ${
            isBanner ? "max-h-[calc(var(--app-height,100dvh)*0.3)] overflow-y-auto" : WRITTEN_PINNED
          } ${asking ? "text-ink-900 dark:text-ink-100" : "text-amber-950 dark:text-amber-50"}`}
        >
          <Markdown text={shownText} />
        </div>
      )}
      {deciding !== undefined ? (
        <div className="mt-2.5">
          <TaskDecisionForm
            deciding={deciding}
            note={note}
            busy={busy}
            eitherDecision={mayDecide && options.length > 0}
            onChangeNote={setNote}
            onSubmit={onSubmitDecision}
            onCancel={cancelDecision}
          />
        </div>
      ) : (
        (answerable || mayDecide || prompt.hasMore) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {options.length > 0 && (
              <>
                <WaitingOptionButtons task={task} options={options} compact={isBanner} disabled={busy} />
                <button
                  ref={(node) => {
                    decisionButtonRefs.current[answerable ? "answer" : "approve"] = node;
                  }}
                  type="button"
                  className={isBanner ? `${QUIET_BUTTON} px-2.5 py-1 text-xs` : QUIET_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding(answerable ? "answer" : "approve")}
                >
                  Other…
                </button>
              </>
            )}
            {answerable && options.length === 0 && (
              <button
                ref={(node) => {
                  decisionButtonRefs.current.answer = node;
                }}
                type="button"
                className={isBanner ? `${PRIMARY_BUTTON} px-2.5 py-1 text-xs` : PRIMARY_BUTTON}
                disabled={busy}
                onClick={() => setDeciding("answer")}
              >
                Answer…
              </button>
            )}
            {mayDecide && options.length === 0 && (
              <>
                <button
                  ref={(node) => {
                    decisionButtonRefs.current.approve = node;
                  }}
                  type="button"
                  className={isBanner ? `${PRIMARY_BUTTON} px-2.5 py-1 text-xs` : PRIMARY_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding("approve")}
                >
                  Approve…
                </button>
                <button
                  ref={(node) => {
                    decisionButtonRefs.current.decline = node;
                  }}
                  type="button"
                  className={isBanner ? `${OUTLINE_BUTTON} px-2.5 py-1 text-xs` : OUTLINE_BUTTON}
                  disabled={busy}
                  onClick={() => setDeciding("decline")}
                >
                  Decline…
                </button>
              </>
            )}
            {prompt.hasMore && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedFor(expanded ? null : request)}
                className={`${QUIET_BUTTON} px-2 py-1 text-xs font-medium`}
              >
                {expanded ? "Show less" : "Show full request"}
              </button>
            )}
          </div>
        )
      )}
    </div>
  );
}

/**
 * Details and controls for a Task: rendered pinned above the conversation on `#/t/T-n`
 * (`inSidebar = false`), or inside `MessageList` as `<TaskOverview>` so it scrolls away
 * cleanly with the workroom messages in the right sidebar (`inSidebar = true`).
 */
export function TaskOverview({
  actions,
  askOpen,
  onToggleAsk,
  onCloseAsk,
  inSidebar = false,
  hidden = false,
  titleRef,
}: {
  readonly actions: TaskActionController;
  readonly askOpen: boolean;
  onToggleAsk(): void;
  readonly onCloseAsk?: (() => void) | undefined;
  readonly inSidebar?: boolean;
  readonly hidden?: boolean;
  readonly titleRef?: Ref<HTMLParagraphElement> | undefined;
}) {
  const askId = useId();
  const {
    task,
    actors,
    busy,
    mayDecide,
    answerable,
    deciding,
    note,
    closing,
    conclusion,
    asking,
    liveActivity,
    queued,
    askRun,
    ask,
    setDeciding,
    setNote,
    setClosing,
    setConclusion,
    change,
    move,
    close,
  } = actions;

  const moveButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const moreMovesButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusMoveRef = useRef<TaskMove | undefined>(undefined);
  const cancelClosing = useCallback(() => {
    if (closing !== undefined) pendingFocusMoveRef.current = closing;
    setClosing(undefined);
  }, [closing, setClosing]);

  useEscapeLayer(!hidden && closing !== undefined && !busy, cancelClosing, "overlay");

  useLayoutEffect(() => {
    if (hidden || closing !== undefined || deciding !== undefined || pendingFocusMoveRef.current === undefined) {
      return;
    }
    const moveTarget = pendingFocusMoveRef.current;
    pendingFocusMoveRef.current = undefined;
    const button = moveTarget.secondary
      ? moreMovesButtonRef.current
      : moveButtonRefs.current.get(moveTarget.status);
    button?.focus({ preventScroll: true });
  }, [hidden, closing, deciding]);

  if (task === undefined) return null;

  const heldUpBy = stillNeededBy(task);
  const mergedPrs = describeTaskMergedPrs(task.merged_prs, task.status);
  const writtenClass = inSidebar ? "" : WRITTEN_PINNED;
  // In the sidebar, a Task waiting for a person or external work pins its prompt banner above MessageList so long conversations never scroll it off screen.
  const showWaitingHere =
    task.status === "waiting" &&
    (!inSidebar || asking) &&
    (task.waiting_note !== null || (!inSidebar && (mayDecide || answerable)));

  const Wrapper = inSidebar ? "div" : "section";

  return (
    <Wrapper aria-label={inSidebar ? undefined : `Task ${task.ref}`} className="border-b border-ink-200 px-4 py-3 text-sm dark:border-ink-800">
      <p ref={titleRef} className="text-base leading-snug font-semibold break-words">
        {task.title}
      </p>
      <p className={`mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 ${META}`}>
        {!inSidebar && <span className={`${CHIP} ${asking ? TONE.sea : TASK_STATUS_TONE[task.status]}`}>{statusLabel(task)}</span>}
        {liveActivity !== null && (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-700 dark:text-ink-300">
            <Working label={`@${liveActivity.agentHandle} is working on ${task.ref}`} />
            {(liveActivity.summary !== null || liveActivity.byOtherAgent) && (
              <span className="truncate font-mono">
                {liveActivity.byOtherAgent
                  ? `@${liveActivity.agentHandle}${liveActivity.summary === null ? "" : `: ${liveActivity.summary}`}`
                  : liveActivity.summary}
              </span>
            )}
            {liveActivity.age !== null && (
              <span className={`shrink-0 ${liveActivity.stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-ink-400 dark:text-ink-500"}`}>
                {liveActivity.summary !== null || liveActivity.byOtherAgent ? `· ${liveActivity.age}` : liveActivity.age}
              </span>
            )}
          </span>
        )}
        {queued !== undefined && (
          <span role="status" className="inline-flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-ink-700 dark:text-ink-300">
            <span className={`${CHIP} ${TONE.amber}`}>{WAKE_WAIT_LABEL[queued.reason]}</span>
            <span className="min-w-0 break-words">
              @{queued.agent_handle} waits since {formatTime(queued.since)}:{" "}
              {queued.reason === "busy" ? (
                <BusyWaitNote target={queued.busyTarget} />
              ) : (
                formatWakeWait(queued, queued.heldBy, (iso) => formatTime(iso))
              )}
            </span>
          </span>
        )}
        {askRun !== undefined && (
          <AskButton
            entry={ask}
            handle={askRun.agent_handle}
            open={askOpen}
            onToggle={onToggleAsk}
            controls={askId}
            label={`Ask @${askRun.agent_handle}`}
            className="-my-1 px-1.5 py-0.5 text-xs"
          />
        )}
        <span className="flex max-w-full min-w-0 items-center gap-1">
          For
          <Select
            label="Who has the Task"
            value={task.assignee}
            disabled={busy}
            options={[
              { value: null, label: "nobody" },
              // An archived agent can be given no Task; one that had this Task still shows as having it.
              ...actors
                .filter((actor) => !isArchived(actor) || actor.handle === task.assignee)
                .map((actor) => ({ value: actor.handle, label: `@${actor.handle}${actor.kind === "agent" ? " (agent)" : ""}` })),
            ]}
            onChange={(assignee) => void change({ assignee })}
            className="max-w-full border-transparent px-1.5 py-0.5 text-xs font-medium text-ink-700 hover:border-ink-200 dark:text-ink-200 dark:hover:border-ink-700"
          />
        </span>
        {task.home !== null && (
          <span className="min-w-0 break-words">
            Seen by whoever sees{" "}
            <a href={hashForTarget(task.home.target)} className={`inline-flex max-w-full items-center gap-0.5 align-bottom ${LINK}`}>
              <ChannelIcon kind={task.home.kind === "private" ? "private" : "channel"} className="size-3 text-ink-400 dark:text-ink-500" />
              <span className="truncate">{channelBareName(task.home)}</span>
              {task.home.kind === "private" && <span className="sr-only"> (private channel)</span>}
            </a>
            {task.home.archived_at != null && <span className="text-ink-400 dark:text-ink-500"> (archived)</span>}
          </span>
        )}
        {!inSidebar && (
          <a href={BOARD_HASH} className={LINK}>
            Board
          </a>
        )}
        {!inSidebar && <ReferencesChip refText={task.ref} />}
      </p>
      {askOpen && askRun !== undefined && (
        <div className="mt-2.5">
          {/* Keyed by the Run: a draft written for one agent is never sent to another when the Run changes. */}
          <AskPanel
            key={askRun.id}
            id={askId}
            runId={askRun.id}
            handle={askRun.agent_handle}
            entry={ask}
            hidden={hidden}
            onClose={onCloseAsk}
          />
        </div>
      )}
      {showWaitingHere && (
        <TaskWaitingBox
          task={task}
          asking={asking}
          mayDecide={!inSidebar && mayDecide}
          answerable={!inSidebar && answerable}
          deciding={!inSidebar ? deciding : undefined}
          note={note}
          busy={busy}
          hidden={hidden}
          setDeciding={setDeciding}
          setNote={setNote}
          onSubmitDecision={(choice) => void change(choice)}
          variant="card"
        />
      )}
      {task.result !== null && (
        <div className={`${writtenClass} mt-3 rounded-lg bg-ink-50 px-3 py-2.5 ring-1 ring-ink-200 ring-inset dark:bg-ink-800/40 dark:ring-ink-700/60`}>
          <Markdown text={task.result.summary} />
        </div>
      )}
      {mergedPrs !== null && (
        <p className={`mt-2 break-words ${META}`}>
          Merged:{" "}
          {mergedPrs.items.map((pr, index) => (
            <span key={pr.key}>
              {index > 0 && ", "}
              <a href={pr.url} target="_blank" rel="noopener noreferrer" className={LINK} title={pr.title}>
                PR {pr.name}
              </a>
              {pr.note}
            </span>
          ))}
          {mergedPrs.sharedStatus !== null && ` · ${mergedPrs.sharedStatus}`}
        </p>
      )}
      {task.decisions.length > 0 && (
        <ul aria-label="Decisions" className={`mt-2 space-y-0.5 ${META}`}>
          {task.decisions.map((each) => (
            <li key={each.decided_at} className="break-words">
              {each.decision === "approved" ? (
                <span className="text-emerald-700 dark:text-emerald-400">✓</span>
              ) : (
                <span className="text-red-700 dark:text-red-400">✗</span>
              )}{" "}
              @{each.decided_by} {each.decision}
              {each.request === null ? "" : ` “${each.request}”`}, {formatTime(each.decided_at)}
              {each.note === null ? "" : ` · ${each.note}`}
            </li>
          ))}
        </ul>
      )}
      {heldUpBy.length > 0 && (
        <p className={`mt-2 break-words ${META}`}>
          Needs first:{" "}
          {heldUpBy.map((needed, index) => (
            <span key={needed.ref}>
              {index > 0 && ", "}
              <TaskLink taskRef={needed.ref} className={LINK}>
                {needed.ref}
              </TaskLink>
              {needed.title === null ? "" : ` ${needed.title}`}
            </span>
          ))}
        </p>
      )}
      {task.workspaces.map((workspace) => (
        <p key={workspace.path} className={`mt-2 break-all ${META}`}>
          Worked on in <code className="font-mono">{workspace.path}</code>, branch <code className="font-mono">{workspace.branch}</code>
        </p>
      ))}

      {closing === undefined ? (
        // Approving and declining are above, with what the Task waits for; a decision being written hides the moves.
        deciding === undefined && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {movesFrom(task.status)
              .filter((to) => !to.secondary)
              .map((to) => (
                <button
                  key={to.status}
                  ref={(node) => {
                    if (node === null) moveButtonRefs.current.delete(to.status);
                    else moveButtonRefs.current.set(to.status, node);
                  }}
                  type="button"
                  className={OUTLINE_BUTTON}
                  disabled={busy}
                  onClick={() => move(to)}
                >
                  {to.label}
                </button>
              ))}
            <MoreMenu
              label={`More for ${task.ref}`}
              disabled={busy}
              triggerRef={moreMovesButtonRef}
              actions={movesFrom(task.status)
                .filter((to) => to.secondary)
                .map((to) => ({ label: to.label, danger: to.status === "canceled", onSelect: () => move(to) }))}
            />
          </div>
        )
      ) : (
        <div className="mt-3">
          <textarea
            rows={2}
            autoFocus
            value={conclusion}
            maxLength={MAX_TASK_RESULT_LENGTH}
            onChange={(event) => setConclusion(event.target.value)}
            placeholder={closing.status === "done" ? "What was found or changed (optional)" : "Why it is canceled (optional)"}
            aria-label="Conclusion of the Task"
            className={NOTE_FIELD}
          />
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              className={closing.status === "canceled" ? DANGER_BUTTON : PRIMARY_BUTTON}
              disabled={busy}
              onClick={() => void close(closing)}
            >
              {closing.label}
            </button>
            <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={cancelClosing}>
              Keep it open
            </button>
          </div>
        </div>
      )}
    </Wrapper>
  );
}

/**
 * The Task a conversation is about, pinned above its messages on `#/t/T-n`: what it is,
 * how far it is, whose it is, and the buttons a person moves it with.
 */
export function TaskPanel({ taskRef }: { readonly taskRef: string }) {
  const actions = useTaskActions(taskRef);
  const [askOpen, setAskOpen] = useState(false);
  if (actions.task === undefined) return null;
  return (
    <TaskOverview
      actions={actions}
      askOpen={askOpen}
      onToggleAsk={() => setAskOpen((now) => !now)}
      onCloseAsk={() => setAskOpen(false)}
    />
  );
}
