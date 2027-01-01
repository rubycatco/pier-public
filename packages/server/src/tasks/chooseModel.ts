/**
 * Choosing the model a Task is written with (taskModel.ts), by its full name (execs/names.ts). What is asked for is looked up on
 * the computers the Task may be written on (runs/placement.ts `computersFor`), and refused at once when none offers it, with
 * what they do offer: a Task that was given a name nobody has would wait for good. Only models of the runtimes whose sessions
 * begin in a Task's worktree can be chosen (`STARTS_IN_WORKTREE`).
 */

import { eq, inArray } from "drizzle-orm";

import type { TaskModelsQuery } from "@pier/shared/core";
import { computerObstacle, OWN_CLAUDE_ACCOUNT, type TaskModelsResponse } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { runners, tasks } from "../db/schema.ts";
import { InvalidRequestError, TaskConflictError } from "../errors.ts";
import { modelsNamed, type NamedModel } from "../execs/names.ts";
import { catalogOf, claudeAccountsOf } from "../runs/claudeAccounts.ts";
import { accountsThere, cannotWrite, computersFor, placedAgent, STARTS_IN_WORKTREE, whoOffers, type PlacedAgent } from "../runs/placement.ts";
import { disabledRuntimesOf } from "../runs/runnerConfig.ts";
import { actorByHandle, tasksNamed } from "./taskActors.ts";
import { fullNamesOf, type TaskModel } from "./taskModel.ts";

/** Written in place of a name, it takes the choice back: the Task is written with its assignee's model again. */
export const ASSIGNEES_MODEL = "default";

interface ChoosingTask {
  /** Undefined for one being made. */
  readonly id: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
}

/** What each of the computers offers, by full name: to the agent, by the accounts it may be on there, or on any when there is none. */
async function offeredOn(tx: DbTx, computerIds: readonly string[], agent: PlacedAgent | undefined): Promise<readonly NamedModel[]> {
  if (computerIds.length === 0) return [];
  const rows = await tx.select({ id: runners.id, config: runners.config, catalogs: runners.runtimeModels }).from(runners).where(inArray(runners.id, [...computerIds]));
  return computerIds.flatMap((computerId) => {
    const row = rows.find(({ id }) => id === computerId);
    if (row === undefined) return [];
    const on = claudeAccountsOf(row.config);
    const accounts = agent === undefined ? [OWN_CLAUDE_ACCOUNT, ...Object.keys(on.accounts)] : accountsThere(agent, { config: row.config });
    const off = disabledRuntimesOf(row.config);
    return Object.keys({ ...row.catalogs, claude: true })
      .filter((runtime) => !off.includes(runtime))
      .flatMap((runtime) => (runtime === "claude" ? accounts.map((name) => catalogOf(name, on, row.catalogs)) : [row.catalogs?.[runtime]]).flatMap((catalog) => [...modelsNamed(runtime, catalog).values()]));
  });
}

/**
 * The assignee's own model, and what keeps the Task from being written with it on any of the computers; undefined in
 * `obstacle` when nothing does, or no agent has the Task.
 */
async function ownThere(tx: DbTx, agent: PlacedAgent | undefined, { computers, home }: Awaited<ReturnType<typeof computersFor>>) {
  if (agent === undefined) return { shown: null, obstacle: undefined };
  const { runtime, model, effort = null } = agent;
  const own = { runtime, model, effort };
  const shown = (await fullNamesOf(tx, [own])).shown(own, home?.id);
  const cannot = await cannotWrite(agent, home, (needed) => whoOffers(tx, needed));
  const obstacles = computers.map((computer) => {
    const obstacle = cannot(computer);
    if (obstacle === "model_missing") return `${shown?.name} is not among the models offered on ${computer.name}`;
    return obstacle === undefined ? undefined : computerObstacle(computer.name, obstacle);
  });
  return { shown, obstacle: obstacles.includes(undefined) ? undefined : obstacles[0] };
}

/** What `task` could be written with by the assignee, or by whoever takes it: the agent, the computers that count, and what those offer. */
async function lookUp(tx: DbTx, task: ChoosingTask, assigneeId: string | null) {
  const agent = assigneeId === null ? undefined : await placedAgent(tx, assigneeId, null);
  const at = await computersFor(tx, task, agent);
  const offered = await offeredOn(tx, at.computers.map(({ id }) => id), agent);
  // Of two of one name the first, as it is the one that is then chosen by it.
  const byName = new Map(offered.toReversed().map((each) => [each.name, each]));
  return { agent, at, byName, choices: [...byName.values()].filter(({ runtime }) => STARTS_IN_WORKTREE.has(runtime)).toSorted((a, b) => a.name.localeCompare(b.name)) };
}

