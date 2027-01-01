/**
 * Which computer a Task's next Run starts on (T-2503, docs/DESIGN.md §4.5). Everything else an agent does is on its own
 * computer (`actors.default_runner_id`), and a Run that is live stays where it is.
 *
 * 1. **Work that was begun is gone on with where it is.** Of the computers with a worktree of the Task, the one it was last
 *    worked on counts. The agent that worked there goes back, whether or not the computer is open, also after it was moved
 *    to another. Any other agent goes there only as it could with a new Task, and else waits (`computer_unfit`): it is not
 *    sent there because of someone else's worktree, and no second copy is begun elsewhere. Giving it the Task is refused
 *    in the first place while that is so (`refuseOutOfReach`).
 * 2. **Without a worktree**, the computer of the agent's last session on the Task is kept while it would do; its own also while
 *    it is only full, paused or away.
 * 3. **A new Task** is given to one of the computers its owner opened (`runnerConfig.ts`), when the agent's own is among
 *    them and the Task names a repository that is listed there: the least busy one that has the repository, the runtime and
 *    the model (`cannotWrite`) and could begin now. Compare Task Runs at work across all runtimes divided by the computer's Task
 *    slots per runtime. Ties favor the agent's own computer. One where the Task's last try failed comes last.
 *    The label `computer=<name>` leaves only that one to choose from. With none, and for all other Tasks, it is the agent's own.
 *
 * A Task that chose the model it is written with (tasks/taskModel.ts) is placed by that runtime, not by its agent's, and waits
 * (`computer_unfit`) while the computer it goes on or begins on does not offer the model: its agent's own computer and the
 * one the agent worked on are no exception. Before anything was done for it, it begins where the model is instead. What can
 * be chosen for it, its agent's own model included, is what the computers of `computersFor` offer, which are those it could go
 * to by all this: a choice that is taken is not one that the Task then waits for, but for what passes, such as a place or an
 * account. A Run that is live binds it to its computer, begun or not.
 *
 * Whether work was begun goes by the Runs: that a worktree is there does not say so, as the daemon makes one before a session
 * starts, nor does who made it, as whoever takes the Task over goes on in it.
 */

import { eq, inArray, max, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  computerObstacle,
  OWN_CLAUDE_ACCOUNT,
  TASK_COMPUTER_LABEL,
  TASK_REPO_LABEL,
  taskBranch,
  taskRef,
  type ComputerObstacle,
  type PassedOver,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, runners, runs, tasks, taskWorkspaces } from "../db/schema.ts";
import { TaskConflictError } from "../errors.ts";
import { handleOf } from "../tasks/taskActors.ts";
import { choiceIn, type TaskModel } from "../tasks/taskModel.ts";
import type { ChoosingAgent } from "./accountChoice.ts";
import { claudeAccountsOf, type WantedAccount } from "./claudeAccounts.ts";
import { turnBeganInRun } from "./liveRun.ts";
import { disabledRuntimesOf, isOpen, ownSettings, type slotCounter } from "./runnerConfig.ts";
import type { WaitCause } from "./waitingWakes.ts";

/** What of an agent decides where its Tasks may start. */
export interface PlacedAgent extends ChoosingAgent {
  readonly id: string;
  readonly defaultRunnerId: string | null;
  readonly effort?: string | null | undefined;
  /** The choice of the Task, which `runtime`, `model` and `effort` are then; null or left out when they are the agent's own. */
  readonly chosen?: TaskModel | null | undefined;
}

/** What the agent writes the Task with: chosen for it, or its own. Null when that is left to the runtime. */
const neededBy = ({ runtime, model, effort = null }: PlacedAgent): TaskModel | null => choiceIn({ runtime, model, effort });

/**
 * Where the Run starts, or waits to, with the other computers by name and why not those when there was a choice; or what keeps
 * the Task from the computer it has to start on.
 */
export type StartsOn = { readonly runnerId: string | null; readonly passedOver?: Readonly<Record<string, PassedOver>> };
export type Place = StartsOn | { readonly unfit: Extract<WaitCause, { reason: "computer_unfit" }> };

/** The runtimes whose sessions the daemon starts in a Task's worktree (its `PROJECT_CWD_RUNTIMES`): no other starts anew away from its agent's computer. */
export const STARTS_IN_WORKTREE: ReadonlySet<string> = new Set(["claude", "codex"]);

