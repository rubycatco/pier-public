/**
 * Which computer a call of `pier exec` runs on: one that can run every model it names and has the repository, all of them
 * together (D-385 §7.2). What a computer has, and why a runtime cannot run there, is read as for a Task's next Run
 * (runs/placement.ts).
 *
 * The computer with the Task's worktree comes first, and is the only one when the worktree's last commit is what they are to
 * look at. After it comes the least busy. One that is neither the calling agent's own nor has that worktree is used only when
 * its owner opened it to others' Tasks. It waits for nothing: when no computer can begin now, the agent hears why not and
 * until when, and decides whether to wait or to call another model.
 */

import { basename } from "node:path";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  claudeAccountUnavailable,
  computerObstacle,
  EXEC_LIMITS,
  executorCalled,
  formatMinute,
  OWN_CLAUDE_ACCOUNT,
  type ClaudeAccountRef,
  type ExecNamedDto,
  type ExecNameDto,
  type ExecSourceDto,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { panelRuns, panels, runners, runs, taskWorkspaces } from "../db/schema.ts";
import { InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import type { ChoosingAgent } from "../runs/accountChoice.ts";
import { catalogOf, claudeAccountsOf, type WantedAccount } from "../runs/claudeAccounts.ts";
import { computersIn, runtimeObstacle, type Computer } from "../runs/placement.ts";
import { isOpen } from "../runs/runnerConfig.ts";
import { namesInGuide, type NamedThere } from "./guideExecutors.ts";
import { namedModels, type NamedModel } from "./names.ts";
import { whyNotFor, type Place } from "./origins.ts";

/** What the computer's owner lists for each runtime. */
export type Listed = Readonly<Record<string, readonly ExecSourceDto[]>>;

/** What of the connected daemons and their accounts decides where a call can run. */
export interface ExecEnvironment {
  readonly isRunnerOnline: (runnerId: string) => boolean;
  /** Not paused, not shutting down. */
  readonly acceptsWork: (runnerId: string) => boolean;
  readonly supportsExecs: (runnerId: string) => boolean;
  /**
   * What the owner lists there, as its daemon said on this very connection; undefined until it has. Never what was stored
   * of it (`runners.runtime_models`): that may be from before the owner took something off the list.
   */
  readonly listedOn: (runnerId: string) => Listed | undefined;
  /** The account a turn of such an agent would be on there, once what has to be read of its usage is read. */
  readonly accountOn: (runnerId: string, agent: ChoosingAgent) => Promise<WantedAccount | undefined>;
}

/** A Task's worktree, on one computer. */
interface Worktree {
  readonly runnerId: string;
  readonly repoPath: string;
  readonly path: string;
}

/** The code they are to look at, as far as it is known before a daemon looked. */
export interface WantedCode {
  readonly name: string;
  readonly worktrees: readonly Worktree[];
  /** The last commit of the Task's worktree, which may be nowhere else. */
  readonly fromWorktree: boolean;
}

export interface CallToPlace {
  /** The full names of the models. */
  readonly names: readonly string[];
  /** Those of them that were called by a name of the guide's. */
  readonly named?: ExecNamedDto | undefined;
  /** What the guide names there. */
  readonly there?: NamedThere | undefined;
  readonly caller: { readonly defaultRunnerId: string | null; readonly claudeAccounts: readonly ClaudeAccountRef[] | null };
  readonly from: Place;
  readonly code: WantedCode | undefined;
}

export interface ChosenModel extends NamedModel {
  readonly credentialKey: string;
  readonly account?: ClaudeAccountRef | undefined;
}

export interface Chosen {
  readonly computer: { readonly id: string; readonly name: string };
  readonly models: readonly ChosenModel[];
  readonly listed: Listed;
  /** Where the repository is there. */
  readonly repo?: { readonly name: string } | { readonly path: string } | undefined;
  readonly worktreePath?: string | undefined;
}

type Catalogs = Readonly<Record<string, RuntimeCatalogDto>>;

/** A computer with every model it offers, by full name. */
interface Offering {
  readonly computer: Computer;
  readonly named: ReadonlyMap<string, NamedModel>;
  /** The names each Claude account offers there. */
  readonly onAccount: ReadonlyMap<string, ReadonlySet<string>>;
}

/** What `--repo`, the Task's worktrees and its label say of the code; undefined when none says any. */
export async function wantedCode(
  db: DbPool,
  { task, repo, pinned }: {
    readonly task: { readonly id: string; readonly repo: string | undefined } | undefined;
    readonly repo: string | undefined;
    /** `--commit` or `--pr` names what to look at. */
    readonly pinned: boolean;
  },
): Promise<WantedCode | undefined> {
  const all =
    task === undefined
      ? []
      : await db
          .select({ runnerId: taskWorkspaces.runnerId, repoPath: taskWorkspaces.repoPath, path: taskWorkspaces.path })
          .from(taskWorkspaces)
          .where(and(eq(taskWorkspaces.taskId, task.id), isNull(taskWorkspaces.keptAt)));
  const wanted = repo === undefined ? undefined : basename(repo).toLowerCase();
  const worktrees = wanted === undefined ? all : all.filter(({ repoPath }) => basename(repoPath).toLowerCase() === wanted && (!repo!.startsWith("/") || repoPath === repo));
  const names = [...new Set(worktrees.map(({ repoPath }) => basename(repoPath)))];
  if (names.length > 1) throw new InvalidRequestError(`Nobody was called. The Task has worktrees of ${names.join(", ")}: name one with --repo.`);
  const name = names[0] ?? (repo === undefined ? task?.repo : basename(repo));
  if (name === undefined) {
    if (pinned) throw new InvalidRequestError("Nobody was called. Name the repository that commit or pull request is in with --repo.");
    return undefined;
  }
  return { name, worktrees, fromWorktree: worktrees.length > 0 && !pinned };
}

async function offeringsIn(db: DbPool): Promise<Offering[]> {
  const computers = await computersIn(db);
  const rows = await db.select({ id: runners.id, config: runners.config, catalogs: runners.runtimeModels }).from(runners);
  return rows.flatMap(({ id, config, catalogs }) => {
    const computer = computers.get(id);
    if (computer === undefined) return [];
    // Of Claude, what each account offers there: the computer's own sign-in, and those with a name.
    const on = claudeAccountsOf(config);
    const accounts = [...new Set([OWN_CLAUDE_ACCOUNT, ...Object.keys(on.accounts)])].map((account) => [account, namedModels("claude", catalogOf(account, on, catalogs))] as const);
    const others = Object.entries(catalogs ?? {}).filter(([runtime]) => runtime !== "claude").map(([runtime, catalog]) => namedModels(runtime, catalog));
    const named = new Map<string, NamedModel>();
    for (const offered of [...accounts.map(([, models]) => models), ...others]) for (const [name, model] of offered) if (!named.has(name)) named.set(name, model);
    return [{ computer, named, onAccount: new Map(accounts.map(([account, models]) => [account, new Set(models.keys())])) }];
  });
}

const canRunNow = (env: ExecEnvironment, { computer }: Offering, runtime: string): boolean =>
  env.isRunnerOnline(computer.id) && env.acceptsWork(computer.id) && env.supportsExecs(computer.id) && env.listedOn(computer.id) !== undefined && runtimeObstacle(computer, { runtime, model: null, claudeAccounts: null }) !== "runtime_off";

/** Every model that can be called now, with the computers it can run on, by name. */
export async function namesNow(db: DbPool, env: ExecEnvironment): Promise<ExecNameDto[]> {
  return namesOf(env, await offeringsIn(db));
}

/** The full names of all that computers offer, whether or not one can be called now. */
export async function modelsKnown(db: DbPool): Promise<ReadonlySet<string>> {
  return new Set((await offeringsIn(db)).flatMap(({ named }) => [...named.keys()]));
}

function namesOf(env: ExecEnvironment, offerings: readonly Offering[]): ExecNameDto[] {
  const names = new Map<string, { readonly runtime: string; readonly computers: string[] }>();
  for (const offering of offerings) {
    for (const { name, runtime } of offering.named.values()) {
      if (!canRunNow(env, offering, runtime)) continue;
      const known = names.get(name);
      if (known === undefined) names.set(name, { runtime, computers: [offering.computer.name] });
      else known.computers.push(offering.computer.name);
    }
  }
  return [...names].map(([name, { runtime, computers }]) => ({ name, runtime, computers: computers.toSorted() })).toSorted((a, b) => a.name.localeCompare(b.name));
}

/** How many of `pier exec` are at work on each computer. */
export async function execsAtWork(executor: DbPool | DbTx, runnerIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
  if (runnerIds.length === 0) return new Map();
  const rows = await executor
    .select({ runnerId: panelRuns.runnerId, count: sql<number>`count(*)::int` })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .where(and(eq(panels.kind, "exec"), eq(panelRuns.status, "running"), inArray(panelRuns.runnerId, [...runnerIds])))
    .groupBy(panelRuns.runnerId);
  return new Map(rows.flatMap((row) => (row.runnerId === null ? [] : [[row.runnerId, row.count]])));
}

/** Refused when the computer would have more at work than it may; undefined else. */
export const noRoom = (atWork: number, more: number): string | undefined =>
  atWork + more <= EXEC_LIMITS.perComputer ? undefined : `${atWork} ${atWork === 1 ? "executor is" : "executors are"} at work there, and it runs at most ${EXEC_LIMITS.perComputer} at once`;

/** The computer the call runs on; refused, computer by computer, when there is none. */
export async function chooseComputer(db: DbPool, env: ExecEnvironment, call: CallToPlace): Promise<Chosen> {
  const offerings = await offeringsIn(db);
  const callable = namesOf(env, offerings);
  const known = new Set(offerings.flatMap(({ named }) => [...named.keys()]));
  if (known.size === 0) {
    throw new RunnerUnavailableError("Nobody was called. No computer says that it can run executors (pier exec): its daemon has to be upgraded first (Computers page, or pier daemon upgrade there).");
  }
  for (const name of call.names) {
    if (known.has(name)) continue;
    const own = call.named?.executors.find(({ model }) => model === name)?.name;
    throw new InvalidRequestError(
      `Nobody was called. ${
        own === undefined
          ? `There is no model called ${name}. A model is named in full, with its effort where it has one. ${namesInGuide(call.there)}`
          : `${call.named?.guide.doc ?? "The guide"}, the channel's guide, says that ${own} is ${name}, and there is no model called that: change its line there.`
      } ${callable.length === 0 ? "None can be called now." : `Those that can be called now:\n${callable.map((each) => `- ${each.name}`).join("\n")}`}`,
    );
  }

  const [atWork, load] = [await execsAtWork(db, offerings.map(({ computer }) => computer.id)), await runsAtWork(db)];
  const home = offerings.find(({ computer }) => computer.id === call.caller.defaultRunnerId);
  const fit: (Chosen & { readonly here: boolean; readonly load: number })[] = [];
  const reasons: string[] = [];
  for (const offering of offerings) {
    const { computer } = offering;
    // oxlint-disable-next-line no-await-in-loop -- one after the other: an account's usage may have to be read.
    const found = whyNotThere(env, call, offering) ?? noRoom(atWork.get(computer.id) ?? 0, call.names.length) ?? (await modelsOn(env, call, offering, home));
    if (typeof found === "string") reasons.push(`- ${computer.name}: ${found}`);
    else fit.push({ ...placeOn(env, offering, call), models: found, here: hasWorktree(call, computer), load: (load.get(computer.id) ?? 0) + (atWork.get(computer.id) ?? 0) });
  }
  const [chosen] = fit.toSorted((a, b) => Number(b.here) - Number(a.here) || a.load - b.load || a.computer.name.localeCompare(b.computer.name));
  if (chosen === undefined) {
    throw new RunnerUnavailableError(`Nobody was called. No computer can run ${call.names.map((name) => executorCalled(name, call.named)).join(" and ")} on this now:\n${reasons.toSorted().join("\n")}`);
  }
  const { here: _here, load: _load, ...rest } = chosen;
  return rest;
}

/** Whether what was chosen still stands, right before the call is recorded: why not, or the accounts as they are now. */
export async function chosenStill(db: DbPool, env: ExecEnvironment, call: CallToPlace, computerId: string): Promise<readonly ChosenModel[] | string> {
  const offerings = await offeringsIn(db);
  const offering = offerings.find(({ computer }) => computer.id === computerId);
  if (offering === undefined) return "it was removed";
  return whyNotThere(env, call, offering) ?? modelsOn(env, call, offering, offerings.find(({ computer }) => computer.id === call.caller.defaultRunnerId));
}

const hasWorktree = ({ code }: CallToPlace, computer: Computer): boolean => code?.worktrees.some(({ runnerId }) => runnerId === computer.id) === true;

function placeOn(env: ExecEnvironment, { computer }: Offering, call: CallToPlace): Omit<Chosen, "models"> {
  const worktree = call.code?.worktrees.find(({ runnerId }) => runnerId === computer.id);
  return {
    computer: { id: computer.id, name: computer.name },
    listed: env.listedOn(computer.id) ?? {},
    ...(call.code === undefined ? {} : { repo: worktree === undefined ? { name: call.code.name } : { path: worktree.repoPath } }),
    ...(worktree !== undefined && call.code?.fromWorktree === true ? { worktreePath: worktree.path } : {}),
  };
}

/** What the owner lists, of all that a daemon says its runtimes offer. */
export const listedIn = (catalogs: Catalogs): Listed =>
  Object.fromEntries(Object.entries(catalogs).map(([runtime, catalog]) => [runtime, catalog.status === "ok" ? (catalog.exec?.sources ?? []) : []]));

/** What keeps the call from the computer whatever the accounts there; undefined when nothing does. */
function whyNotThere(env: ExecEnvironment, call: CallToPlace, { computer, named }: Offering): string | undefined {
  if (!env.isRunnerOnline(computer.id)) return "it is not connected";
  if (!env.acceptsWork(computer.id)) return "it is paused";
  if (!env.supportsExecs(computer.id)) return "its daemon is too old to run executors (pier exec)";
  const listed = env.listedOn(computer.id);
  if (listed === undefined) return "it has only just connected, and has yet to say what may run there: call again in a minute";
  if (computer.id !== call.caller.defaultRunnerId && !hasWorktree(call, computer) && !isOpen(computer.config)) return computerObstacle("it", "closed");
  for (const name of call.names) {
    const model = named.get(name);
    if (model === undefined) return `it does not offer ${name}`;
    if (runtimeObstacle(computer, { runtime: model.runtime, model: null, claudeAccounts: null }) === "runtime_off") return `the owner turned off ${model.runtime} there`;
    const kept = whyNotFor(model.runtime, call.from, listed[model.runtime] ?? []);
    if (kept !== undefined) return `${kept}, and the call is made from there`;
  }
  const { code } = call;
  if (code === undefined || hasWorktree(call, computer)) return undefined;
  if (code.fromWorktree) return "the Task's worktree is on another computer: --commit or --pr names what can be had anywhere";
  return computer.repositories?.includes(code.name) === true ? undefined : `the repository ${code.name} is not among those listed there`;
}

/** The models as they run there, each on its account; or why one cannot now. */
async function modelsOn(env: ExecEnvironment, call: CallToPlace, { computer, named, onAccount }: Offering, home: Offering | undefined): Promise<ChosenModel[] | string> {
  const models: ChosenModel[] = [];
  for (const name of call.names) {
    const model = named.get(name)!;
    // As an agent's own turn: its order of accounts, or else its computer's default, also on another computer.
    const byDefault = home === undefined || home.computer.id === computer.id ? undefined : claudeAccountsOf(home.computer.config).byDefault;
    const claudeAccounts = model.runtime !== "claude" ? null : (call.caller.claudeAccounts ?? (byDefault === undefined ? null : [byDefault]));
    // oxlint-disable-next-line no-await-in-loop -- what is read for one is known for the next.
    const account = await env.accountOn(computer.id, { runtime: model.runtime, model: model.model, claudeAccounts });
    if (account === undefined) return `${name} has no account there`;
    const its = account.account ?? OWN_CLAUDE_ACCOUNT;
    if (account.unavailable !== undefined) return claudeAccountUnavailable(its, account.unavailable);
    if (model.runtime === "claude" && onAccount.get(its)?.has(name) !== true) return `the account it would run on there does not offer ${name}`;
    if (account.limited !== undefined) {
      const until = account.limited.until;
      return `the account ${name} would run on has reached its limit${until === undefined ? "" : `, until ${formatMinute(until.toISOString())}`}`;
    }
    models.push({ ...model, credentialKey: account.key, ...(account.ref === undefined ? {} : { account: account.ref }) });
  }
  return models;
}

/** How many Runs and reviews each computer has at work, by which the least busy one is told. */
async function runsAtWork(db: DbPool): Promise<ReadonlyMap<string, number>> {
  const rows = await db
    .select({ runnerId: runs.runnerId, count: sql<number>`count(*)::int` })
    .from(runs)
    .where(inArray(runs.status, ACTIVE_RUN_STATUSES))
    .groupBy(runs.runnerId);
  return new Map(rows.map((row) => [row.runnerId, row.count]));
}
