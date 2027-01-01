import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { ACTIVE_RUN_STATUSES, isRunAtWork, type QueuedWakeDto, type RunsResponse } from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, runners, runs } from "../db/schema.ts";
import { docsBeingEdited } from "../docs/docChanges.ts";
import { listLivePanelRuns } from "../panels/panelView.ts";
import { choicesOf, isChosen, shownStart, startedWithColumns, type StartedWith } from "../tasks/taskModel.ts";
import { credentialOf, listLimits, namesNoAccount } from "./credentialLimits.ts";
import { lastSaidIn, toLastSaid } from "./lastSaid.ts";
import { isLive, runtimeOfRun } from "./liveRun.ts";
import type { RunActivityReader } from "./runActivity.ts";
import { ownSettings } from "./runnerConfig.ts";
import { answersSideQuestionsSql, sideQuestionAvailability } from "./sideQuestions.ts";
import { causeShown, type WaitingWake, type WaitingWakesReader } from "./waitingWakes.ts";

/** The caller's machine: its Run's runner; for the person Pier serves, every runner; for an agent's token outside a Run, none. */
async function callersRunners(db: DbPool, actor: Actor): Promise<string[]> {
  if (actor.run !== undefined) return [actor.run.runnerId];
  if (!isOwner(actor)) return [];
  return (await db.select({ id: runners.id }).from(runners)).map((runner) => runner.id);
}

/**
 * Live Runs, oldest first, the accounts whose agents wait for a limit (those have no live Run to show), and what
 * needs an agent but got no Run in the last pass. `localOnly` narrows them to the caller's machine: the
 * runner of the Run the request was made for, or, for the person Pier serves, every runner. An
 * agent uses it to see who else is working beside it before blaming its own code
 * for a busy port or a locked file.
 */
export async function listLiveRuns(
  db: DbPool,
  actor: Actor,
  options: {
    readonly localOnly: boolean;
    readonly isRunnerOnline?: (runnerId: string) => boolean;
    /** Whether a runner takes no work now, such as one paused: its Runs are asked no side questions. */
    readonly isRunnerHeld?: (runnerId: string) => boolean;
    readonly runActivity?: RunActivityReader | undefined;
    readonly waitingWakes?: WaitingWakesReader | undefined;
  },
  now = new Date(),
): Promise<RunsResponse> {
  const localRunners = options.localOnly ? await callersRunners(db, actor) : undefined;

  const rows = await db
    .select({
      id: runs.id,
      agentHandle: actors.handle,
      runnerName: runners.name,
      runnerId: runs.runnerId,
      taskId: runs.taskId,
      config: ownSettings,
      // Only the owner may ask one, so for anyone else the catalogues are not even opened.
      answers: isOwner(actor) ? answersSideQuestionsSql : sql<boolean>`false`,
      runtime: runtimeOfRun,
      startedWith: startedWithColumns,
      status: runs.status,
      credentialKey: runs.credentialKey,
      startedAt: runs.startedAt,
      conversationId: conversations.id,
      conversationKind: conversations.kind,
      conversationName: conversations.name,
      conversationTarget: targetFor(actor.id),
      conversationVisible: sql<boolean>`${visibleTo(actor.id)}`,
      lastSaid: lastSaidIn(db),
    })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(runs.status, ACTIVE_RUN_STATUSES), localRunners === undefined ? undefined : inArray(runs.runnerId, localRunners)))
    .orderBy(asc(runs.startedAt));

  const [limits, queued, panels, editing] = await Promise.all([
    listLimits(db, now, localRunners === undefined ? {} : { runnerIds: localRunners }),
    listQueued(db, actor, options.waitingWakes?.list() ?? [], {
      atWork: rows.filter((row) => isRunAtWork(row.status)),
      ...(localRunners === undefined ? {} : { runnerIds: localRunners }),
    }),
    listLivePanelRuns(db, actor.id, localRunners),
    docsBeingEdited(db, actor.id, rows.filter((row) => row.conversationVisible && isRunAtWork(row.status)).map((row) => row.id)),
  ]);

  return {
    runs: rows.flatMap((row) => {
      if (!isLive(row.status)) return [];
      const current = row.conversationVisible && row.status !== "idle" ? options.runActivity?.get(row.id) : undefined;
      return [
        {
          id: row.id,
          agent_handle: row.agentHandle,
          runner_id: row.runnerId,
          runner_name: row.runnerName,
          runtime: row.runtime,
          model: shownStart(row.startedWith),
          account: namesNoAccount(row.credentialKey) ? undefined : credentialOf(row.credentialKey, row.runnerId).account,
          for_task: row.taskId !== null,
          status: row.status,
          conversation: row.conversationVisible
            ? {
                id: row.conversationId,
                kind: row.conversationKind,
                name: row.conversationName,
                target: row.conversationTarget,
              }
            : null,
          started_at: row.startedAt.toISOString(),
          side_question: sideQuestionAvailability(actor, {
            ...row,
            runnerOnline: options.isRunnerOnline?.(row.runnerId) ?? false,
            runnerHeld: options.isRunnerHeld?.(row.runnerId) ?? false,
          }),
          activity: current?.summary ?? null,
          last_activity_at: current?.lastActivityAt ?? null,
          last_said: row.conversationVisible ? toLastSaid(row.lastSaid) : null,
          ...(editing.has(row.id) ? { editing: editing.get(row.id) } : {}),
        },
      ];
    }),
    limits,
    queued,
    ...(panels.length === 0 ? {} : { panels }),
  };
}

