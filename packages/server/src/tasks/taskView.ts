/**
 * Tasks as the API returns them, and the one place that decides which Tasks an
 * actor may see: those whose workroom it may see.
 *
 * A Task's `origin_message_id` is null to a reader who cannot see that message (createTask.ts). Its `watched_prs`
 * are the pull requests last reported open (prWatch.ts), each with the time of its latest workroom event; the Board
 * and Activity show their numbers and that age. They can be stale while the daemon is offline, so completing the
 * Task still requires its own check (taskPrs.ts).
 */

import { and, asc, desc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";

import {
  heldUpBy,
  taskNumberOf,
  taskRef,
  type ConversationDto,
  type TaskActivePanelDto,
  type TaskActiveRunDto,
  type TaskAskDto,
  type TaskQueuedWakeDto,
  type TaskDecisionDto,
  type TaskDto,
  type TaskLinkDto,
  type TaskWorkspaceDto,
} from "@pier/shared/protocol";

import { isRootOfConversation, messageVisibleTo, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import {
  actors,
  conversations,
  messages,
  panelRuns,
  panels,
  readStates,
  runners,
  runs,
  taskDecisions,
  taskDependencies,
  tasks,
  taskWorkspaces,
} from "../db/schema.ts";
import { TaskNotFoundError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { annotateMergedPrs, mergedPrsOf, type LiveReleases } from "../release.ts";
import type { RunActivityReader } from "../runs/runActivity.ts";
import { computerDto, openTaskPlace } from "../runs/taskComputer.ts";
import { causeShown, type WaitingWakesReader } from "../runs/waitingWakes.ts";
import { openAsksSql, type OpenAsk } from "./asks.ts";
import { isWatched, watchedPrsByRoom } from "./prWatch.ts";
import { quietSinceOf } from "./quietSince.ts";
import { choiceIn, fullNamesOf, isChosen, shownStart, startedWithColumns, taskModelColumns } from "./taskModel.ts";
import { waitingActionDto } from "./waitingAction.ts";
import { waitingOptionsOf, waitingQuestionsOf } from "./waitingOptions.ts";

/** What the server keeps in memory about Runs and what is live (release.ts), shown on a Task beside what is stored. */
export interface TaskLiveState {
  readonly runActivity?: RunActivityReader | undefined;
  readonly waitingWakes?: WaitingWakesReader | undefined;
  readonly releases?: LiveReleases | undefined;
}

/** Annotates a `TaskDto`'s `merged_prs` against what is live without mutating stored rows. */
export function withTaskRelease(task: TaskDto, releases: LiveReleases | undefined): TaskDto {
  if (task.merged_prs === undefined || task.merged_prs.length === 0) return task;
  return { ...task, merged_prs: annotateMergedPrs(task.merged_prs, releases) };
}

const assignee = alias(actors, "assignee");
const creator = alias(actors, "creator");
const waitingFor = alias(actors, "waiting_for");
const waitingBy = alias(actors, "waiting_by");
const runAgent = alias(actors, "run_agent");
const dependency = alias(tasks, "dependency");
const waitingEvent = alias(messages, "waiting_event");
const waitingForRead = alias(readStates, "waiting_for_read");
const lastRun = alias(runs, "last_run");

/**
 * When the agent that has an open Task went quiet on it, as Pier's check-in reads it (`quietSinceOf`): from its last Run
 * on the Task. A Task's Runs are in its workroom (`Need.taskId`, runs/wake.ts), which lets this use the index on agent
 * and conversation; evaluated only for the rows the list returns. Null when none went quiet, and for a closed Task.
 */
const lastRunQuietSince = new QueryBuilder()
  .select({ quietSince: quietSinceOf(lastRun) })
  .from(lastRun)
  .where(and(
    eq(lastRun.taskId, tasks.id), eq(lastRun.agentId, tasks.assigneeId), eq(lastRun.targetConversationId, tasks.workroomConversationId),
  ))
  .orderBy(desc(lastRun.startedAt))
  .limit(1);
const quietSince = sql<Date | null>`CASE WHEN ${tasks.status} NOT IN ('done', 'canceled') THEN (${lastRunQuietSince}) END`.mapWith(runs.endedAt);

/**
 * The review panel running on each Task, with its first run's runtime. A Task has at most one running panel
 * (`uq_running_task_panel`); `DISTINCT ON` keeps it one row even were a panel to have two first runs.
 */
const activePanel = new QueryBuilder()
  .selectDistinctOn([panels.taskId], {
    taskId: panels.taskId,
    id: panels.id,
    trigger: panels.trigger,
    runtime: panelRuns.runtime,
    startedAt: panels.createdAt,
  })
  .from(panels)
  .innerJoin(panelRuns, and(eq(panelRuns.panelId, panels.id), eq(panelRuns.ordinal, 0)))
  .where(and(isNotNull(panels.taskId), eq(panels.status, "running")))
  .orderBy(panels.taskId, asc(panelRuns.startedAt), asc(panelRuns.id))
  .as("active_panel");

/** A condition on `tasks` that picks the Task a reference names: `T-42` or its id. */
export function namedBy(reference: string): SQL | undefined {
  const number = taskNumberOf(reference);
  if (number !== undefined) return eq(tasks.taskNumber, number);
  return isUuid(reference) ? eq(tasks.id, reference.toLowerCase()) : undefined;
}

/** The Tasks the actor may see that satisfy `where`, newest first. */
export async function findTasks(
  db: DbPool,
  actorId: string,
  where: SQL | undefined,
  limit: number,
  live: TaskLiveState = {},
): Promise<TaskDto[]> {
  const rows = await db
    .select({
      id: tasks.id,
      number: tasks.taskNumber,
      title: tasks.title,
      status: tasks.status,
      waitingOn: tasks.waitingOn,
      waitingNote: tasks.waitingNote,
      waitingFor: waitingFor.handle,
      waitingForKind: waitingFor.kind,
      waitingEventId: tasks.waitingEventId,
      waitingSince: waitingEvent.createdAt,
      waitingBy: waitingBy.handle,
      waitingEventMetadata: waitingEvent.metadata,
      // Whom it waits on put the question off (inbox/later.ts): anything they are asked anew brings it back.
      waitingLaterUntil: sql<Date | null>`CASE WHEN ${tasks.status} = 'waiting' AND ${tasks.waitingOn} IN ('answer', 'approval')
        AND ${waitingForRead.laterUntil} > now() THEN ${waitingForRead.laterUntil} END`.mapWith(waitingForRead.laterUntil),
      // With the fields above in one statement: they name one of these, whatever is answered meanwhile.
      asks: openAsksSql(tasks),
      assignee: assignee.handle,
      assigneeKind: assignee.kind,
      createdBy: creator.handle,
      homeId: conversations.parentConversationId,
      workroomConversationId: tasks.workroomConversationId,
      // A Task may be seen by some who cannot see the message it came from (a Home everyone sees, made from a
      // direct conversation): to them it came from nowhere.
      originMessageId: sql<string | null>`CASE WHEN ${messageVisibleTo(actorId, tasks.originMessageId)} THEN ${tasks.originMessageId} END`,
      model: taskModelColumns,
      labels: tasks.labels,
      result: tasks.result,
      mergedPrs: tasks.mergedPrs,
      createdAt: tasks.createdAt,
      updatedAt: tasks.updatedAt,
      quietSince,
      place: openTaskPlace,
      activePanelId: activePanel.id,
      activePanelTrigger: activePanel.trigger,
      activePanelRuntime: activePanel.runtime,
      activePanelStartedAt: activePanel.startedAt,
    })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(creator, eq(creator.id, tasks.createdBy))
    .leftJoin(assignee, eq(assignee.id, tasks.assigneeId))
    .leftJoin(waitingFor, eq(waitingFor.id, tasks.waitingForId))
    .leftJoin(waitingEvent, eq(waitingEvent.id, tasks.waitingEventId))
    .leftJoin(waitingBy, eq(waitingBy.id, waitingEvent.senderId))
    .leftJoin(waitingForRead, and(
      eq(waitingForRead.actorId, tasks.waitingForId), eq(waitingForRead.targetKind, "conv"),
      eq(waitingForRead.targetId, tasks.workroomConversationId),
    ))
    .leftJoin(activePanel, eq(activePanel.taskId, tasks.id))
    .where(and(where, visibleTo(actorId)))
    .orderBy(desc(tasks.taskNumber))
    .limit(limit);
  if (rows.length === 0) return [];

  const ids = rows.map((row) => row.id);
  // One after another: inside a transaction they share one connection, which runs one query at a time.
  const homes = await homesById(db, actorId, [...new Set(rows.flatMap((row) => (row.homeId === null ? [] : [row.homeId])))]);
  const dependencies = await dependenciesOf(db, actorId, ids);
  const { workspaces, withOneNotKept } = await workspacesOf(db, ids);
  // Not yet done: what its workroom saw merged, whoever has it now, and what is open while it is watched.
  const watched = await watchedPrsByRoom(db, new Map(rows.flatMap((row) =>
    row.status !== "done" && row.status !== "canceled"
      ? [[row.workroomConversationId, isWatched({ status: row.status, assigneeKind: row.assigneeKind, hasWorktree: withOneNotKept.has(row.id) })]]
      : [],
  )));
  const decisions = await decisionsOf(db, ids);
  const working = await workingRunsOf(db, rows);
  const names = await fullNamesOf(db, rows.map((row) => row.model));
  const activeRuns = new Map(rows.flatMap((row) => {
    const run = working.get(row.id);
    if (run === undefined) return [];
    const ending = run.taskId === row.id && !isChosen(run.startedWith, choiceIn(row.model), run.own);
    return [[row.id, activeRunDto(run, ending, live.runActivity)] as const];
  }));
  const queuedWakes = await queuedWakesOf(db, rows, live.waitingWakes);

  return rows.map((row) => {
    const dependsOn = dependencies.get(row.id) ?? [];
    return {
      id: row.id,
      ref: taskRef(row.number),
      title: row.title,
      status: row.status,
      waiting_on: row.waitingOn,
      waiting_note: row.waitingNote,
      waiting_for: row.waitingFor,
      waiting_for_kind: row.waitingForKind,
      waiting_event_id: row.waitingEventId,
      waiting_since: row.waitingSince?.toISOString() ?? null,
      waiting_by: row.waitingBy ?? null,
      waiting_later_until: row.waitingLaterUntil?.toISOString() ?? null,
      waiting_options: waitingOptionsOf(row.waitingEventMetadata),
      waiting_questions: waitingQuestionsOf(row.waitingEventMetadata),
      waiting_action: row.status === "waiting" ? waitingActionDto(row.waitingEventMetadata) : null,
      asks: (row.asks ?? []).map(askDto),
      decisions: decisions.get(row.id) ?? [],
      assignee: row.assignee,
      model: names.shown(row.model, row.place?.runner_id),
      created_by: row.createdBy,
      home: row.homeId === null ? null : (homes.get(row.homeId) ?? null),
      workroom_conversation_id: row.workroomConversationId,
      origin_message_id: row.originMessageId,
      labels: row.labels,
      result: row.result,
      depends_on: dependsOn,
      blocked: heldUpBy({ status: row.status, depends_on: dependsOn }).length > 0,
      workspaces: workspaces.get(row.id) ?? [],
      ...(row.place === null ? {} : { computer: computerDto(row.place) }),
      merged_prs: mergedPrsOf(row.mergedPrs, watched.get(row.workroomConversationId)?.merged, live.releases),
      watched_prs: Array.from(watched.get(row.workroomConversationId)?.open ?? [], ([pr, last_event_at]) => ({ pr, last_event_at })),
      active_run: activeRuns.get(row.id) ?? null,
      active_panel: activePanelOf(row),
      queued_wake: activeRuns.has(row.id) ? null : (queuedWakes.get(row.id) ?? null),
      quiet_since: row.quietSince?.toISOString() ?? null,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  });
}

const askDto = (ask: OpenAsk): TaskAskDto => ({
  waiting_event_id: ask.eventId,
  waiting_seq: ask.seq,
  waiting_on: ask.on,
  waiting_note: ask.note,
  waiting_for: ask.askedHandle,
  waiting_for_kind: ask.askedKind,
  waiting_since: ask.since?.toISOString() ?? null,
  waiting_by: ask.byHandle,
  waiting_later_until: ask.laterUntil?.toISOString() ?? null,
  waiting_options: waitingOptionsOf(ask.metadata),
  waiting_questions: waitingQuestionsOf(ask.metadata),
  waiting_action: waitingActionDto(ask.metadata),
});

/** The Task the reference names, as the actor sees it. */
export async function getTask(
  db: DbPool,
  actorId: string,
  reference: string,
  live: TaskLiveState = {},
): Promise<TaskDto> {
  const named = namedBy(reference);
  const [task] = named === undefined ? [] : await findTasks(db, actorId, named, 1, live);
  if (task === undefined) throw new TaskNotFoundError(reference);
  return task;
}

async function homesById(db: DbPool, actorId: string, ids: readonly string[]): Promise<Map<string, ConversationDto>> {
  if (ids.length === 0) return new Map();
  const homes = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      target: targetFor(actorId),
      archivedAt: conversations.archivedAt,
    })
    .from(conversations)
    .where(inArray(conversations.id, [...ids]));
  return new Map(
    homes.map(({ archivedAt, ...home }) => [
      home.id,
      { ...home, ...(archivedAt === null ? {} : { archived_at: archivedAt.toISOString() }) },
    ]),
  );
}

/**
 * What each of the Tasks depends on, ascending by number. A dependency the
 * actor may not see is listed without its title: that it exists and is not
 * done is what the actor needs to know, and all it may.
 */
export async function dependenciesOf(
  db: DbPool,
  actorId: string,
  taskIds: readonly string[],
): Promise<Map<string, TaskLinkDto[]>> {
  if (taskIds.length === 0) return new Map();
  const edges = await db
    .select({
      taskId: taskDependencies.taskId,
      number: dependency.taskNumber,
      title: sql<string | null>`CASE WHEN ${visibleTo(actorId)} THEN ${dependency.title} END`,
      status: dependency.status,
    })
    .from(taskDependencies)
    .innerJoin(dependency, eq(dependency.id, taskDependencies.dependsOnTaskId))
    .innerJoin(conversations, eq(conversations.id, dependency.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(inArray(taskDependencies.taskId, [...taskIds]))
    .orderBy(asc(dependency.taskNumber));
  const byTask = new Map<string, TaskLinkDto[]>();
  for (const edge of edges) {
    const links = byTask.get(edge.taskId) ?? [];
    links.push({ ref: taskRef(edge.number), title: edge.title, status: edge.status });
    byTask.set(edge.taskId, links);
  }
  return byTask;
}

/** Which of the Tasks the actor may see. */
export async function visibleTaskIds(db: DbPool, actorId: string, taskIds: readonly string[]): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(tasks.id, [...taskIds]), visibleTo(actorId)));
  return new Set(rows.map((row) => row.id));
}

/**
 * The worktrees of each of the Tasks, by Task id; a Task's are in the order of their repositories' paths. And the Tasks
 * with one that is not kept: its machine has not answered that it leaves it in place.
 */
async function workspacesOf(
  db: DbPool,
  taskIds: readonly string[],
): Promise<{ readonly workspaces: Map<string, TaskWorkspaceDto[]>; readonly withOneNotKept: Set<string> }> {
  const rows = await db
    .select({ taskId: taskWorkspaces.taskId, repo_path: taskWorkspaces.repoPath, path: taskWorkspaces.path, branch: taskWorkspaces.branch, computer: runners.name, keptAt: taskWorkspaces.keptAt })
    .from(taskWorkspaces)
    .innerJoin(runners, eq(runners.id, taskWorkspaces.runnerId))
    .where(inArray(taskWorkspaces.taskId, [...taskIds]))
    .orderBy(asc(taskWorkspaces.repoPath));
  const workspaces = new Map<string, TaskWorkspaceDto[]>();
  for (const { taskId, keptAt: _, ...workspace } of rows) workspaces.set(taskId, [...(workspaces.get(taskId) ?? []), workspace]);
  return { workspaces, withOneNotKept: new Set(rows.flatMap((row) => (row.keptAt === null ? [row.taskId] : []))) };
}

const requester = alias(actors, "requester");
const decider = alias(actors, "decider");

/** Who approved or declined what each of the Tasks waited for, oldest first. */
async function decisionsOf(db: DbPool, taskIds: readonly string[]): Promise<Map<string, TaskDecisionDto[]>> {
  const rows = await db
    .select({
      taskId: taskDecisions.taskId,
      decision: taskDecisions.decision,
      request: taskDecisions.request,
      requestedBy: requester.handle,
      decidedBy: decider.handle,
      decidedAt: taskDecisions.decidedAt,
      note: taskDecisions.note,
    })
    .from(taskDecisions)
    .innerJoin(decider, eq(decider.id, taskDecisions.decidedBy))
    .leftJoin(requester, eq(requester.id, taskDecisions.requestedBy))
    .where(inArray(taskDecisions.taskId, [...taskIds]))
    .orderBy(asc(taskDecisions.decidedAt), asc(taskDecisions.id));
  const byTask = new Map<string, TaskDecisionDto[]>();
  for (const row of rows) {
    const decision: TaskDecisionDto = {
      decision: row.decision,
      request: row.request,
      requested_by: row.requestedBy,
      decided_by: row.decidedBy,
      decided_at: row.decidedAt.toISOString(),
      note: row.note,
    };
    byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), decision]);
  }
  return byTask;
}

