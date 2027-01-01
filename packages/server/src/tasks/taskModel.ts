/**
 * The model a Task is written with, when one was chosen for it (D-385 §4, T-2545): its runtime, model and effort, kept on
 * the Task as an agent's own are kept on the agent. The Task's Runs are then started with these in place of its assignee's;
 * whose Task it is, its worktree and what is said there stay as they are. A Task without a choice is written with its
 * assignee's model, whatever that is when a Run starts.
 *
 * Changed while a Run is at work, that Run finishes its turn and ends, and the next one goes on (runs/makeWay.ts). Which of
 * the two a Run is goes by what it was started with, and `isChosen` alone says so, everywhere: when Runs are started and
 * given messages, and for what they are done with (obligations/settle.ts). A Run that is not the chosen one any more is done
 * with nothing in its Task's workroom, whatever it reads, says or finishes there: the next one is given all of it.
 */

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { OWN_CLAUDE_ACCOUNT, type TaskModelDto } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, runners, runs, tasks } from "../db/schema.ts";
import { fullName } from "../execs/names.ts";

/** What a Run is started with. */
export interface AskedModel {
  readonly runtime: string | null;
  /** Null leaves it to the runtime. */
  readonly model: string | null;
  readonly effort: string | null;
}

/** The choice of a Task. */
export interface TaskModel extends AskedModel {
  readonly runtime: string;
  readonly model: string;
}

/** What a Run says of itself: null in `byTask` for one from before that was kept, when no Task had a choice. */
export interface StartedWith extends AskedModel {
  readonly byTask: boolean | null;
  /** Its full name when the Run started; null when nobody could tell. */
  readonly name: string | null;
}

export const taskModelColumns = { runtime: tasks.runtime, model: tasks.model, effort: tasks.effort } as const;
export const startedWithColumns = { runtime: runs.runtime, model: runs.askedModel, effort: runs.askedEffort, byTask: runs.askedByTask, name: runs.askedName } as const;

/** The choice in a Task's columns, or null for none; of an agent or a Run what it is set to or was started with, or null when that is left to the runtime. */
export const choiceIn = ({ runtime, model, effort }: AskedModel): TaskModel | null => (runtime === null || model === null ? null : { runtime, model, effort });

export const sameModel = (a: AskedModel, b: AskedModel): boolean => a.runtime === b.runtime && a.model === b.model && a.effort === b.effort;

/**
 * Whether a Run is on the model its Task is written with now. With a choice, all of it is as chosen. Without one, the Run
 * stays whatever its agent was set to since, unless a choice taken back had started it with another than the agent's own.
 */
export const isChosen = (run: StartedWith, choice: TaskModel | null, own: AskedModel): boolean =>
  choice === null ? run.byTask !== true || sameModel(run, own) : sameModel(run, choice);

/** An agent as it works on a Task with this choice: with what was chosen in place of its own, and its `own` beside it. */
export const writingWith = <T extends AskedModel>(agent: T, chosen: TaskModel | null) => ({
  ...agent, ...chosen, chosen, own: { runtime: agent.runtime, model: agent.model, effort: agent.effort },
});

/** The choices of these Tasks, by Task, for those that have one. */
export async function choicesOf(db: DbPool, taskIds: readonly string[]): Promise<ReadonlyMap<string, TaskModel>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db.select({ id: tasks.id, ...taskModelColumns }).from(tasks).where(and(inArray(tasks.id, [...taskIds]), isNotNull(tasks.model)));
  return new Map(rows.flatMap(({ id, ...columns }) => {
    const choice = choiceIn(columns);
    return choice === null ? [] : [[id, choice] as const];
  }));
}

/**
 * The workroom of the Task the Run is for when it is not on the model chosen for that any more; undefined for every other
 * Run. A change of the choice locks the Task's Run (updateTask.ts): read under that lock, this stands until it is let go.
 */
export async function workroomLeftBy(tx: DbTx, runId: string): Promise<string | undefined> {
  const [row] = await tx
    .select({
      workroomId: tasks.workroomConversationId,
      choice: taskModelColumns,
      run: startedWithColumns,
      own: { runtime: actors.runtime, model: actors.model, effort: actors.effort },
    })
    .from(runs)
    .innerJoin(tasks, eq(tasks.id, runs.taskId))
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(eq(runs.id, runId));
  return row === undefined || isChosen(row.run, choiceIn(row.choice), row.own) ? undefined : row.workroomId;
}