/** A computer as the database knows it, whether or not it is connected. */
export interface Computer {
  readonly id: string;
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
  /** Null from a daemon that does not say. */
  readonly repositories: readonly string[] | null;
  /** The status of what each runtime offers there. */
  readonly runtimes: Readonly<Record<string, string>> | null;
}

export async function computersIn(executor: DbPool | DbTx): Promise<ReadonlyMap<string, Computer>> {
  const rows = await executor
    .select({
      id: runners.id,
      name: runners.name,
      config: ownSettings,
      repositories: sql<readonly string[] | null>`${runners.machine} -> 'repositories'`,
      // Not what it offers: the lists of models are too long to read for this.
      runtimes: sql<Readonly<Record<string, string>> | null>`(SELECT jsonb_object_agg(key, value ->> 'status') FROM jsonb_each(${runners.runtimeModels}))`,
    })
    .from(runners);
  return new Map(rows.map((row) => [row.id, row]));
}

/** The Claude accounts the agent's Runs there may be on, by name. */
export function accountsThere({ claudeAccounts }: Pick<ChoosingAgent, "claudeAccounts">, { config }: Pick<Computer, "config">): readonly string[] {
  const byDefault = claudeAccountsOf(config).byDefault;
  return claudeAccounts?.map(({ name }) => name) ?? [byDefault?.name ?? OWN_CLAUDE_ACCOUNT];
}

/** Whether the agent would run on an account with a name of its own there: the runtime's own sign-in says nothing of that one. */
const onNamedAccount = (agent: ChoosingAgent, computer: Computer): boolean =>
  agent.runtime === "claude" && accountsThere(agent, computer).some((name) => name !== OWN_CLAUDE_ACCOUNT);

/** What keeps the agent's runtime from running there, whoever's computer it is, until somebody changes it. */
export function runtimeObstacle(computer: Computer, agent: ChoosingAgent): Extract<ComputerObstacle, "runtime_off" | "runtime_missing"> | undefined {
  const runtime = agent.runtime ?? "";
  if (disabledRuntimesOf(computer.config).includes(runtime)) return "runtime_off";
  return computer.runtimes?.[runtime] !== "ok" && !onNamedAccount(agent, computer) ? "runtime_missing" : undefined;
}

/** Whether a computer offers one model with its effort, to an agent by the accounts it may be on there. */
export type Offers = (computer: Pick<Computer, "id" | "config">, agent: Pick<ChoosingAgent, "claudeAccounts">) => boolean;

/** Asked of the database for the one model: the lists are too long to read for this. */
export async function whoOffers(executor: DbPool | DbTx, { runtime, model, effort }: TaskModel): Promise<Offers> {
  const listed = sql`${JSON.stringify({ status: "ok", models: [{ id: model, ...(effort === null ? {} : { effort_levels: [effort] }) }] })}::jsonb`;
  const rows = await executor
    .select({
      id: runners.id,
      own: sql<boolean>`coalesce(${runners.runtimeModels} -> ${runtime}::text @> ${listed}, false)`,
      accounts: sql<string[]>`ARRAY(SELECT "key" FROM jsonb_each(${runners.config} -> 'claude_accounts' -> 'accounts') WHERE "value" -> 'catalog' @> ${listed})`,
    })
    .from(runners);
  const offering = new Map(rows.map((row) => [row.id, row]));
  return (computer, agent) => {
    const there = offering.get(computer.id);
    if (there === undefined || runtime !== "claude") return there?.own === true;
    return accountsThere(agent, computer).some((name) => (name === OWN_CLAUDE_ACCOUNT ? there.own : there.accounts.includes(name)));
  };
}

/** What keeps a Task from being written on a computer, until somebody changes it. */
export type CannotWrite = (computer: Computer) => Extract<ComputerObstacle, "runtime_off" | "runtime_missing" | "model_missing" | "stays_home"> | undefined;

/**
 * What the agent needs to write a Task, the model chosen for it or else its own, looked for on a computer. Whether that can be
 * chosen (tasks/chooseModel.ts) and where the Task begins both go by this. An own model that not even the agent's own computer
 * (`home`) lists was typed in by the owner: that another does not list it says nothing.
 */