/** The Run at work in each Task's workroom right now (`starting` or `running`), preferring the Task's own Run. */
async function workingRunsOf(db: DbPool, taskRows: readonly { readonly id: string; readonly workroomConversationId: string }[]) {
  const working = await db
    .select({
      id: runs.id,
      taskId: runs.taskId,
      workroomConversationId: runs.targetConversationId,
      runnerId: runs.runnerId,
      agentHandle: runAgent.handle,
      status: runs.status,
      startedAt: runs.startedAt,
      startedWith: startedWithColumns,
      own: { runtime: runAgent.runtime, model: runAgent.model, effort: runAgent.effort },
    })
    .from(runs)
    .innerJoin(runAgent, eq(runAgent.id, runs.agentId))
    .where(and(inArray(runs.targetConversationId, taskRows.map((row) => row.workroomConversationId)), inArray(runs.status, ["starting", "running"])))
    .orderBy(asc(runs.startedAt));
  return new Map(taskRows.flatMap((task) => {
    const match = working.find((run) => run.taskId === task.id) ?? working.find((run) => run.workroomConversationId === task.workroomConversationId);
    return match === undefined ? [] : [[task.id, match] as const];
  }));
}

type WorkingRun = Awaited<ReturnType<typeof workingRunsOf>> extends Map<string, infer Run> ? Run : never;