/** On an event that asks for an approval (updateTask.ts): the Run that asked it, as the server knew it. */
export const ASKED_BY_RUN_KEY = "asked_by_run";

/** That Run, with the full name of what it was started with where that was known then. */
export async function askedByRun(tx: DbTx, runId: string): Promise<{ readonly id: string; readonly name?: string }> {
  const [run] = await tx.select({ name: runs.askedName }).from(runs).where(eq(runs.id, runId));
  return { id: runId, ...(run?.name == null ? {} : { name: run.name }) };
}

/** What a Run was started with, for people: by the name it had then, or else one made from what its runtime was asked for. Null when the model was left to the runtime. */
export function shownStart({ runtime, model, effort, name }: StartedWith): TaskModelDto | null {
  return runtime === null || model === null ? null : { name: name ?? fullName(runtime, { id: model, shown: null }, effort), runtime, effort };
}

const offering = alias(runners, "offering");

/** The full names of models asked for, as the computers that offer them show them now. */
export interface FullNames {
  /** As one computer shows it, for Claude by the account `account` there. Undefined when that does not list it. */
  on(runnerId: string, account: string | undefined, asked: AskedModel): string | undefined;
  /**
   * For people: as the computer `runnerId` shows it, or else as all others do that have it. When none has it, or they show it in
   * different ways, one made from what the runtime is asked for. Null when the model is left to the runtime.
   */
  shown(asked: AskedModel, runnerId?: string): TaskModelDto | null;
}

/**
 * Looked up as it is read: a runtime shows one model by another name with a new version, and what was asked for stays. The
 * lists are taken apart in the database, since all of them are too long to be read for a few names (T-1721).
 */
export async function fullNamesOf(db: DbPool | DbTx, asked: readonly AskedModel[]): Promise<FullNames> {
  const wanted = [...new Set(asked.flatMap(({ runtime, model }) => (runtime === null || model === null ? [] : [JSON.stringify([runtime, model])])))];
  const rows =
    wanted.length === 0
      ? []
      : await db
          .selectDistinct({
            runnerId: offering.id,
            runtime: sql<string>`"offered"."runtime"`,
            account: sql<string>`"offered"."account"`,
            id: sql<string>`"listed" ->> 'id'`,
            shown: sql<string | null>`"listed" ->> 'display_name'`,
          })
          .from(offering)
          // What each runtime offers there, and each Claude account by a name of its own (runs/claudeAccounts.ts).
          .innerJoin(
            sql`LATERAL (SELECT "key" AS "runtime", "value" AS "catalog", ${OWN_CLAUDE_ACCOUNT}::text AS "account" FROM jsonb_each(${offering.runtimeModels})
              UNION ALL SELECT 'claude', "value" -> 'catalog', "key" FROM jsonb_each(${offering.config} -> 'claude_accounts' -> 'accounts')) AS "offered"`,
            sql`true`,
          )
          .innerJoin(sql`LATERAL jsonb_array_elements(coalesce("offered"."catalog" -> 'models', '[]'::jsonb)) AS "listed"`, sql`true`)
          .where(sql`jsonb_build_array("offered"."runtime", "listed" ->> 'id') IN (${sql.join(wanted.map((each) => sql`${each}::jsonb`), sql`, `)})`);

  const nameIn = (these: typeof rows, effort: string | null): string | undefined => {
    const names = new Set(these.map((row) => fullName(row.runtime, row, effort)));
    return names.size === 1 ? [...names][0] : undefined;
  };
  return {
    on: (runnerId, account = OWN_CLAUDE_ACCOUNT, { runtime, model, effort }) =>
      nameIn(rows.filter((row) => row.runtime === runtime && row.id === model && row.runnerId === runnerId && row.account === account), effort),
    shown({ runtime, model, effort }, runnerId) {
      if (runtime === null || model === null) return null;
      const its = rows.filter((row) => row.runtime === runtime && row.id === model);
      const there = its.filter((row) => row.runnerId === runnerId);
      return { name: nameIn(there.length > 0 ? there : its, effort) ?? fullName(runtime, { id: model, shown: null }, effort), runtime, effort };
    },
  };
}