/**
 * What there is to choose from (`GET /api/task-models`), for a Task or for one that is to be made for `assignee`: the very names
 * `chooseModel` takes for it. A Task the actor may not see is refused as one that does not exist.
 */
export async function modelsToChoose(tx: DbTx, actorId: string, of: TaskModelsQuery): Promise<TaskModelsResponse> {
  const [named] = of.task === undefined ? [] : await tasksNamed(tx, actorId, [of.task]);
  const [task] = named === undefined ? [] : await tx.select({ id: tasks.id, labels: tasks.labels, assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, named.id));
  const assigneeId = task === undefined ? (of.assignee === undefined ? null : (await actorByHandle(tx, of.assignee)).id) : task.assigneeId;
  const { agent, at, choices } = await lookUp(tx, task ?? { id: undefined, labels: {} }, assigneeId);
  const own = await ownThere(tx, agent, at);
  return {
    models: choices.map(({ name, runtime, effort, shown }) => ({ name, runtime, effort, model: shown })),
    own: own.shown,
    own_offered: own.obstacle === undefined,
  };
}

/** What there is instead of the one that is refused. */
const instead = (choices: readonly NamedModel[]): string =>
  choices.length === 0 ? "None that can be chosen is offered there now." : `Name one in full, with its effort where it has one:${choices.map(({ name }) => `\n- ${name}`).join("")}`;

/** Refuses to take the choice of a Task back where its assignee's own model could not go on with it. */
export async function refuseOwnWhereMissing(tx: DbTx, whose: string, task: ChoosingTask, assigneeId: string | null): Promise<void> {
  const { agent, at, choices } = await lookUp(tx, task, assigneeId);
  const { obstacle } = await ownThere(tx, agent, at);
  if (obstacle !== undefined) throw new InvalidRequestError(`${whose} cannot go back to its assignee's own model: ${obstacle}. Nothing was changed. ${instead(choices)}`);
}

/** The model `name` names, for the Task as it is to stand: whom it is given to, and its labels. `whose` says of what in a refusal. */
export async function chooseModel(tx: DbTx, whose: string, name: string, task: ChoosingTask, assigneeId: string | null): Promise<TaskModel> {
  const { at: { computers }, byName, choices } = await lookUp(tx, task, assigneeId);
  const found = byName.get(name.trim().toLowerCase());
  if (found !== undefined && STARTS_IN_WORKTREE.has(found.runtime)) return { runtime: found.runtime, model: found.model, effort: found.effort };
  const there = computers.map((computer) => computer.name).toSorted().join(" or ");
  const why =
    found === undefined
      ? `${there === "" ? "no computer offers" : `${there} ${computers.length === 1 ? "does" : "do"} not offer`} a model called ${name}`
      : `${name} runs on ${found.runtime}, whose sessions cannot begin in a Task's worktree`;
  throw new InvalidRequestError(
    `${whose} cannot be written by ${name}: ${why}. Nothing was changed. ${instead(choices)}`,
  );
}

/** Refuses to give a Task whose model was chosen to an agent on whose computers it is not offered. */
export async function refuseUnoffered(tx: DbTx, whose: string, chosen: TaskModel, task: ChoosingTask, takerId: string): Promise<void> {
  const taker = await placedAgent(tx, takerId, chosen);
  if (taker === undefined) return;
  const { computers, home } = await computersFor(tx, task, taker);
  const cannot = await cannotWrite(taker, home, (needed) => whoOffers(tx, needed));
  if (computers.some((computer) => cannot(computer) === undefined)) return;
  const name = (await fullNamesOf(tx, [chosen])).shown(chosen)?.name ?? chosen.model;
  throw new TaskConflictError(
    `${whose} cannot go to @${taker.handle}: it is to be written by ${name}, which ${computers.map((computer) => computer.name).toSorted().join(" or ")} ${computers.length === 1 ? "does" : "do"} not offer. Nothing was changed. Choose another with it (--model <name>), or its assignee's own (--model ${ASSIGNEES_MODEL}).`,
  );
}