export async function cannotWrite(agent: PlacedAgent, home: Computer | undefined, offersOf: (model: TaskModel) => Promise<Offers>): Promise<CannotWrite> {
  const needed = neededBy(agent);
  const offers = needed === null ? undefined : await offersOf(needed);
  const isListed = agent.chosen != null || (home !== undefined && offers?.(home, agent) === true);
  return (computer) => {
    if (computer.id !== agent.defaultRunnerId && !STARTS_IN_WORKTREE.has(agent.runtime ?? "")) return "stays_home";
    return runtimeObstacle(computer, agent) ?? (isListed && offers?.(computer, agent) === false ? "model_missing" : undefined);
  };
}

/**
 * What keeps an agent whose own computer is another from starting there, until somebody changes it. Being away, paused or
 * full, or an account that waits, is none of it: that passes.
 */
function lastingObstacle(computer: Computer, agent: ChoosingAgent, repo: string | undefined): ComputerObstacle | undefined {
  if (!isOpen(computer.config)) return "closed";
  if (computer.repositories === null) return "old_daemon";
  const obstacle = runtimeObstacle(computer, agent);
  if (obstacle !== undefined) return obstacle;
  return repo !== undefined && !computer.repositories.includes(repo) ? "repository_missing" : undefined;
}

/** What an agent's Runs on a Task came to on one computer. */
interface RunsThere {
  readonly taskId: string | null;
  readonly agentId: string;
  readonly runnerId: string;
  /** When the last Run that did something began. */
  readonly workedAt: Date | null;
  /** When the last Run that had a session ended. */
  readonly sessionAt: Date | null;
  /** When the last Run ended that failed, and counts as a failure (failures.ts). */
  readonly failedAt: Date | null;
  /** One of them is live. */
  readonly live: boolean;
  /** The runtimes of those that did something; of one from before that was kept, an empty name. */
  readonly workedWith: readonly string[] | null;
}
interface Worktree {
  readonly runnerId: string;
  readonly madeBy: string;
  readonly createdAt: Date;
}
interface TaskFacts {
  readonly labels: Readonly<Record<string, string>>;
  readonly worktrees: readonly Worktree[];
  readonly runs: readonly RunsThere[];
}

async function factsOf(executor: DbPool | DbTx, taskIds: readonly string[]): Promise<ReadonlyMap<string, TaskFacts>> {
  const found = await executor.select({ id: tasks.id, labels: tasks.labels }).from(tasks).where(inArray(tasks.id, [...taskIds]));
  const worktrees = await executor
    .select({ taskId: taskWorkspaces.taskId, runnerId: taskWorkspaces.runnerId, madeBy: taskWorkspaces.madeBy, createdAt: taskWorkspaces.createdAt })
    .from(taskWorkspaces)
    .where(inArray(taskWorkspaces.taskId, [...taskIds]));
  const there: readonly RunsThere[] = await executor
    .select({
      taskId: runs.taskId,
      agentId: runs.agentId,
      runnerId: runs.runnerId,
      workedAt: max(sql`CASE WHEN ${turnBeganInRun} THEN ${runs.startedAt} END`).mapWith(runs.startedAt),
      sessionAt: max(sql`CASE WHEN ${runs.runtimeSessionId} IS NOT NULL THEN ${runs.endedAt} END`).mapWith(runs.startedAt),
      failedAt: max(sql`CASE WHEN ${runs.retryAt} IS NOT NULL THEN ${runs.endedAt} END`).mapWith(runs.startedAt),
      live: sql<boolean>`bool_or(${inArray(runs.status, [...ACTIVE_RUN_STATUSES])})`,
      workedWith: sql<string[] | null>`array_agg(DISTINCT coalesce(${runs.runtime}, '')) FILTER (WHERE ${turnBeganInRun})`,
    })
    .from(runs)
    .where(inArray(runs.taskId, [...taskIds]))
    .groupBy(runs.taskId, runs.agentId, runs.runnerId);
  return new Map(
    found.map(({ id, labels }) => [id, { labels, worktrees: worktrees.filter((each) => each.taskId === id), runs: there.filter((each) => each.taskId === id) }]),
  );
}

const millis = (at: Date | null | undefined): number => at?.getTime() ?? 0;

/** The Task's worktree that was last worked in, or the newest when none was: when that was, and which agents did, with which runtimes. */
function lastWorktree({ worktrees, runs: all }: TaskFacts) {
  return worktrees
    .map((worktree) => {
      const there = all.filter((each) => each.runnerId === worktree.runnerId && each.workedAt !== null);
      return { ...worktree, workedAt: Math.max(0, ...there.map((each) => millis(each.workedAt))), begunBy: new Map(there.map((each) => [each.agentId, each.workedWith ?? []])) };
    })
    .toSorted((a, b) => b.workedAt - a.workedAt || millis(b.createdAt) - millis(a.createdAt))[0];
}
type LastWorktree = NonNullable<ReturnType<typeof lastWorktree>>;

