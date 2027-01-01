/** Which computer a Task's work is on, and why not another, for whoever reads the Task (T-2503). Nothing is decided by it. */

import { and, desc, eq, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";

import type { PassedOver, TaskComputerDto } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, runners, runs, tasks, wakeTraces } from "../db/schema.ts";

interface LastRun {
  readonly run_id: string;
  readonly runner_id: string;
  readonly name: string;
  readonly away: boolean;
  readonly started_at: string;
}

const lastRun = alias(runs, "last_run_there");
const itsAgent = alias(actors, "last_run_agent");
const itsRunner = alias(runners, "last_run_runner");

/**
 * Where the last Run of the Task's assignee on it was started, within a statement that reads `tasks`. Whether that is away
 * goes by where the agent belongs now, not then: it may have been moved since. By agent and conversation, for the index.
 */
const place = new QueryBuilder()
  .select({
    place: sql`json_build_object('run_id', ${lastRun.id}, 'runner_id', ${lastRun.runnerId}, 'name', ${itsRunner.name}, 'away', ${lastRun.runnerId} IS DISTINCT FROM ${itsAgent.defaultRunnerId}, 'started_at', ${lastRun.startedAt})`,
  })
  .from(lastRun)
  .innerJoin(itsRunner, eq(itsRunner.id, lastRun.runnerId))
  .innerJoin(itsAgent, eq(itsAgent.id, lastRun.agentId))
  .where(and(eq(lastRun.taskId, tasks.id), eq(lastRun.agentId, tasks.assigneeId), eq(lastRun.targetConversationId, tasks.workroomConversationId)))
  .orderBy(desc(lastRun.startedAt))
  .limit(1);
const lastRunPlace = sql<LastRun | null>`(${place})`;
/** For an open Task alone: of no use on the Board once it is closed. */
export const openTaskPlace = sql<LastRun | null>`CASE WHEN ${tasks.status} NOT IN ('done', 'canceled') THEN (${place}) END`;

export const computerDto = ({ name, away, started_at: at }: LastRun): TaskComputerDto => ({ name, away, started_at: new Date(at).toISOString() });

/** The computer of one Task, with why the others were not chosen: said for as long as the record of the Run's start is kept. */
export async function computerOfTask(db: DbPool, taskId: string): Promise<TaskComputerDto | undefined> {
  const [task] = await db.select({ last: lastRunPlace }).from(tasks).where(eq(tasks.id, taskId));
  if (task === undefined || task.last === null) return undefined;
  const [started] = await db
    .select({ passedOver: sql<Readonly<Record<string, PassedOver>> | null>`${wakeTraces.detail} -> 'passed_over'` })
    .from(wakeTraces)
    .where(and(eq(wakeTraces.runId, task.last.run_id), eq(wakeTraces.step, "run_started")))
    .limit(1);
  return { ...computerDto(task.last), ...(started?.passedOver == null ? {} : { passed_over: started.passedOver }) };
}