function activeRunDto(run: WorkingRun, ending: boolean, runActivity: RunActivityReader | undefined): TaskActiveRunDto {
  const current = runActivity?.get(run.id);
  return {
    id: run.id,
    agent_handle: run.agentHandle,
    status: run.status === "starting" ? "starting" : "running",
    activity: current?.summary ?? null,
    last_activity_at: current?.lastActivityAt ?? null,
    started_at: run.startedAt.toISOString(),
    model: shownStart(run.startedWith),
    ending,
  };
}

/** The panel the list's row found running on its Task (`activePanel`). */
function activePanelOf(row: {
  readonly activePanelId: string | null;
  readonly activePanelTrigger: TaskActivePanelDto["trigger"] | null;
  readonly activePanelRuntime: string | null;
  readonly activePanelStartedAt: Date | null;
}): TaskActivePanelDto | null {
  const { activePanelId: id, activePanelTrigger: trigger, activePanelRuntime: runtime, activePanelStartedAt: startedAt } = row;
  if (id === null || trigger === null || runtime === null || startedAt === null) return null;
  return { id, trigger, runtime, started_at: startedAt.toISOString() };
}

/** What waits longest in each Task's workroom for an agent that got no Run there in the last pass. */
async function queuedWakesOf(
  db: DbPool,
  taskRows: readonly { readonly id: string; readonly workroomConversationId: string }[],
  waitingWakes: WaitingWakesReader | undefined,
): Promise<Map<string, TaskQueuedWakeDto>> {
  const workrooms = new Map(taskRows.map((row) => [row.workroomConversationId, row.id]));
  const waiting = (waitingWakes?.list() ?? [])
    .filter((wake) => workrooms.has(wake.conversationId))
    .toSorted((a, b) => a.since.getTime() - b.since.getTime());
  if (waiting.length === 0) return new Map();
  const handles = await db
    .select({ id: runAgent.id, handle: runAgent.handle })
    .from(runAgent)
    .where(inArray(runAgent.id, [...new Set(waiting.map((wake) => wake.agentId))]));

  const byTask = new Map<string, TaskQueuedWakeDto>();
  for (const wake of waiting) {
    const taskId = workrooms.get(wake.conversationId);
    const handle = handles.find((agent) => agent.id === wake.agentId)?.handle;
    if (taskId === undefined || handle === undefined || byTask.has(taskId)) continue;
    byTask.set(taskId, {
      agent_handle: handle,
      since: wake.since.toISOString(),
      ...causeShown(wake.cause),
    });
  }
  return byTask;
}