/** Whether the agent made the worktree itself and nobody worked in it: nothing is lost by beginning elsewhere. */
const isIdle = (worktree: LastWorktree, agent: PlacedAgent): boolean => worktree.workedAt === 0 && worktree.madeBy === agent.id;

/**
 * What keeps the agent from the worktree. Nothing of its own work, wherever that is, but that its runtime cannot go on with it
 * there: with a model chosen for the Task it may have worked there on another.
 */
function obstacleTo(worktree: LastWorktree, agent: PlacedAgent, computer: Computer, repo: string | undefined): ComputerObstacle | undefined {
  if (computer.id === agent.defaultRunnerId) return undefined;
  const workedWith = worktree.begunBy.get(agent.id);
  if (workedWith === undefined) return lastingObstacle(computer, agent, repo);
  if (workedWith.includes(agent.runtime ?? "") || workedWith.includes("")) return undefined;
  if (!STARTS_IN_WORKTREE.has(agent.runtime ?? "")) return "stays_home";
  return runtimeObstacle(computer, agent) === "runtime_missing" ? "runtime_missing" : undefined;
}

/** What keeps a Task from a computer only for now. */
const PASSING: ReadonlySet<PassedOver> = new Set(["runner_offline", "runner_paused", "no_slot", "usage_limit", "account_unavailable"]);

const unfit = (computer: { readonly id?: string; readonly name: string }, obstacle: ComputerObstacle): Place => ({
  unfit: { reason: "computer_unfit", ...(computer.id === undefined ? {} : { runnerId: computer.id }), computer: computer.name, obstacle },
});

export interface PlacementOptions {
  /** Whether the computer's daemon, as now connected, can start an agent away from its own computer; undefined while none is. */
  readonly startsAway: (runnerId: string) => boolean | undefined;
  /** Why the computer is given no work now; undefined when it is. */
  readonly notTaking: (runnerId: string) => "runner_offline" | "runner_paused" | undefined;
  /** The account the agent's next turn there would be on, or wait for. */
  readonly accountOn: (runnerId: string, agent: ChoosingAgent) => Promise<WantedAccount | undefined>;
  readonly slots: Pick<ReturnType<typeof slotCounter>, "full" | "taskShare">;
}

