/**
 * Changing a Task: its status, assignee, labels, waiting state and result (docs/DESIGN.md §4.2 item 2).
 *
 * `tasks.assignee_id` is kept when the Task enters `waiting` and when a Run ends. `uq_active_task_run` allows at
 * most one active Run per Task. When a caller other than that Run reassigns the Task, unassigns it, or moves it to
 * `waiting`, `backlog`, `done` or `canceled`, the Run is fenced (`fenced`) in the same transaction that updates the
 * Task, so nothing it writes afterwards is accepted (the proxy gets `409 LEASE_FENCED` and stops it). Moved to `todo`
 * or `in_progress`, the Task stays its Run's.
 *
 * Reopening (`pier task reopen`, `reopening`) moves a closed Task back to `todo` and writes what is asked now in its
 * workroom in the same transaction, waking the assignee unless the request comes from its own Run.
 *
 * The model it is written with (taskModel.ts) is changed by its assignee or the owner. That is always heard by whoever has
 * the Task, also when its own Run changed it: the event is what the next Run, on the other model, is started for.
 *
 * Becoming `done` needs the Task's pull requests merged when it has worktrees (taskPrs.ts), and, for an agent, what a
 * person chose on a question card taken up (answerTakenUp.ts); every way of making a Task done comes through here.
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  HELD_TASK_STATUSES,
  STILL_WAITING,
  TASK_REVIEW_LABEL,
  TASK_TRANSITIONS,
  taskRef,
  waitingQuestionLines,
  type MessageDto,
  type TaskDto,
  type TaskStatus,
  type UpdateTaskBody,
} from "@pier/shared/protocol";

import { isOwner, requireAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { actorsWhoSee } from "../conversations/access.ts";
import { follow, holdReadState } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, pushDeliveries, runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { InvalidRequestError, PrCheckFailedError, PrNotMergedError, TaskBlockedError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { bringBackForNews } from "../inbox/needsMe.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { closeTask, handOn, settleQuestion } from "../obligations/settle.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { mentionedActorIds } from "../messages/sendMessage.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { askToMerge, listedAnswers, listedAnswersRefusal, mergedAnswer, mergedAnswerRefusal } from "./listedAnswers.ts";
import { refuseUntakenAnswer } from "./answerTakenUp.ts";
import { dropRetriesOfTask, endRun, givenOnTask, type EndedRun } from "../runs/runLifecycle.ts";
import { refuseOutOfReach } from "../runs/placement.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, MODEL_CHANGED, taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";
import { ASSIGNEES_MODEL, chooseModel, refuseOwnWhereMissing, refuseUnoffered } from "./chooseModel.ts";
import { ASKED_BY_RUN_KEY, askedByRun, choiceIn, fullNamesOf, sameModel, type TaskModel } from "./taskModel.ts";
import type { ShownByDependents } from "./changedTasks.ts";
import { addDependencies, dependencyIdsOf, removeDependencies, tasksNoLongerHeldUp } from "./dependencies.ts";
import { enqueueTaskPush } from "../push/queue.ts";
import { findOrigin, postProjection } from "./projection.ts";
import { sayInWorkroom } from "./sayInWorkroom.ts";
import { actorByHandle, handleOf, kindOf, ownerWhoSees, tasksNamed } from "./taskActors.ts";
import { describeMerged, describePr, withMerged, workspaceKey, type PrCheck } from "./taskPrs.ts";
import { dependenciesOf, getTask, namedBy, visibleTaskIds } from "./taskView.ts";
import {
  checkWaitingOptions,
  checkWaitingQuestions,
  currentWaitingOffer,
  sameWaitingOptions,
  sameWaitingQuestions,
  WAITING_OPTIONS_KEY,
  WAITING_QUESTIONS_KEY,
} from "./waitingOptions.ts";
import { ANSWERS_KEY, askLabel, foremostAsk, openAsksOf, OTHERS_OPEN_KEY, WAITING_NOTE_KEY, WAITING_ON_KEY, waitsSince, WAITS_SINCE_KEY, type OpenAsk } from "./asks.ts";
import { endedByHandOn, keepWhatWasAsked, saysAnAsk, whatIsAsked } from "./severalAsks.ts";
import { asksEnded, TASK_CHANGE_KEY, type EventChange, type Settled } from "./taskChange.ts";
import type { DocChange } from "../docs/changeDoc.ts";
import { putDocChangesUnder } from "../docs/docChanges.ts";
import { heldActionOfEvent, prepareAction, sameHeldAction, WAITING_ACTION_KEY, type PreparedAction } from "./waitingAction.ts";
import { reopenWorkspaces } from "./workspaces.ts";
import { callOffWakesOfClosedTask, CLOSES_TASK } from "../wakes/wakes.ts";
import { refuseArchivedAgents } from "../actors/agentArchive.ts";
import { checkReviewLabelPermission } from "../panels/panelView.ts";
import { cancelRunningPanelsOfClosedTask, type StoppedPanelRun } from "../panels/settlePanel.ts";

const isHeld = (status: TaskStatus): boolean => (HELD_TASK_STATUSES as readonly TaskStatus[]).includes(status);
const isClosed = (status: TaskStatus): boolean => status === "done" || status === "canceled";
/** Its assignee works on it, or may begin to. */
const isWorkedOn = (status: TaskStatus): boolean => status === "todo" || status === "in_progress";
const spoken = (status: TaskStatus): string => status.replace("_", " ");
const LABELS_CHANGED = "changed its labels";