/** What waits, as the caller may see it: the conversation only when the caller can see it. */
async function listQueued(
  db: DbPool,
  actor: Actor,
  waiting: readonly WaitingWake[],
  options: {
    /** The Runs at work, oldest first, already narrowed as the response is. */
    readonly atWork: readonly { readonly id: string; readonly runnerId: string; readonly runtime: string | null; readonly taskId: string | null; readonly startedWith: StartedWith }[];
    readonly runnerIds?: readonly string[];
  },
): Promise<QueuedWakeDto[]> {
  if (waiting.length === 0) return [];
  const agents = await db
    .select({ id: actors.id, handle: actors.handle, runtime: actors.runtime, model: actors.model, effort: actors.effort, runnerId: actors.defaultRunnerId, runnerName: runners.name })
    .from(actors)
    .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
    .where(inArray(actors.id, [...new Set(waiting.map((wake) => wake.agentId))]));
  const extraRunnerIds = [
    ...new Set(
      waiting.flatMap(({ cause }) => ("runnerId" in cause ? [cause.runnerId] : [])),
    ),
  ].filter((id) => !agents.some((agent) => agent.runnerId === id));
  const extraRunners =
    extraRunnerIds.length === 0
      ? []
      : await db.select({ id: runners.id, name: runners.name }).from(runners).where(inArray(runners.id, extraRunnerIds));
  const runnerNameById = new Map<string, string>();
  for (const agent of agents) {
    if (agent.runnerId !== null && agent.runnerName !== null) runnerNameById.set(agent.runnerId, agent.runnerName);
  }
  for (const runner of extraRunners) runnerNameById.set(runner.id, runner.name);
  const places = await db
    .select({
      id: conversations.id,
      kind: conversations.kind,
      name: conversations.name,
      target: targetFor(actor.id),
      visible: sql<boolean>`${visibleTo(actor.id)}`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(inArray(conversations.id, [...new Set(waiting.map((wake) => wake.conversationId))]));
  const choices = await choicesOf(db, waiting.flatMap((wake) => wake.taskId ?? []));

  return waiting
    .toSorted((a, b) => a.since.getTime() - b.since.getTime())
    .flatMap((wake) => {
      const agent = agents.find((candidate) => candidate.id === wake.agentId);
      if (agent === undefined) return [];
      const { cause } = wake;
      const busyRun = cause.reason === "busy" ? options.atWork.find((run) => run.id === cause.runId) : undefined;
      const runnerId = "runnerId" in cause ? cause.runnerId : (busyRun?.runnerId ?? agent.runnerId);
      if (options.runnerIds !== undefined && (runnerId === null || !options.runnerIds.includes(runnerId))) return [];
      const runnerName = runnerId === null ? null : (runnerNameById.get(runnerId) ?? agent.runnerName);
      const choice = choices.get(wake.taskId ?? "") ?? null;
      // The Run it waits for takes it, unless that one makes way for another model: then it is what the next one runs on.
      const goesOn = busyRun !== undefined && isChosen(busyRun.startedWith, choice, agent);
      const runtime = "runtime" in cause ? cause.runtime : goesOn ? busyRun.runtime : (choice?.runtime ?? agent.runtime);
      const place = places.find((candidate) => candidate.id === wake.conversationId);
      const heldBy =
        cause.reason === "busy"
          ? [cause.runId]
          : cause.reason === "no_slot" || cause.reason === "no_task_slot"
            ? options.atWork
                .filter(
                  (run) =>
                    run.runnerId === cause.runnerId &&
                    run.runtime === cause.runtime &&
                    (cause.reason === "no_slot" || run.taskId !== null),
                )
                .map((run) => run.id)
            : [];
      return [
        {
          agent_handle: agent.handle,
          runner_id: runnerId,
          runner_name: runnerName,
          runtime,
          for_task: wake.taskId !== null,
          conversation:
            place?.visible === true ? { id: place.id, kind: place.kind, name: place.name, target: place.target } : null,
          since: wake.since.toISOString(),
          ...causeShown(cause),
          ...(cause.reason === "runner_paused" ? { paused_by: cause.by } : {}),
          held_by: heldBy,
        },
      ];
    });
}