/** Where the next Run of each of these Tasks starts, as things stand in one pass. What it needs is read once, for all of them. */
export function taskPlacement(db: DbPool, taskIds: readonly string[], { startsAway, notTaking, accountOn, slots }: PlacementOptions) {
  let read: Promise<readonly [ReadonlyMap<string, Computer>, ReadonlyMap<string, TaskFacts>]> | undefined;
  const offered = new Map<string, Promise<Offers>>();
  const offersOf = (chosen: TaskModel): Promise<Offers> => {
    const key = JSON.stringify([chosen.runtime, chosen.model, chosen.effort]);
    const known = offered.get(key) ?? whoOffers(db, chosen);
    offered.set(key, known);
    return known;
  };

  /** What keeps a turn of the agent from beginning there now. */
  const heldUpOn = async (id: string, runtime: string, agent: PlacedAgent): Promise<PassedOver | undefined> => {
    const notNow = notTaking(id);
    if (notNow !== undefined) return notNow;
    if ((await slots.full(id, runtime, true)) !== undefined) return "no_slot";
    const account = await accountOn(id, { ...agent, needs: neededBy(agent) });
    if (account === undefined || account.unavailable !== undefined) return "account_unavailable";
    return account.limited === undefined ? undefined : "usage_limit";
  };

  return async function placeOf(agent: PlacedAgent, taskId: string): Promise<Place> {
    const { runtime, defaultRunnerId: ownId } = agent;
    const own: Place = { runnerId: ownId };
    if (runtime === null || ownId === null) return own;
    read ??= Promise.all([computersIn(db), factsOf(db, taskIds)]);
    const [computers, facts] = await read;
    const task = facts.get(taskId);
    const home = computers.get(ownId);
    if (task === undefined || home === undefined) return own;
    const { [TASK_REPO_LABEL]: repo, [TASK_COMPUTER_LABEL]: named } = task.labels;

    const cannot = await cannotWrite(agent, home, offersOf);

    /**
     * The Run starts there, or waits there for what passes. That the runtime is turned off is said where it would start
     * (orchestrator.ts); with the agent's own model it starts whatever is listed there, as the Task can go nowhere else.
     */
    const on = (computer: Computer): Place => {
      const lacking = agent.chosen == null ? undefined : cannot(computer);
      const obstacle = computer.id !== ownId && startsAway(computer.id) === false ? "old_daemon" : lacking;
      return obstacle === undefined || obstacle === "runtime_off" ? { runnerId: computer.id } : unfit(computer, obstacle);
    };

    const worktree = lastWorktree(task);
    if (worktree !== undefined) {
      const there = computers.get(worktree.runnerId) ?? home;
      const obstacle = obstacleTo(worktree, agent, there, repo);
      if (!isIdle(worktree, agent)) return obstacle === undefined ? on(there) : unfit(there, obstacle);
      if (obstacle === undefined && cannot(there) === undefined) return on(there);
    }

    /** What keeps a new Task of the agent's from beginning there now. */
    const inTheWay = async (computer: Computer): Promise<PassedOver | undefined> => {
      const away = computer.id === ownId ? undefined : repo === undefined ? "no_repository" : lastingObstacle(computer, agent, repo);
      return away ?? cannot(computer) ?? (await heldUpOn(computer.id, runtime, agent)) ?? (computer.id === ownId || startsAway(computer.id) === true ? undefined : "old_daemon");
    };

    const mine = task.runs.filter((each) => each.agentId === agent.id);
    const last = computers.get(mine.filter((each) => each.sessionAt !== null).toSorted((a, b) => millis(b.sessionAt) - millis(a.sessionAt))[0]?.runnerId ?? "");
    if (last !== undefined && ((last.id === ownId && cannot(last) === undefined) || (await inTheWay(last)) === undefined)) return on(last);

    const leavesHome = repo !== undefined && STARTS_IN_WORKTREE.has(runtime) && isOpen(home.config) && home.repositories?.includes(repo) === true;
    if (named !== undefined && named !== home.name) {
      const computer = [...computers.values()].find(({ name }) => name === named);
      if (computer === undefined) return unfit({ name: named }, "unknown");
      const obstacle = repo === undefined ? "no_repository" : leavesHome ? lastingObstacle(computer, agent, repo) : "stays_home";
      return obstacle === undefined ? on(computer) : unfit(computer, obstacle);
    }
    const atHome = on(home);
    if (named !== undefined) return atHome;
    const passedOver: Record<string, PassedOver> = {};
    if (!leavesHome) {
      for (const { id, name, config } of computers.values()) if (id !== ownId && isOpen(config)) passedOver[name] = repo === undefined ? "no_repository" : "stays_home";
      return { ...atHome, passedOver };
    }

    const failedAt = (id: string): number => millis(mine.find((each) => each.runnerId === id)?.failedAt);
    const fit: { readonly id: string; readonly name: string; readonly share: number }[] = [];
    for (const computer of computers.values()) {
      // One after the other: what each asks of the slots and accounts is kept for the next.
      // oxlint-disable-next-line no-await-in-loop
      const why = await inTheWay(computer);
      // oxlint-disable-next-line no-await-in-loop
      if (why === undefined) fit.push({ id: computer.id, name: computer.name, share: await slots.taskShare(computer.id) });
      else passedOver[computer.name] = why;
    }
    const [chosen, ...others] = fit.toSorted(
      (a, b) => failedAt(a.id) - failedAt(b.id) || a.share - b.share || Number(b.id === ownId) - Number(a.id === ownId) || a.name.localeCompare(b.name),
    );
    // With none, it waits at home, and people are told what for; or where it can be written, when that is not at home.
    if (chosen === undefined) {
      if (cannot(home) === undefined) return atHome;
      const elsewhere = [...computers.values()].find(({ name }) => PASSING.has(passedOver[name] ?? "unknown"));
      const outdated = [...computers.values()].find(({ id, name }) => passedOver[name] === "old_daemon" && startsAway(id) === false);
      return elsewhere !== undefined ? { runnerId: elsewhere.id } : outdated !== undefined ? on(outdated) : atHome;
    }
    for (const { id, name } of others) passedOver[name] = failedAt(id) > failedAt(chosen.id) ? "failed_there" : "no_less_busy";
    return { runnerId: chosen.id, passedOver };
  };
}