/** What a request did to a Task, and what followed from it that others have to be told. */
export interface TaskChange {
  readonly task: TaskDto;
  /** The Task's Run, ended because the Task was moved or handed on from outside it. Its daemon has yet to hear. */
  readonly endedRun?: EndedRun | undefined;
  /** What was posted where the Task came from. */
  readonly projection?: MessageDto | undefined;
  /** What was said in the workroom with the change: the brief of a new Task, or what is asked of a reopened one. */
  readonly said?: MessageDto | undefined;
  /** Workrooms of the Tasks that were told nothing holds them up any more. */
  readonly unblockedWorkroomIds: readonly string[];
  /** What of it changed that the Tasks depending on it show, when any did (tasks/changedTasks.ts). */
  readonly shown?: ShownByDependents | undefined;
  /** Wakes still to come in its workroom were called off, as it was closed. */
  readonly calledOffWakes?: boolean | undefined;
  /** The events this left in workrooms for whoever has the Task there to hear of. Whether they woke anyone is another matter (runs/notWoken.ts). */
  readonly wakingEventIds?: readonly string[] | undefined;
  /** The version of the Doc a new Task's number was appended to (tasks/fromDoc.ts), told as a Doc edit is. */
  readonly docChange?: (DocChange & { readonly event: MessageDto }) | undefined;
  /** In-flight review `panel_runs` aborted because the Task was closed; their daemons are told after commit. */
  readonly stoppedPanelRuns?: readonly StoppedPanelRun[] | undefined;
  /** An agent's Run began or stopped `editing` a Doc with this (`RunDto.editing`): the live Runs are to be read again. */
  readonly editingChanged?: boolean | undefined;
  /** What was asked now took the place of an open question: its number in the workroom. */
  readonly replacedAsk?: number | undefined;
}

/**
 * Changes a Task: its status along the allowed transitions, who has it, what
 * it waits for, its conclusion, its dependencies and labels. Everything asked
 * for happens, or nothing does. What changed is recorded in the workroom.
 */
