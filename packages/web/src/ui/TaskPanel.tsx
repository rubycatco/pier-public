import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";

import {
  formatWakeWait,
  heldUpBy,
  MAX_TASK_RESULT_LENGTH,
  type ActorDto,
  type TaskDto,
  type TaskResponse,
  type UpdateTaskBody,
} from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { BOARD_HASH, hashForTarget } from "../routes.ts";
import { channelBareName } from "../sidebar.ts";
import { describeTaskActivity, queuedWakeForTask, type ShownTaskQueuedWake, WAKE_WAIT_LABEL } from "../runs/activity.ts";
import { askEntry, liveRunForTask } from "../runs/sideQuestion.ts";
import { asksAnAgent, mayAnswer, mayDecideApproval, statusLabel } from "../tasks/board.ts";
import { movesFrom, type TaskMove } from "../tasks/taskMoves.ts";
import { activeDecisionFor, type TaskReplyChoice } from "../tasks/taskFormDrafts.ts";
import { requestKeyForTask } from "../tasks/waitingPrompt.ts";
import { ALERT_TEXT, Icon, ChannelIcon, CHIP, CONTENT_TITLE, DANGER_BUTTON, FIELD, formatTime, LINK, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE, Working, PANEL } from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { MoreMenu, reportFailure, Select } from "./kit.tsx";
import { ReferencesChip } from "./References.tsx";
import { PINNED_HEADING, usePinnedRequest } from "./requestLayout.ts";
import { messageOf, useActors, useNow, useRuns, useSession, useTask } from "./session.ts";
import { AskButton, AskPanel } from "./SideQuestion.tsx";
import { TaskWaitingBox } from "./TaskWaitingBox.tsx";
import { TaskLabels } from "./TaskLabels.tsx";
import { TaskReview } from "./TaskReview.tsx";
import { TaskLink } from "./TaskLink.tsx";
import { TaskStageLine, useTaskStage } from "./TaskStage.tsx";
import { isArchived } from "../agents/archived.ts";
import { Who, WhoFace, WhoText } from "./Who.tsx";

export const TASK_STATUS_TONE = {
  backlog: TONE.neutral,
  todo: TONE.neutral,
  in_progress: TONE.sea,
  waiting: TONE.neutral,
  done: TONE.emerald,
  canceled: TONE.neutral,
} as const;

const NOTE_FIELD = `${FIELD} w-full resize-y`;
const META = "text-xs text-ink-500 dark:text-ink-400";
/**
 * On a Task's standalone page the panel stays pinned above the conversation: a long
 * question or conclusion scrolls in its own box and leaves the messages their room.
 */
const WRITTEN_PINNED = "max-h-[calc(var(--app-height,100dvh)*0.4)] overflow-y-auto";

export interface TaskActionController {
  readonly task: TaskDto | undefined;
  readonly loadFailed: boolean;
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
  /** True when the server took the change; a refusal is reported here. */
  change(body: UpdateTaskBody | TaskReplyChoice): Promise<boolean>;
  move(to: TaskMove): void;
  close(to: TaskMove): Promise<void>;
}