/** The agent as it decides where its Tasks may start, or undefined for a person or an agent that starts nowhere. */
export async function placedAgent(tx: DbTx, actorId: string, chosen: TaskModel | null) {
  const [agent] = await tx
    .select({ id: actors.id, kind: actors.kind, handle: actors.handle, runtime: actors.runtime, model: actors.model, effort: actors.effort, defaultRunnerId: actors.defaultRunnerId, claudeAccounts: actors.claudeAccounts })
    .from(actors)
    .where(eq(actors.id, actorId));
  return agent?.kind !== "agent" || agent.runtime === null || agent.defaultRunnerId === null ? undefined : { ...agent, ...chosen, chosen };
}

/**
 * The computers a Task may be written on, for what is chosen for it (tasks/chooseModel.ts): the one its Run is live on, or the
 * one with its worktree, unless that is idle, or the one its label names, or else its agent's own and those it may start on
 * instead; all of them while no agent has it. The Run that is live ends its turn there, whatever is chosen meanwhile, and
 * leaves its work there.
 */
export async function computersFor(
  tx: DbTx,
  task: { readonly id: string | undefined; readonly labels: Readonly<Record<string, string>> },
  agent: PlacedAgent | undefined,
): Promise<{ readonly computers: readonly Computer[]; readonly home: Computer | undefined }> {
  const computers = await computersIn(tx);
  const home = computers.get(agent?.defaultRunnerId ?? "");
  const facts = task.id === undefined ? undefined : (await factsOf(tx, [task.id])).get(task.id);
  const worktree = facts === undefined ? undefined : lastWorktree(facts);
  const liveOn = facts?.runs.find((each) => each.live && each.agentId === agent?.id)?.runnerId;
  const begunOn = computers.get(liveOn ?? (worktree === undefined || (agent !== undefined && isIdle(worktree, agent)) ? "" : worktree.runnerId));
  if (begunOn !== undefined) return { computers: [begunOn], home };
  const { [TASK_REPO_LABEL]: repo, [TASK_COMPUTER_LABEL]: named } = task.labels;
  const labelled = [...computers.values()].filter(({ name }) => name === named);
  if (labelled.length > 0 || home === undefined) return { computers: labelled.length > 0 ? labelled : [...computers.values()], home };
  const shares = (computer: Computer): boolean => repo !== undefined && isOpen(computer.config) && computer.repositories?.includes(repo) === true;
  return { computers: [home, ...(shares(home) ? [...computers.values()].filter((computer) => computer.id !== home.id && shares(computer)) : [])], home };
}

/**
 * Refuses to give a Task to an agent that could not go on with it where its worktree is, until somebody changes that. One that
 * only has to wait there takes it. By the model chosen for the Task, when one is: whether that is offered there is for
 * `refuseUnoffered` (tasks/chooseModel.ts) to say.
 */
export async function refuseOutOfReach(
  tx: DbTx,
  task: { readonly id: string; readonly taskNumber: number; readonly assigneeId: string | null; readonly labels: Readonly<Record<string, string>> },
  takerId: string,
  chosen: TaskModel | null = null,
): Promise<void> {
  const taker = await placedAgent(tx, takerId, chosen);
  if (taker === undefined) return;
  const facts = (await factsOf(tx, [task.id])).get(task.id);
  const worktree = facts === undefined ? undefined : lastWorktree(facts);
  if (facts === undefined || worktree === undefined || worktree.runnerId === taker.defaultRunnerId) return;
  const computer = (await computersIn(tx)).get(worktree.runnerId);
  const obstacle = computer === undefined || isIdle(worktree, taker) ? undefined : obstacleTo(worktree, taker, computer, task.labels[TASK_REPO_LABEL]);
  // A daemon that is too old is upgraded: that is waited for.
  if (computer === undefined || obstacle === undefined || obstacle === "old_daemon") return;
  const ref = taskRef(task.taskNumber);
  const had = task.assigneeId === null ? undefined : await handleOf(tx, task.assigneeId);
  throw new TaskConflictError(
    `${ref} cannot go to @${taker.handle}: its worktree is on ${computer.name}, and ${computerObstacle(computer.name, obstacle)}. Nothing was changed. Ask an owner to change that, or have ${had === undefined ? "whoever worked on it" : `@${had}`} push its branch ${taskBranch(ref)} and make another Task that names the branch.`,
  );
}