export async function updateTask(
  tx: DbTx,
  actor: Actor,
  reference: string,
  body: UpdateTaskBody,
  options: {
    /** What the workroom's record of the change says first, such as an approval. */
    readonly lead?: string;
    /**
     * The Task is being reopened, and this is what is asked of it now: said in the workroom after the record
     * of the change. Refused unless the Task is closed.
     */
    readonly reopening?: string;
    /**
     * The change is the answer of whom the Task waits for (`answerTask`), who may be an agent
     * other than the one that has the Task: it puts the Task back in progress all the same.
     */
    readonly answering?: boolean;
    /**
     * The one thing the change answers or decides, of what the Task asks (`answerTask`, `decideTask`), and how. What else
     * it asks stays open, and the Task waiting with it.
     */
    readonly settles?: Settled & { readonly ask: OpenAsk };
    /**
     * What the daemons holding the Task's worktrees said of its pull requests, read just before (`taskPrs.ts`).
     * A change that makes the Task done is refused while one of them is open, or when they could not be read.
     */
    readonly prs?: PrCheck | undefined;
    readonly wakeDepthLimit?: number | undefined;
  } = {},
): Promise<TaskChange> {
  const { lead, reopening, answering = false, settles, prs, wakeDepthLimit = DEFAULT_WAKE_DEPTH_LIMIT } = options;
  // The Task's row is locked until commit: two changes to one Task happen one after the other.
  // Not `FOR UPDATE`: that would also keep others from adding a dependency on this Task, whose
  // foreign key only needs the row to stay, and two Tasks made to depend on each other at the
  // same moment would deadlock instead of one being refused.
  const named = namedBy(reference);
  const [task] = named === undefined ? [] : await tx.select().from(tasks).where(named).for("no key update");
  if (task === undefined || !(await visibleTaskIds(tx, actor.id, [task.id])).has(task.id)) {
    throw new TaskNotFoundError(reference);
  }
  // Locks are taken in one order everywhere: a Task's row, Runs' rows, wakes' rows, the dependency lock, conversations.
  // The caller's Run after the Task, then, or it and someone taking this Task from it would wait for each other.
  // The Run at work on the Task. A change from outside it may end it; that is decided below,
  // but its row is locked here, before any lock that the Run's own requests take after theirs.
  const [tasksRun] = await tx
    .select({ id: runs.id, agentId: runs.agentId })
    .from(runs)
    .where(and(eq(runs.taskId, task.id), inArray(runs.status, ACTIVE_RUN_STATUSES)));
  const fromItsOwnRun = tasksRun !== undefined && tasksRun.id === actor.run?.id;
  const lockTasksRun = async (): Promise<void> => {
    if (tasksRun !== undefined && !fromItsOwnRun) await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, tasksRun.id)).for("update");
  };
  // Of two Runs, the one with the lower id first. Two Runs that change each other's Tasks at the same moment
  // each keep themselves live and lock the other: the caller's always first, they would wait for each other.
  const tasksRunFirst = tasksRun !== undefined && actor.run !== undefined && tasksRun.id < actor.run.id;
  if (tasksRunFirst) await lockTasksRun();
  const callersRun = actor.run === undefined ? undefined : await holdRunLive(tx, actor.run.id);
  if (!tasksRunFirst) await lockTasksRun();

  const ref = taskRef(task.taskNumber);
  const changes: string[] = lead === undefined ? [] : [lead];
  if (reopening !== undefined && !isClosed(task.status)) {
    throw new TaskConflictError(`${ref} is ${spoken(task.status)}, not closed: there is nothing to reopen. Say what you ask in its conversation: pier send ${ref} "..."`);
  }
  // People hand Tasks around and move them along. An agent leaves a Task that is someone else's
  // where it is and whose it is, whatever its status: taking one that is only waiting to be
  // started would be taking it all the same. So it does what the Task asks, its result and what it
  // needs first: an answer or an approval goes to whoever has the Task, for what they asked.
  const anothers = !answering && actor.kind === "agent" && task.assigneeId !== null && task.assigneeId !== actor.id;
  const refuseAnothers = (): never => {
    throw new TaskConflictError(`${ref} is someone else's (${spoken(task.status)}). Ask them, or a person, to hand it over.`);
  };
  const saysWhatItAsks = saysAnAsk(body);
  // Also when the status asked for is the one it has: an agent that lost the race for a Task must hear that it did.
  if (anothers && (body.status !== undefined || saysWhatItAsks || body.result !== undefined || body.remove_dependencies !== undefined)) refuseAnothers();

  // --- What must be done first ---
  const toAdd = await tasksNamed(tx, actor.id, body.add_dependencies ?? []);
  const toRemove = await tasksNamed(tx, actor.id, body.remove_dependencies ?? []);
  const both = toAdd.find((each) => toRemove.some((other) => other.id === each.id));
  if (both !== undefined) throw new InvalidRequestError(`${taskRef(both.number)} is named both as needed first and as no longer needed.`);
  // Only what differs from what the Task already needs is a change.
  const needed = new Set(toAdd.length + toRemove.length === 0 ? [] : await dependencyIdsOf(tx, task.id));
  const added = toAdd.filter((each) => !needed.has(each.id));
  const removed = toRemove.filter((each) => needed.has(each.id));
  await removeDependencies(
    tx,
    task.id,
    removed.map((each) => each.id),
  );
  await addDependencies(tx, { id: task.id, number: task.taskNumber }, added);
  if (added.length > 0) changes.push(`now needs ${added.map((each) => taskRef(each.number)).join(", ")} first`);
  if (removed.length > 0) changes.push(`no longer needs ${removed.map((each) => taskRef(each.number)).join(", ")}`);

  // --- Who has it ---
  let assigneeId = task.assigneeId;
  if (body.assignee !== undefined) {
    const assignee = body.assignee === null ? null : await actorByHandle(tx, body.assignee);
    if (assignee !== null && !(await actorsWhoSee(tx, task.workroomConversationId, [assignee.id])).has(assignee.id)) {
      throw new InvalidRequestError(`@${assignee.handle} cannot see ${ref}, so cannot be given it.`);
    }
    if ((assignee?.id ?? null) !== task.assigneeId) {
      if (anothers) refuseAnothers();
      assigneeId = assignee?.id ?? null;
      changes.push(assignee === null ? "left it to nobody" : `gave it to @${assignee.handle}`);
    }
  }

  // --- What it asks already (asks.ts), each of which ends on its own (severalAsks.ts) ---
  const open = task.status === "waiting" ? ((await openAsksOf(tx, [task.id])).get(task.id) ?? []) : [];
  const settled = open.filter((ask) => settles !== undefined && ask.eventId === settles.ask.eventId);
  const endedAlone = settled.length > 0 ? settled : assigneeId !== task.assigneeId ? endedByHandOn(open, assigneeId) : [];
  const stillOpen = open.filter((ask) => !endedAlone.includes(ask));

  // --- How far it is ---
  const endsTheWait = open.length > 0 && stillOpen.length === 0 && !saysWhatItAsks;
  const status = settled.length > 0 && stillOpen.length > 0 ? task.status : (body.status ?? (endsTheWait ? "in_progress" : task.status));
  if (status !== task.status) {
    if (!TASK_TRANSITIONS[task.status].includes(status)) {
      throw new TaskConflictError(
        `${ref} is ${spoken(task.status)} and cannot become ${spoken(status)}. From here it can become: ${TASK_TRANSITIONS[task.status].map(spoken).join(", ")}.`,
      );
    }
    changes.push(`${spoken(task.status)} → ${spoken(status)}`);
  }
  if (isHeld(status)) {
    if (body.assignee === null) {
      throw new TaskConflictError(`${ref} is ${spoken(status)}: someone has to have it. Put it back to todo to leave it to nobody.`);
    }
    // Starting a Task nobody has is claiming it.
    if (assigneeId === null) {
      assigneeId = actor.id;
      changes.push(`@${actor.handle} took it`);
    }
  }
  if (status === "in_progress" && task.status !== "in_progress") {
    // An agent that gives a Task to someone else in this request does not start it for them.
    if (!answering && body.status !== undefined && actor.kind === "agent" && assigneeId !== actor.id) {
      throw new TaskConflictError(`${ref} is someone else's to start. Only they or a person start it.`);
    }
    // Only a start is held up. A Task back from waiting was started already, and a Task it needs first may have been
    // reopened since: an answer or approval to it must still land (T-1150). Back in progress, that one holds it up.
    if (task.status === "todo") {
      // After the changes above: what this request removes no longer holds the Task up, what it adds does.
      const blockedBy = ((await dependenciesOf(tx, actor.id, [task.id])).get(task.id) ?? []).filter(
        (dependency) => dependency.status !== "done",
      );
      if (blockedBy.length > 0) throw new TaskBlockedError(ref, blockedBy);
    }
  }

  // --- Its pull requests: a Task is done once its work is merged (T-39), and keeps those that were (T-108) ---
  let mergedPrs = task.mergedPrs;
  let newlyMerged: typeof mergedPrs = [];
  if (status === "done" && task.status !== "done") {
    const held = await tx
      .select({ runnerId: taskWorkspaces.runnerId, repoPath: taskWorkspaces.repoPath })
      .from(taskWorkspaces)
      .where(eq(taskWorkspaces.taskId, task.id));
    if (held.length > 0) {
      const check: PrCheck = prs ?? { kind: "not_checked", reason: "nothing read them" };
      if (check.kind === "failed") {
        throw new PrCheckFailedError(`${ref} is not done: ${check.reason}. Nothing was changed; try again in a moment.`);
      }
      if (check.kind === "checked" && check.open.length > 0) {
        throw new PrNotMergedError(
          [
            `${ref} is not done: ${check.open.length === 1 ? "its pull request is" : "its pull requests are"} not merged yet:`,
            ...check.open.map((pr) => `  ${describePr(pr)}`),
            "A Task is done once its work is merged. Unless a person already told you to merge, ask for a yes, and merge once approved:",
            askToMerge(ref, check.open.map((pr) => `PR #${pr.number} (${pr.url})`).join(" and "), check.open.length === 1 ? "it" : "them"),
            `If it is given up, close it on GitHub; then ${ref} can be done or canceled.`,
          ].join("\n"),
          check.open,
        );
      }
      if (check.kind === "checked" && held.some((each) => !check.workspaces.has(workspaceKey(each.runnerId, each.repoPath)))) {
        throw new PrCheckFailedError(`${ref} is not done: it got another worktree while its pull requests were read. Nothing was changed; try again.`);
      }
      if (check.kind === "not_checked") changes.push(`its pull requests were not checked: ${check.reason}`);
      const found = check.merged ?? [];
      const known = new Set(mergedPrs.map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`));
      newlyMerged = withMerged([], found.filter((pr) => !known.has(`${pr.repo.toLowerCase()}#${pr.number}`)));
      mergedPrs = withMerged(mergedPrs, found, new Date().toISOString());
      if (newlyMerged.length > 0) changes.push(`merged: ${newlyMerged.map(describeMerged).join(", ")}`);
      if ((check.unread ?? []).length > 0) changes.push(`its merged pull requests were not all recorded: ${(check.unread ?? []).join("; ")}`);
    }
    // --- And what a person chose on a question card is taken up, when an agent closes it (T-1341, a trial) ---
    if (actor.kind === "agent" && newlyMerged.length === 0) {
      await refuseUntakenAnswer(tx, actor, { id: task.id, number: task.taskNumber, workroomId: task.workroomConversationId }, body.result ?? task.result?.summary ?? null);
    }
  }

  // --- What it waits for ---
  if (status !== "waiting" && saysWhatItAsks && body.waiting_for === undefined) {
    throw new InvalidRequestError("What a Task waits for is said together with status waiting.");
  }
  // An admin agent's request for the server to do something once an owner approves (waitingAction.ts).
  let action: PreparedAction | undefined;
  if (body.waiting_action !== undefined) {
    if (body.waiting_on !== "approval") throw new InvalidRequestError("What the server is to do is asked with waiting_on approval.");
    requireAdminAgent(actor);
    if (body.waiting_options !== undefined || body.waiting_questions !== undefined) {
      throw new InvalidRequestError("A request for the server to do something comes with its own options; leave waiting_options and waiting_questions out.");
    }
    const prepared = await prepareAction(tx, actor, body.waiting_action);
    action = { ...prepared, note: `${prepared.note}${body.waiting_note === undefined ? "" : `\n\nWhy: ${body.waiting_note}`}` };
  }
  // What is asked now takes the place of one at most, and keeps of it what is not said anew.
  const asking = status === "waiting" && saysWhatItAsks ? await whatIsAsked(tx, task, stillOpen, body, action) : undefined;
  const replaced = asking === undefined ? foremostAsk(stillOpen) : asking.replaced;
  const before =
    open.length === 0
      ? task
      : { waitingOn: replaced?.on ?? null, waitingNote: replaced?.note ?? null, waitingForId: replaced?.askedId ?? null, waitingEventId: replaced?.eventId ?? null };
  const waitingOn = status === "waiting" ? (body.waiting_on ?? before.waitingOn) : null;
  if (status === "waiting" && waitingOn === null) {
    throw new InvalidRequestError("Say what the Task waits for: answer, approval or external.");
  }
  const waitingNote = status !== "waiting" ? null : (action?.note ?? body.waiting_note ?? (body.waiting_on === undefined ? before.waitingNote : null));
  // An approval is the owner's to give, the one person Pier serves: they may be named, and naming anyone else is
  // refused. An answer is whoever's is named, else whom the Task already waited for, else the owner's. An
  // agent may be asked for an answer, never for an approval, and never the agent that has the Task.
  const waitsForSomeone = status === "waiting" && waitingOn !== "external";
  if (body.waiting_for !== undefined && !waitsForSomeone) {
    throw new InvalidRequestError("Only a Task waiting for an answer or approval waits for someone.");
  }
  const mayWaitForAgent = (agentId: string): boolean => waitingOn === "answer" && agentId !== assigneeId;
  let waitingForId: string | null = null;
  let waitingForHandle: string | undefined;
  let waitingForKind: "human" | "agent" | undefined;
  if (status === "waiting" && !saysWhatItAsks) {
    waitingForId = before.waitingForId;
    waitingForKind = replaced?.askedKind ?? undefined;
  } else if (waitsForSomeone) {
    const whom = body.waiting_for === undefined ? undefined : await actorByHandle(tx, body.waiting_for);
    const earlierId = asking?.askedId ?? null;
    const earlierKind = earlierId === null || whom !== undefined ? undefined : await kindOf(tx, earlierId);
    if (waitingOn === "approval") {
      if (whom?.kind === "agent") throw new InvalidRequestError(`@${whom.handle} is an agent. Only a person approves; an agent can be asked for an answer.`);
      if (whom !== undefined && !isOwner(whom)) throw new InvalidRequestError(`@${whom.handle} is not the owner: only the owner approves.`);
      // Only someone who sees the Task can find it and decide on it: a private Home may leave the owner out.
      const owner = whom === undefined ? await ownerWhoSees(tx, task) : whom.id;
      if (owner === undefined || !(await actorsWhoSee(tx, task.workroomConversationId, [owner])).has(owner)) {
        throw new InvalidRequestError(`The owner does not see ${ref}, so cannot approve it here. Ask in a Task they see.`);
      }
      waitingForId = owner;
      waitingForHandle = whom?.handle;
      waitingForKind = "human";
    } else if (whom !== undefined) {
      if (whom.kind === "agent" && !mayWaitForAgent(whom.id)) {
        throw new InvalidRequestError(`@${whom.handle} has ${ref}: ask another agent, or a person.`);
      }
      if (!(await actorsWhoSee(tx, task.workroomConversationId, [whom.id])).has(whom.id)) {
        throw new InvalidRequestError(`@${whom.handle} cannot see ${ref}, so cannot answer for it.`);
      }
      waitingForId = whom.id;
      waitingForHandle = whom.handle;
      waitingForKind = whom.kind;
    } else if (earlierId !== null && (earlierKind === "human" || mayWaitForAgent(earlierId))) {
      waitingForId = earlierId;
      waitingForKind = earlierKind;
    } else {
      const owner = await ownerWhoSees(tx, task);
      if (owner === undefined) {
        throw new InvalidRequestError(`Nobody to ask is known for ${ref}: name who is to answer (waiting_for, or --for @handle).`);
      }
      waitingForId = owner;
      waitingForKind = "human";
    }
  }
  // The options and questions belong to the request: kept while it is still asked, none unless given when it is said anew.
  const earlier = task.status === "waiting" ? await currentWaitingOffer(tx, before.waitingEventId) : { options: [], questions: [] };
  const keepsEarlier =
    body.waiting_on === undefined &&
    body.waiting_note === undefined &&
    body.waiting_options === undefined &&
    body.waiting_questions === undefined;
  const waitingOptions =
    status !== "waiting"
      ? []
      : action !== undefined
        ? [...action.options]
        : (body.waiting_options ?? (keepsEarlier ? earlier.options : []));
  const waitingQuestions = status !== "waiting" || action !== undefined ? [] : (body.waiting_questions ?? (keepsEarlier ? earlier.questions : []));
  // Kept while the same request is still asked; asked anew without one, also in the same words, approving it does nothing but record it.
  const earlierAction = task.status === "waiting" ? (await heldActionOfEvent(tx, before.waitingEventId))?.held : undefined;
  checkWaitingOptions(waitingOn, waitingOptions);
  checkWaitingQuestions(waitingOn, waitingQuestions, waitingOptions);
  const waitsForAgent = waitingForKind === "agent";
  // What it waits for is asked anew, and an answer to what was asked before answers nothing: when it starts
  // to wait, or asks something or someone else. The record says what is asked. Handed on, a Task asks nothing anew: what
  // it still waits for stays as it is.
  const asksAnew =
    status === "waiting" &&
    (status !== task.status ||
      waitingOn !== before.waitingOn ||
      waitingNote !== before.waitingNote ||
      waitingForId !== before.waitingForId ||
      !sameWaitingOptions(waitingOptions, earlier.options) ||
      !sameWaitingQuestions(waitingQuestions, earlier.questions) ||
      (!keepsEarlier && !sameHeldAction(action?.held, earlierAction)));
  // A question to a person is refused when it offers "it is merged" as an answer, with buttons or without: a merge is
  // asked for as an approval (T-1710). So is one listing the answers to pick from in its text, with no buttons (T-697).
  if (asksAnew && waitingOn === "answer" && waitingForKind === "human" && action === undefined) {
    const offered = [...waitingOptions, ...waitingQuestions.flatMap((question) => question.options)].map((option) => option.text);
    const merged = mergedAnswer([waitingNote ?? "", ...waitingQuestions.map((question) => question.text)].join("\n"), offered);
    if (merged !== undefined) throw new InvalidRequestError(mergedAnswerRefusal(ref, merged));
    const listed = offered.length > 0 || waitingNote === null ? undefined : listedAnswers(waitingNote);
    if (listed !== undefined) throw new InvalidRequestError(listedAnswersRefusal(ref, listed));
  }
  // Everything still asked once this is done, what is asked anew aside.
  const others = status !== "waiting" ? [] : stillOpen.filter((ask) => !asksAnew || ask !== replaced);
  const unasked = open.filter((ask) => !settled.includes(ask) && !others.includes(ask));
  if (others.length > 0 && unasked.length > 0) changes.push(`no longer asks ${unasked.map(askLabel).join(", ")}`);
  if (asksAnew) {
    waitingForHandle ??= waitingForId === null ? undefined : (await handleOf(tx, waitingForId));
    const from = waitingForHandle === undefined ? "" : ` from @${waitingForHandle}`;
    const what = waitingOn === "external" ? "something outside Pier" : waitsForAgent ? `an answer${from}` : `a person's ${waitingOn}${from}`;
    // The questions are said with it, for whoever reads the workroom later rather than the Task (T-473).
    const asked = waitingQuestions.length === 0 ? "" : `\n\nQuestions:\n${waitingQuestionLines(waitingQuestions).join("\n")}`;
    changes.push(`${others.length > 0 ? "also " : ""}waits for ${what}${waitingNote === null ? "" : `: ${waitingNote}`}${asked}`);
  }

  if (settled.length > 0 && others.length > 0) changes.push(STILL_WAITING);
  // The Task's own word for what it waits for (asks.ts): what is asked anew, unless that asks an agent while a person is asked.
  const foremost = asksAnew ? foremostAsk([...others, { askedKind: waitingForKind ?? null }]) : foremostAsk(others);
  const keptForemost = foremost !== undefined && "eventId" in foremost ? foremost : undefined;

  // --- Its conclusion ---
  if (body.result !== undefined && !isClosed(status)) {
    throw new InvalidRequestError("A Task has a result once it is done or canceled.");
  }
  const result = isClosed(status) ? (body.result === undefined ? task.result : { summary: body.result }) : null;
  if (body.result !== undefined && body.result !== task.result?.summary) changes.push(`result: ${body.result}`);

  if (body.title !== undefined && body.title !== task.title) changes.push(`renamed to: ${body.title}`);

  // --- Labels ---
  const labels: Record<string, string> = { ...task.labels };
  for (const [name, value] of Object.entries(body.labels ?? {})) {
    if (value === null) delete labels[name];
    else labels[name] = value;
  }
  checkReviewLabelPermission({
    actor,
    nextReviewLabel: labels[TASK_REVIEW_LABEL],
    previousReviewLabel: task.labels[TASK_REVIEW_LABEL],
    allowedForAgent: callersRun !== undefined && callersRun.taskId === task.id && assigneeId === actor.id,
    taskDisplay: ref,
  });
  if (JSON.stringify(labels) !== JSON.stringify(task.labels)) changes.push(LABELS_CHANGED);

  // --- What it is written with: by the labels and the assignee it has from now on ---
  const hadModel = choiceIn(task);
  let model = hadModel;
  if (body.model !== undefined) {
    if (!(actor.kind === "human" ? isOwner(actor) : actor.id === task.assigneeId || actor.id === assigneeId)) {
      throw new TaskConflictError(`Only whoever has ${ref}, or the owner, changes the model it is written with. Nothing was changed.`);
    }
    if (isClosed(status)) throw new TaskConflictError(`${ref} is ${spoken(status)}: nothing more is written for it. Reopen it first. Nothing was changed.`);
    const chosen = body.model === null || body.model.trim().toLowerCase() === ASSIGNEES_MODEL ? null : body.model;
    model = chosen === null ? null : await chooseModel(tx, ref, chosen, { id: task.id, labels }, assigneeId);
    if (chosen === null && hadModel !== null) await refuseOwnWhereMissing(tx, ref, { id: task.id, labels }, assigneeId);
  }
  const modelChanged = model === null || hadModel === null ? model !== hadModel : !sameModel(model, hadModel);
  if (modelChanged) {
    // The next Run is started by the event: too many hops from a person's message, it would wake nobody, and nobody would go on.
    const limit = taskWakeDepthLimit(wakeDepthLimit);
    if (wakeDepthOf(actor, callersRun) >= limit) {
      throw new TaskConflictError(`${ref} stays with the model it has: this is hop ${wakeDepthOf(actor, callersRun)} since a person's message, and from hop ${limit} on nothing agents do wakes an agent, so nobody would go on with it. A person's message starts the count over. Nothing was changed.`);
    }
    // The sentence stands after the name of whoever changed it.
    changes.push(`chose ${model === null ? "the assignee's own model" : await calledNow(tx, model)} to write this Task from now on`);
  }

  if (changes.length === 0) return { task: await getTask(tx, actor.id, task.id), unblockedWorkroomIds: [] };

  // An archived agent has no open Task and answers for none (actors/agentArchive.ts): whether the request names it,
  // claims the Task for it, or reopens one it had. Its row is locked after the Task's and the Runs' rows.
  await refuseArchivedAgents(
    tx,
    isClosed(status) ? [assigneeId === task.assigneeId ? null : assigneeId] : [assigneeId, waitingForId],
    () => `it cannot have ${ref} or be asked to answer for it`,
  );
  // Whoever has it from now on, given it or claiming it, can go on with it where its worktree is.
  if (assigneeId !== null && assigneeId !== task.assigneeId && !isClosed(status)) {
    await refuseOutOfReach(tx, { ...task, labels }, assigneeId, model);
    if (model !== null) await refuseUnoffered(tx, ref, model, { id: task.id, labels }, assigneeId);
  }

  // Asked while it waits already, it goes on with the wait it is in.
  const waitedSince = asksAnew && task.status === "waiting" ? await waitsSince(tx, task.id) : undefined;

  await tx
    .update(tasks)
    .set({
      title: body.title ?? task.title,
      status,
      waitingOn: keptForemost?.on ?? waitingOn,
      waitingNote: keptForemost === undefined ? waitingNote : keptForemost.note,
      waitingForId: keptForemost === undefined ? waitingForId : keptForemost.askedId,
      // Set to the event below when that asks it.
      waitingEventId: keptForemost !== undefined ? keptForemost.eventId : status === "waiting" && !asksAnew ? task.waitingEventId : null,
      assigneeId,
      runtime: model?.runtime ?? null,
      model: model?.model ?? null,
      effort: model?.effort ?? null,
      labels,
      result,
      mergedPrs,
      updatedAt: sql`now()`,
    })
    .where(eq(tasks.id, task.id));
  if (isClosed(task.status) && !isClosed(status)) await reopenWorkspaces(tx, task.id);

  // A Run works on a Task for the agent that has it, for as long as the Task is to be worked on. When someone
  // else hands the Task on, closes it or puts it away, the Run ends in this transaction: nothing it does
  // afterwards is accepted. Moved to todo or to in progress, the Task is still the Run's to work on.
  const takenFromItsRun =
    tasksRun !== undefined &&
    !fromItsOwnRun &&
    (assigneeId !== tasksRun.agentId || (status !== task.status && status !== "todo" && status !== "in_progress"));
  // What its turns there were given, before their Run ends and what failed is dropped (`handOn`, below).
  const workroom = { id: task.id, workroomId: task.workroomConversationId };
  const givenThrough = assigneeId === task.assigneeId || task.assigneeId === null ? 0 : await givenOnTask(tx, workroom, task.assigneeId);
  const endedRun = takenFromItsRun ? await endRun(tx, tasksRun.id, "fenced", new Date()) : undefined;
  // A turn of the Task that failed is not done again once the Task has left its assignee's hands, even if it comes back;
  // nor is one that failed while it was out of them, such as the turn that closed it, once it is back.
  if (assigneeId !== task.assigneeId || (status !== task.status && !(isWorkedOn(status) && isWorkedOn(task.status)))) {
    await dropRetriesOfTask(tx, task.id);
  }

  // What was set to come back to the Task ends with it, and reopening brings none back (wakes/wakes.ts).
  let calledOff: string | undefined;
  let stoppedPanelRuns: readonly StoppedPanelRun[] | undefined;
  if (!isClosed(task.status) && isClosed(status)) {
    calledOff = await callOffWakesOfClosedTask(tx, task.workroomConversationId, actor.id, new Date());
    if (calledOff !== undefined) changes.push(calledOff);
    stoppedPanelRuns = await cancelRunningPanelsOfClosedTask(tx, task.id, new Date());
  }

  // What the sentence says, for the server to read (taskChange.ts). Always there, or the sentence would be read instead.
  const recordedChange: EventChange = {
    ...(status === task.status ? {} : { status: { from: task.status, to: status } }),
    ...(settles === undefined ? {} : { settled: { as: settles.as, words: settles.words } }),
    ...asksEnded(open, others),
    ...(newlyMerged.length === 0 ? {} : { merged: newlyMerged.map((pr) => `${pr.repo}#${pr.number}`) }),
  };

  const wakeDepth = wakeDepthOf(actor, callersRun);
  const unblocked = status === "done" && task.status !== "done" ? await tasksNoLongerHeldUp(tx, task.id) : [];
  // Where the Task came from hears when it asks a person something. What one agent asks another is between them, in the
  // workroom.
  const startsWaitingForAPerson = waitsForSomeone && !waitsForAgent && asksAnew;
  const origin =
    (status !== task.status && isClosed(status)) || startsWaitingForAPerson
      ? await findOrigin(tx, task.originMessageId)
      : undefined;
  await lockConversationsInOrder(tx, [
    task.workroomConversationId,
    ...unblocked.map((other) => other.workroomConversationId),
    ...(origin === undefined ? [] : origin.lockIds),
  ]);

  // Under the workroom's lock, as whoever speaks there writes these rows (messages/sendMessage.ts): what was being said
  // while the Task changed hands is there to hand on, and neither waits for a row the other holds.
  if (assigneeId !== null && assigneeId !== task.assigneeId) await follow(tx, [assigneeId], task.workroomConversationId);
  // What its former assignee owed as such, its new one owes now (obligations/settle.ts).
  if (assigneeId !== task.assigneeId) await handOn(tx, workroom, task.assigneeId, assigneeId, { through: givenThrough, depth: wakeDepth });
  // Whom it waits for hears of it in their inbox, as one who follows the workroom.
  if (waitingForId !== null && waitingForId !== before.waitingForId) await follow(tx, [waitingForId], task.workroomConversationId);

  const wakingEventIds: string[] = [];
  const recorded = await appendMessage(tx, {
    conversationId: task.workroomConversationId,
    senderId: actor.id,
    kind: "event",
    content: changes.join("; "),
    // The Task's own Run knows what it did; whom it gave the Task to does not (T-1770). Anyone else's change is for
    // whoever has the Task to hear of, unless it is only bookkeeping. On another model, whoever goes on is another session.
    metadata: {
      ...((fromItsOwnRun && !modelChanged && (assigneeId === null || assigneeId === actor.id)) || changes.every((change) => change === LABELS_CHANGED) ? {} : WAKES_ASSIGNEE),
      ...(modelChanged ? MODEL_CHANGED : {}),
      ...(!isClosed(task.status) && isClosed(status) ? CLOSES_TASK : {}),
      [TASK_CHANGE_KEY]: recordedChange,
      // What was offered with the question, with the event that asks it.
      ...(asksAnew && waitingOptions.length > 0 ? { [WAITING_OPTIONS_KEY]: waitingOptions } : {}),
      ...(asksAnew && waitingQuestions.length > 0 ? { [WAITING_QUESTIONS_KEY]: waitingQuestions } : {}),
      // What the server is to do once an owner approves, with the event that asks it (waitingAction.ts).
      ...(asksAnew && action !== undefined ? { [WAITING_ACTION_KEY]: action.held } : {}),
      // Whom the event asks, so that the question is on record as owed by them (obligations/owedBy.ts).
      ...(asksAnew && waitsForSomeone && waitingForId !== null ? { [ASKS_KEY]: waitingForId } : {}),
      // And, for an approval, which Run asked it, on which model: two sessions may speak for one agent.
      ...(asksAnew && waitingOn === "approval" && actor.run !== undefined ? { [ASKED_BY_RUN_KEY]: await askedByRun(tx, actor.run.id) } : {}),
      // And for what, so that it stands on its own beside whatever else the Task asks (asks.ts).
      ...(asksAnew && waitsForSomeone ? { [WAITING_ON_KEY]: waitingOn, [WAITING_NOTE_KEY]: waitingNote } : {}),
      ...(waitedSince === undefined ? {} : { [WAITS_SINCE_KEY]: waitedSince }),
      ...(settles === undefined || settles.ask.eventId === null ? {} : { [ANSWERS_KEY]: settles.ask.eventId }),
      ...(settled.length > 0 && others.length > 0 ? { [OTHERS_OPEN_KEY]: true } : {}),
    },
    wakeDepth,
    // News for whoever follows the Task when it starts to wait or is closed, or waits for someone else now;
    // otherwise only its record.
    countsUnread: (status !== task.status && (status === "waiting" || isClosed(status))) || (waitingForId !== null && waitingForId !== before.waitingForId),
    breaksFreshness: false,
  });
  if ("wakes_assignee" in recorded.metadata) wakingEventIds.push(recorded.id);
  // With these its own Run says something there: what came of the Task, or what it asks of someone.
  const speaks = (status === "done" && task.status !== "done") || (asksAnew && waitsForSomeone);
  const editingChanged =
    speaks && fromItsOwnRun && callersRun !== undefined && (await putDocChangesUnder(tx, { ...callersRun, id: tasksRun.id }, recorded));
  for (const other of unblocked) {
    const told = await appendMessage(tx, {
      conversationId: other.workroomConversationId,
      senderId: actor.id,
      kind: "event",
      // The page (`followUps.ts`) reads both sentences.
      content: `${ref}, which this needed first, is done. ${other.status === "backlog" ? "This is still in the backlog: it is not picked up until it is moved to todo." : "Nothing holds this up now."}`,
      // Also when one agent has both Tasks: each has a session of its own.
      metadata: WAKES_ASSIGNEE,
      wakeDepth,
      countsUnread: false,
      breaksFreshness: false,
    });
    wakingEventIds.push(told.id);
  }
  // The event is what was asked: an agent asked is woken by it (obligations/owedBy.ts), and an answer names it.
  // An agent asked is to hear of it as well: whether that woke it is told like any other wake.
  if (asksAnew) {
    if (keptForemost === undefined) await tx.update(tasks).set({ waitingEventId: recorded.id }).where(eq(tasks.id, task.id));
    await keepWhatWasAsked(tx, task, others);
    if (waitingForKind === "human" && waitingForId !== null && (waitingOn === "approval" || waitingOn === "answer")) {
      await enqueueTaskPush(tx, recorded.id, actor.id, waitingForId, before.waitingEventId);
    }
    if (!wakingEventIds.includes(recorded.id)) wakingEventIds.push(recorded.id);
  }
  for (const ask of open) {
    if (ask.eventId === null || others.includes(ask)) continue;
    const stillAsked = others.some((other) => other.askedId === ask.askedId) || (asksAnew && waitingForId === ask.askedId);
    // An agent asked may be ending the turn that was given it: its read state first, as that takes it (obligations/settle.ts).
    if (ask.askedId !== null && ask.askedKind === "agent") await holdReadState(tx, ask.askedId, task.workroomConversationId);
    // Mentions that arrived while the question waited on a person were put off with it. Release them with the last one asked of them.
    else if (ask.askedId !== null && !stillAsked) await bringBackForNews(tx, ask.askedId, task.workroomConversationId);
    // The Task lock serializes edits. Remove obsolete retries in the same commit as the replacement.
    await tx.delete(pushDeliveries).where(eq(pushDeliveries.eventId, ask.eventId));
    const how = isClosed(status)
      ? "closed"
      : settled.includes(ask) || (status !== "waiting" && actor.id === ask.askedId)
        ? "answered"
        : asksAnew && !endedAlone.includes(ask)
          ? "replaced"
          : "withdrawn";
    await settleQuestion(tx, ask.eventId, how, {
      askedId: ask.askedId,
      workroomId: task.workroomConversationId,
      stillAsked,
    });
  }
  // What happened to a closed Task is not for its assignee to hear of, the closing included.
  if (!isClosed(task.status) && isClosed(status)) await closeTask(tx, task.id);
  // After the record of the change, so that whoever reads the workroom reads why it is open again.
  const said = reopening === undefined ? undefined : await sayWhatIsAsked(tx, actor, task.workroomConversationId, reopening, { wakesAssignee: !fromItsOwnRun, wakeDepth });
  const projection =
    origin === undefined
      ? undefined
      : await postProjection(tx, origin, actor, wakeDepth, {
          ref,
          title: body.title ?? task.title,
          status,
          waitingOn,
          waitingNote,
          waitingEventId: asksAnew ? recorded.id : status === "waiting" ? task.waitingEventId : null,
          result: result?.summary ?? null,
        });

  return {
    task: await getTask(tx, actor.id, task.id),
    endedRun,
    projection,
    said,
    unblockedWorkroomIds: unblocked.map((other) => other.workroomConversationId),
    shown: status !== task.status ? "status" : body.title !== undefined && body.title !== task.title ? "title" : undefined,
    calledOffWakes: calledOff !== undefined,
    wakingEventIds,
    editingChanged,
    ...(stoppedPanelRuns === undefined || stoppedPanelRuns.length === 0 ? {} : { stoppedPanelRuns }),
    ...(asksAnew && replaced?.seq != null ? { replacedAsk: replaced.seq } : {}),
  };
}

/** The chosen model as people are told it. */
const calledNow = async (tx: DbTx, model: TaskModel): Promise<string> => (await fullNamesOf(tx, [model])).shown(model)?.name ?? model.model;

/**
 * Says in the workroom what is asked of the Task now, as the message of whoever reopens it. Those it names
 * who see the Task hear of it like of any mention. The caller holds the workroom's lock.
 */
async function sayWhatIsAsked(
  tx: DbTx,
  actor: Actor,
  workroomId: string,
  note: string,
  options: { readonly wakesAssignee: boolean; readonly wakeDepth: number },
): Promise<MessageDto> {
  const [workroom] = await tx.select({ homeId: conversations.parentConversationId }).from(conversations).where(eq(conversations.id, workroomId));
  const mentions = await mentionedActorIds(tx, workroom?.homeId ?? workroomId, note);
  await follow(tx, [...new Set([actor.id, ...mentions])], workroomId);
  return sayInWorkroom(tx, actor, workroomId, note, { ...options, mentions });
}