/** Shared live state, session-scoped form drafts and mutations for both `TaskPanel` and `TaskPane`. */
export function useTaskActions(taskRef: string): TaskActionController {
  const { api, me, taskDrafts } = useSession();
  const queries = useQueryClient();
  const upperRef = taskRef.toUpperCase();
  const detail = useTask(upperRef);
  const task = detail.data?.task;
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

  const availableMoves = task === undefined ? [] : movesFrom(task);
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

  const change = async (body: UpdateTaskBody | TaskReplyChoice): Promise<boolean> => {
    if (task === undefined) return false;
    setBusy(true);
    let changedOk = false;
    try {
      const changed =
        body === "answer" || body === "discuss"
          ? // The answer is to the question shown: asked again since, the server refuses it. Discussing a request for
            // approval needs it named: without one the server refuses it.
            await api.answerTask(task.ref, {
              answer: note.trim(),
              ...(task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id }),
            })
          : body === "approve" || body === "decline"
            ? // So is the decision: on a request asked anew since, it decides nothing.
              await api.decideTask(task.ref, body, {
                ...(note.trim() === "" ? {} : { note: note.trim() }),
                ...(task.waiting_event_id === null ? {} : { waiting_event_id: task.waiting_event_id }),
              })
            : await api.updateTask(task.ref, body);
      queries.setQueryData<TaskResponse>(["tasks", "one", task.ref], changed);
      if (typeof body === "string") {
        taskDrafts.clearDecision(task.ref, request);
      } else if (body.status === "done" || body.status === "canceled") {
        taskDrafts.clearClosing(task.ref);
      }
      void queries.invalidateQueries({ queryKey: ["tasks"] });
      void queries.invalidateQueries({ queryKey: ["inbox"] });
      changedOk = true;
    } catch (error) {
      // Keep the draft, but do not leave a stale question on screen while waiting for a socket event.
      if (error instanceof ApiError && error.status === 409) {
        void queries.invalidateQueries({ queryKey: ["tasks"] });
        void queries.invalidateQueries({ queryKey: ["inbox"] });
      }
      reportFailure(`${task.ref} was not changed`, messageOf(error));
    }
    setBusy(false);
    return changedOk;
  };

  const move = (to: TaskMove): void => {
    if (to.closes) {
      setClosing(to);
    } else {
      void change({ status: to.status });
    }
  };
  const close = async (to: TaskMove): Promise<void> => {
    await change({ status: to.status, ...(conclusion.trim() === "" ? {} : { result: conclusion.trim() }) });
  };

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
    loadFailed: detail.isError,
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
  titleRef,
}: {
  readonly actions: TaskActionController;
  readonly askOpen: boolean;
  onToggleAsk(): void;
  readonly onCloseAsk?: (() => void) | undefined;
  readonly inSidebar?: boolean;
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

  const stage = useTaskStage(task);
  const moveButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const moreMovesButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusMoveRef = useRef<TaskMove | undefined>(undefined);
  const cancelClosing = useCallback(() => {
    if (closing !== undefined) pendingFocusMoveRef.current = closing;
    setClosing(undefined);
  }, [closing, setClosing]);

  useEscapeLayer(closing !== undefined && !busy, cancelClosing, "overlay");

  useLayoutEffect(() => {
    if (closing !== undefined || deciding !== undefined || pendingFocusMoveRef.current === undefined) {
      return;
    }
    const moveTarget = pendingFocusMoveRef.current;
    pendingFocusMoveRef.current = undefined;
    const button = moveTarget.secondary
      ? moreMovesButtonRef.current
      : moveButtonRefs.current.get(moveTarget.status);
    button?.focus({ preventScroll: true });
  }, [closing, deciding]);

  const answering = mayDecide || answerable;
  const headRef = useRef<HTMLDivElement>(null);
  usePinnedRequest(headRef, !inSidebar && task !== undefined && answering && deciding === undefined, task === undefined ? null : requestKeyForTask(task));

  if (task === undefined) return null;

  const heldUp = heldUpBy(task);
  const writtenClass = inSidebar ? "" : WRITTEN_PINNED;
  // In the sidebar, a Task waiting for a person or external work pins its prompt banner above MessageList so long conversations never scroll it off screen.
  const showWaitingHere =
    task.status === "waiting" &&
    (!inSidebar || asking) &&
    (task.waiting_note !== null || (!inSidebar && (mayDecide || answerable)));

  // Keep status changes separate from the answers. A narrow pane leaves the title row to the request.
  const moves = closing === undefined && deciding === undefined && (
    <span className={`flex flex-wrap items-center gap-1.5 ${inSidebar && !answering ? "mt-2" : ""}`}>
      {movesFrom(task)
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
        actions={movesFrom(task)
          .filter((to) => to.secondary)
          .map((to) => ({ label: to.label, danger: to.status === "canceled", handsOffFocus: to.closes, onSelect: () => move(to) }))}
      />
    </span>
  );

  const Wrapper = inSidebar ? "div" : "section";
  // A request is shown whole while the messages keep their share of the window (`keepsRoom`). It scrolls only past that.
  const panelHeight = answering ? "min-h-0" : "max-h-[calc(var(--app-height,100dvh)*0.55)]";

  return (
    <Wrapper data-task-overview="" aria-label={inSidebar ? undefined : `Task ${task.ref}`} className={`bg-paper px-[max(1rem,50%_-_31rem)] text-sm dark:bg-ink-900 ${inSidebar ? "py-2" : `${panelHeight} overflow-y-auto py-3`}`}>
      {(!inSidebar || !(mayDecide || answerable)) && (
        <div ref={headRef} className={`flex flex-wrap items-start justify-between gap-x-4 gap-y-2 ${inSidebar ? "" : `-mt-3 pt-3 ${PINNED_HEADING} data-in-view:-top-3`}`}>
          <p ref={titleRef} className={`min-w-0 flex-1 break-words ${inSidebar ? "title-type text-base leading-snug" : CONTENT_TITLE}`}>
            {task.title}
          </p>
          {!inSidebar && moves}
        </div>
      )}
      {stage !== undefined && <TaskStageLine stage={stage} className="not-first:mt-1.5" />}
      <p className={`not-first:mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 ${META}`}>
        {!inSidebar && !answering && <span className={`${CHIP} ${asking ? TONE.sea : TASK_STATUS_TONE[task.status]}`}><WhoText text={statusLabel(task)} /></span>}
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
              <span className={`shrink-0 font-mono ${liveActivity.stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-ink-400 dark:text-ink-500"}`}>
                {liveActivity.summary !== null || liveActivity.byOtherAgent ? `· ${liveActivity.age}` : liveActivity.age}
              </span>
            )}
          </span>
        )}
        {queued !== undefined && (
          <span role="status" className="inline-flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-ink-700 dark:text-ink-300">
            <span className={`${CHIP} ${TONE.amber}`}>{WAKE_WAIT_LABEL[queued.reason]}</span>
            <span className="min-w-0 break-words">
              <Who handle={queued.agent_handle} /> waits since <time dateTime={queued.since}>{formatTime(queued.since)}</time>:{" "}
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
                .map((actor) => ({ value: actor.handle, label: actor.handle, icon: <WhoFace handle={actor.handle} /> })),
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
        <TaskLabels task={task} busy={busy} change={change} />
        <TaskReview task={task} busy={busy} change={change} />
        {!inSidebar && (
          <a href={BOARD_HASH} className={LINK}>
            Board
          </a>
        )}
        {!inSidebar && <ReferencesChip refText={task.ref} />}
        {inSidebar && answering && moves}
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
            onClose={onCloseAsk}
          />
        </div>
      )}
      {showWaitingHere && (
        <TaskWaitingBox
          task={task}
          mayDecide={!inSidebar && mayDecide}
          answerable={!inSidebar && answerable}
          deciding={!inSidebar ? deciding : undefined}
          note={note}
          busy={busy}
          setDeciding={setDeciding}
          setNote={setNote}
          onSubmitDecision={(choice) => void change(choice)}
          variant="card"
        />
      )}
      {task.result !== null && (
        <div className={`${PANEL} ${writtenClass} mt-3 px-3 py-3`}>
          <Markdown text={task.result.summary} />
        </div>
      )}
      {task.decisions.length > 0 && (
        <ul aria-label="Decisions" className={`mt-2 space-y-0.5 ${META}`}>
          {task.decisions.map((each) => (
            <li key={each.decided_at} className="break-words">
              {each.decision === "approved" ? (
                <Icon name="check" className="inline size-3.5 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <Icon name="close" className={`inline size-3.5 ${ALERT_TEXT}`} />
              )}{" "}
              <Who handle={each.decided_by} /> {each.decision}
              {each.request === null ? "" : ` “${each.request}”`}, <time dateTime={each.decided_at}>{formatTime(each.decided_at)}</time>
              {each.note === null ? "" : ` · ${each.note}`}
            </li>
          ))}
        </ul>
      )}
      {heldUp.length > 0 && (
        <p className={`mt-2 break-words ${META}`}>
          Needs first:{" "}
          {heldUp.map((needed, index) => (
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

      {inSidebar && !answering && moves}
      {closing !== undefined && (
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
