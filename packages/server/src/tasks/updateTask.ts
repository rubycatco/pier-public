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
 * Becoming `done` needs the Task's pull requests merged when it has worktrees (taskPrs.ts), and, for an agent, what a
 * person chose on a question card taken up (answerTakenUp.ts); every way of making a Task done comes through here.
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  HELD_TASK_STATUSES,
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
import { follow } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, pushDeliveries, runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { InvalidRequestError, PrCheckFailedError, PrNotMergedError, TaskBlockedError, TaskConflictError, TaskNotFoundError } from "../errors.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { closeTask, handOn, settleQuestion } from "../obligations/settle.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { mentionedActorIds } from "../messages/sendMessage.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { listedAnswers, listedAnswersRefusal } from "./listedAnswers.ts";
import { refuseUntakenAnswer } from "./answerTakenUp.ts";
import { dropRetriesOfTask, endRun, type EndedRun } from "../runs/runLifecycle.ts";
import { WAKES_ASSIGNEE } from "../runs/wake.ts";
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
  WAITING_URGENT_KEY,
} from "./waitingOptions.ts";
import { NO_MCP_CONNECTIONS, type McpConnections } from "../mcp/connections.ts";
import type { DocChange } from "../docs/changeDoc.ts";
import type { PublicPreviewOptions } from "../docs/publicPreview.ts";
import { revokeTaskGrants } from "../mcp/grants.ts";
import { heldActionOfEvent, isAdminAction, prepareAction, sameHeldAction, WAITING_ACTION_KEY, type PreparedAction } from "./waitingAction.ts";
import { reopenWorkspaces } from "./workspaces.ts";
import { callOffWakesOfClosedTask } from "../wakes/wakes.ts";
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
  /** The events this left in workrooms for whoever has the Task there to hear of. Whether they woke anyone is another matter (runs/notWoken.ts). */
  readonly wakingEventIds?: readonly string[] | undefined;
  /** The version of the Doc a new Task's number was appended to (tasks/fromDoc.ts), told as a Doc edit is. */
  readonly docChange?: (DocChange & { readonly event: MessageDto }) | undefined;
  /** In-flight review `panel_runs` aborted because the Task was closed; their daemons are told after commit. */
  readonly stoppedPanelRuns?: readonly StoppedPanelRun[] | undefined;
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
    /** What that record keeps besides, shown to some readers only (docs/publishBlocks.ts). */
    readonly record?: Readonly<Record<string, unknown>> | undefined;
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
     * What the daemons holding the Task's worktrees said of its pull requests, read just before (`taskPrs.ts`).
     * A change that makes the Task done is refused while one of them is open, or when they could not be read.
     */
    readonly prs?: PrCheck | undefined;
    /** The remote MCP servers this server calls, for a request that asks for a grant (mcp/grants.ts). */
    readonly mcp?: McpConnections | undefined;
    /** Preflight's settings, for a request to publish Docs (docs/publishRequest.ts). */
    readonly publicPreview?: PublicPreviewOptions | undefined;
  } = {},
): Promise<TaskChange> {
  const { lead, record, reopening, answering = false, prs, mcp = NO_MCP_CONNECTIONS, publicPreview } = options;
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
  // started would be taking it all the same.
  const anothers = !answering && actor.kind === "agent" && task.assigneeId !== null && task.assigneeId !== actor.id;
  const refuseAnothers = (): never => {
    throw new TaskConflictError(`${ref} is someone else's (${spoken(task.status)}). Ask them, or a person, to hand it over.`);
  };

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

  // --- How far it is ---
  const status = body.status ?? task.status;
  // Also when the status asked for is the one it has: an agent that lost the race for a Task must hear that it did.
  if (body.status !== undefined && anothers) refuseAnothers();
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
    if (!answering && actor.kind === "agent" && assigneeId !== actor.id) {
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
  let mergedNow = false;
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
        const waitFor = await ownerWhoSees(tx, task);
        const whom = waitFor === undefined ? "<person>" : `@${(await handleOf(tx, waitFor)) ?? "<person>"}`;
        throw new PrNotMergedError(
          [
            `${ref} is not done: ${check.open.length === 1 ? "its pull request is" : "its pull requests are"} not merged yet:`,
            ...check.open.map((pr) => `  ${describePr(pr)}`),
            "A Task is done once its work is merged. Until then, wait for the merge:",
            `  pier task block ${ref} --on answer --for ${whom} --reason "Please merge ${check.open.map((pr) => `PR #${pr.number} (${pr.url})`).join(" and ")}; Answer 'merged' once ${check.open.length === 1 ? "it is" : "they are"} in"`,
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
      const newlyMerged = found.filter((pr) => !known.has(`${pr.repo.toLowerCase()}#${pr.number}`));
      mergedPrs = withMerged(mergedPrs, found);
      mergedNow = newlyMerged.length > 0;
      if (newlyMerged.length > 0) changes.push(`merged: ${withMerged([], newlyMerged).map(describeMerged).join(", ")}`);
      if ((check.unread ?? []).length > 0) changes.push(`its merged pull requests were not all recorded: ${(check.unread ?? []).join("; ")}`);
    }
    // --- And what a person chose on a question card is taken up, when an agent closes it (T-1341, a trial) ---
    if (actor.kind === "agent" && !mergedNow) {
      await refuseUntakenAnswer(tx, actor, { id: task.id, number: task.taskNumber, workroomId: task.workroomConversationId }, body.result ?? task.result?.summary ?? null);
    }
  }

  // --- What it waits for ---
  if (
    status !== "waiting" &&
    (body.waiting_on !== undefined ||
      body.waiting_note !== undefined ||
      body.waiting_options !== undefined ||
      body.waiting_questions !== undefined ||
      body.waiting_urgent !== undefined ||
      body.waiting_action !== undefined)
  ) {
    throw new InvalidRequestError("What a Task waits for is said together with status waiting.");
  }
  const waitingOn = status === "waiting" ? (body.waiting_on ?? task.waitingOn) : null;
  if (status === "waiting" && waitingOn === null) {
    throw new InvalidRequestError("Say what the Task waits for: answer, approval or external.");
  }
  // An admin agent's request for the server to do something once an owner approves (waitingAction.ts).
  let action: PreparedAction | undefined;
  if (body.waiting_action !== undefined) {
    if (body.waiting_on !== "approval") throw new InvalidRequestError("What the server is to do is asked with waiting_on approval.");
    if (isAdminAction(body.waiting_action.kind)) requireAdminAgent(actor);
    if (body.waiting_options !== undefined || body.waiting_questions !== undefined) {
      throw new InvalidRequestError("A request for the server to do something comes with its own options; leave waiting_options and waiting_questions out.");
    }
    action = await prepareAction(tx, actor, body.waiting_action, {
      mcp,
      task: { id: task.id, number: task.taskNumber, assigneeId },
      runTaskId: callersRun?.taskId,
      preview: publicPreview,
    });
  }
  const waitingNote =
    status !== "waiting"
      ? null
      : action !== undefined
        ? `${action.note}${body.waiting_note === undefined ? "" : `\n\nWhy: ${body.waiting_note}`}`
        : (body.waiting_note ?? (body.waiting_on === undefined ? task.waitingNote : null));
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
  if (waitsForSomeone) {
    const whom = body.waiting_for === undefined ? undefined : await actorByHandle(tx, body.waiting_for);
    const earlierKind = task.waitingForId === null || whom !== undefined ? undefined : await kindOf(tx, task.waitingForId);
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
    } else if (task.waitingForId !== null && (earlierKind === "human" || mayWaitForAgent(task.waitingForId))) {
      // An agent asked for an answer is not kept once it has the Task itself.
      waitingForId = task.waitingForId;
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
  const earlier = task.status === "waiting" ? await currentWaitingOffer(tx, task.waitingEventId) : { options: [], questions: [], urgent: null };
  const keepsEarlier =
    body.waiting_on === undefined &&
    body.waiting_note === undefined &&
    body.waiting_options === undefined &&
    body.waiting_questions === undefined &&
    body.waiting_urgent === undefined;
  const waitingOptions =
    status !== "waiting"
      ? []
      : action !== undefined
        ? [...action.options]
        : (body.waiting_options ?? (keepsEarlier ? earlier.options : []));
  const waitingQuestions = status !== "waiting" || action !== undefined ? [] : (body.waiting_questions ?? (keepsEarlier ? earlier.questions : []));
  // Urgent only as a person's answer or approval, and only while the same request is still asked (T-699).
  if (body.waiting_urgent !== undefined && (!waitsForSomeone || waitingForKind === "agent")) {
    throw new InvalidRequestError("Only an answer or approval a person is asked for can be urgent: leave waiting_urgent out.");
  }
  const waitingUrgent = status !== "waiting" || !waitsForSomeone || waitingForKind === "agent" ? null : (body.waiting_urgent ?? (keepsEarlier ? earlier.urgent : null));
  // Kept while the same request is still asked; asked anew without one, approving it does nothing but record it.
  const earlierAction = task.status === "waiting" ? (await heldActionOfEvent(tx, task.waitingEventId))?.held : undefined;
  checkWaitingOptions(waitingOn, waitingOptions);
  checkWaitingQuestions(waitingOn, waitingQuestions, waitingOptions);
  const waitsForAgent = waitingForKind === "agent";
  // What it waits for is asked anew, and an answer to what was asked before answers nothing: when it starts
  // to wait, waits for something or someone else, or is handed on while it waits. The record says what is asked.
  const asksAnew =
    status === "waiting" &&
    (status !== task.status ||
      waitingOn !== task.waitingOn ||
      waitingNote !== task.waitingNote ||
      waitingForId !== task.waitingForId ||
      assigneeId !== task.assigneeId ||
      !sameWaitingOptions(waitingOptions, earlier.options) ||
      !sameWaitingQuestions(waitingQuestions, earlier.questions) ||
      waitingUrgent !== earlier.urgent ||
      (action !== undefined && !sameHeldAction(action.held, earlierAction)));
  // A person picks among answers with buttons: a question listing them in its text, with none, is refused (T-697).
  // Not when it is only handed on while it waits: the question is the one asked before.
  const handedOnOnly =
    assigneeId !== task.assigneeId && status === task.status && waitingOn === task.waitingOn && waitingNote === task.waitingNote && waitingForId === task.waitingForId;
  if (asksAnew && !handedOnOnly && waitingOn === "answer" && waitingForKind === "human" && action === undefined && waitingOptions.length === 0 && waitingQuestions.length === 0) {
    const found = waitingNote === null ? undefined : listedAnswers(waitingNote);
    if (found !== undefined) throw new InvalidRequestError(listedAnswersRefusal(ref, found));
  }
  if (asksAnew) {
    waitingForHandle ??= waitingForId === null ? undefined : (await handleOf(tx, waitingForId));
    const from = waitingForHandle === undefined ? "" : ` from @${waitingForHandle}`;
    const what = waitingOn === "external" ? "something outside Pier" : waitsForAgent ? `an answer${from}` : `a person's ${waitingOn}${from}`;
    // The questions are said with it, for whoever reads the workroom later rather than the Task (T-473).
    const asked = waitingQuestions.length === 0 ? "" : `\n\nQuestions:\n${waitingQuestionLines(waitingQuestions).join("\n")}`;
    const urgent = waitingUrgent === null ? "" : `\n\nUrgent: ${waitingUrgent}`;
    changes.push(`waits for ${what}${waitingNote === null ? "" : `: ${waitingNote}`}${asked}${urgent}`);
  }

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

  if (changes.length === 0) return { task: await getTask(tx, actor.id, task.id), unblockedWorkroomIds: [] };

  // An archived agent has no open Task and answers for none (actors/agentArchive.ts): whether the request names it,
  // claims the Task for it, or reopens one it had. Its row is locked after the Task's and the Runs' rows.
  await refuseArchivedAgents(
    tx,
    isClosed(status) ? [assigneeId === task.assigneeId ? null : assigneeId] : [assigneeId, waitingForId],
    () => `it cannot have ${ref} or be asked to answer for it`,
  );

  await tx
    .update(tasks)
    .set({
      title: body.title ?? task.title,
      status,
      waitingOn,
      waitingNote,
      waitingForId,
      // Set to the event below when it is asked anew.
      waitingEventId: status === "waiting" && !asksAnew ? task.waitingEventId : null,
      assigneeId,
      labels,
      result,
      mergedPrs,
      updatedAt: sql`now()`,
    })
    .where(eq(tasks.id, task.id));
  if (assigneeId !== null && assigneeId !== task.assigneeId) await follow(tx, [assigneeId], task.workroomConversationId);
  // What its former assignee owed as such, its new one owes now (obligations/settle.ts).
  if (assigneeId !== task.assigneeId) await handOn(tx, { id: task.id, workroomId: task.workroomConversationId }, task.assigneeId, assigneeId);
  // Whom it waits for hears of it in their inbox, as one who follows the workroom.
  if (waitingForId !== null && waitingForId !== task.waitingForId) await follow(tx, [waitingForId], task.workroomConversationId);
  if (isClosed(task.status) && !isClosed(status)) await reopenWorkspaces(tx, task.id);
  // What the Task's agent was let call of a remote MCP server in this Task ends with the Task, and with its hands:
  // closed or handed on, the grants are revoked here, and reopening or handing it back brings none back.
  if (!isClosed(task.status) && isClosed(status)) await revokeTaskGrants(tx, task.id, "task_closed", actor.id);
  else if (assigneeId !== task.assigneeId) await revokeTaskGrants(tx, task.id, "task_handed_on", actor.id);

  // A Run works on a Task for the agent that has it, for as long as the Task is to be worked on. When someone
  // else hands the Task on, closes it or puts it away, the Run ends in this transaction: nothing it does
  // afterwards is accepted. Moved to todo or to in progress, the Task is still the Run's to work on.
  const takenFromItsRun =
    tasksRun !== undefined &&
    !fromItsOwnRun &&
    (assigneeId !== tasksRun.agentId || (status !== task.status && status !== "todo" && status !== "in_progress"));
  const endedRun = takenFromItsRun ? await endRun(tx, tasksRun.id, "fenced", new Date()) : undefined;
  // A turn of the Task that failed is not done again once the Task has left its assignee's hands, even if it comes back;
  // nor is one that failed while it was out of them, such as the turn that closed it, once it is back.
  if (assigneeId !== task.assigneeId || (status !== task.status && !(isWorkedOn(status) && isWorkedOn(task.status)))) {
    await dropRetriesOfTask(tx, task.id);
  }

  // What was set to come back to the Task ends with it, and reopening brings none back (wakes/wakes.ts).
  let stoppedPanelRuns: readonly StoppedPanelRun[] | undefined;
  if (!isClosed(task.status) && isClosed(status)) {
    const calledOff = await callOffWakesOfClosedTask(tx, task.workroomConversationId, actor.id, new Date());
    if (calledOff !== undefined) changes.push(calledOff);
    stoppedPanelRuns = await cancelRunningPanelsOfClosedTask(tx, task.id, new Date());
  }

  const wakeDepth = wakeDepthOf(actor, callersRun);
  const unblocked = status === "done" && task.status !== "done" ? await tasksNoLongerHeldUp(tx, task.id) : [];
  // Where the Task came from hears when it waits for a person (including when a waiting Task is handed on
  // and asked anew). What one agent asks another is between them, in the workroom.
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

  const wakingEventIds: string[] = [];
  const recorded = await appendMessage(tx, {
    conversationId: task.workroomConversationId,
    senderId: actor.id,
    kind: "event",
    content: changes.join("; "),
    // The Task's own Run knows what it did. Anyone else's change is for whoever has the Task to hear of,
    // unless it is only bookkeeping.
    metadata: {
      ...record,
      ...(fromItsOwnRun || changes.every((change) => change === LABELS_CHANGED) ? {} : WAKES_ASSIGNEE),
      // What was offered with the question, with the event that asks it.
      ...(asksAnew && waitingOptions.length > 0 ? { [WAITING_OPTIONS_KEY]: waitingOptions } : {}),
      ...(asksAnew && waitingQuestions.length > 0 ? { [WAITING_QUESTIONS_KEY]: waitingQuestions } : {}),
      ...(asksAnew && waitingUrgent !== null ? { [WAITING_URGENT_KEY]: waitingUrgent } : {}),
      // What the server is to do once an owner approves, with the event that asks it (waitingAction.ts).
      ...(asksAnew && action !== undefined ? { [WAITING_ACTION_KEY]: action.held } : {}),
      // Whom the event asks, so that the question is on record as owed by them (obligations/owedBy.ts).
      ...(asksAnew && waitsForSomeone && waitingForId !== null ? { [ASKS_KEY]: waitingForId } : {}),
    },
    wakeDepth,
    // News for whoever follows the Task when it starts to wait or is closed, or waits for someone else now;
    // otherwise only its record.
    countsUnread: (status !== task.status && (status === "waiting" || isClosed(status))) || (waitingForId !== null && waitingForId !== task.waitingForId),
    breaksFreshness: false,
  });
  if ("wakes_assignee" in recorded.metadata) wakingEventIds.push(recorded.id);
  for (const other of unblocked) {
    const told = await appendMessage(tx, {
      conversationId: other.workroomConversationId,
      senderId: actor.id,
      kind: "event",
      content: `${ref}, which this needed first, is done. Nothing holds this up now.`,
      // Also when one agent has both Tasks: each has a session of its own.
      metadata: WAKES_ASSIGNEE,
      wakeDepth,
      countsUnread: false,
      breaksFreshness: false,
    });
    wakingEventIds.push(told.id);
  }
  // The event is what was asked: an agent asked is woken by it (`needsAgent`), and an answer names it.
  // An agent asked is to hear of it as well: whether that woke it is told like any other wake.
  if (asksAnew) {
    await tx.update(tasks).set({ waitingEventId: recorded.id }).where(eq(tasks.id, task.id));
    if (waitingForKind === "human" && waitingForId !== null && (waitingOn === "approval" || waitingOn === "answer")) {
      await enqueueTaskPush(tx, recorded.id, actor.id, waitingForId, task.waitingEventId);
    }
    if (!wakingEventIds.includes(recorded.id)) wakingEventIds.push(recorded.id);
  }
  if (task.waitingEventId !== null && (asksAnew || status !== "waiting")) {
    // The Task lock serializes edits. Remove obsolete retries in the same commit as the replacement.
    await tx.delete(pushDeliveries).where(eq(pushDeliveries.eventId, task.waitingEventId));
    const how = isClosed(status)
      ? "closed"
      : status !== "waiting" && actor.id === task.waitingForId
        ? "answered"
        : status === "waiting"
          ? "replaced"
          : "withdrawn";
    await settleQuestion(tx, task.waitingEventId, how, {
      askedId: task.waitingForId,
      workroomId: task.workroomConversationId,
      stillAsked: status === "waiting" && waitingForId === task.waitingForId,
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
    wakingEventIds,
    ...(stoppedPanelRuns === undefined || stoppedPanelRuns.length === 0 ? {} : { stoppedPanelRuns }),
  };
}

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
