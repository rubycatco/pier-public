/**
 * Selects eligible connected runners for isolated heterogeneous `task review` panels (T-1229).
 *
 * A runner is eligible for `runtime` (`claude` or `codex`) only when:
 * 1. Its daemon is connected, unpaused, and advertised `PANEL_RUN_FEATURE` in `runner:ready`.
 * 2. Its latest `runner:models` report has `status === "ok"` and `isolated_panel === true` for `runtime`.
 * 3. The account it would run on is not currently waiting on `credential_limits`.
 *
 * A Claude review runs on the account of the Task's assignee, whatever runtime the assignee has: its own, else the default
 * of its own computer (runs/claudeAccounts.ts). Only a runner with that very account is eligible then, and what the
 * account offers counts, not what the runner's own sign-in does. With neither set, it is the runner's own sign-in.
 * Of an order of accounts it is the first with included usage left, by the model the review runs, as for a turn of the
 * assignee's (runs/accountOrder.ts, T-2322), and only then the least busy of the runners that have it. Their usage is read
 * before the review is admitted (`readForReview`), never in the transaction that admits it, which judges by it once more.
 *
 * `task review` strictly picks a runtime family heterogeneous to the one the Task was last written with, which may be chosen
 * for the Task (tasks/taskModel.ts) and not its assignee's own, and never falls back to same-family self-review or unverified non-isolated runtimes.
 */

import { basename } from "node:path";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  claudeAccountUnavailable,
  OWN_CLAUDE_ACCOUNT,
  REVIEW_PANEL_RUNTIMES,
  type ClaudeAccountObstacle,
  type ClaudeAccountRef,
  type ReviewPanelRuntime,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { actors, panelRuns, runners, runs, tasks } from "../db/schema.ts";
import { InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import { runtimeOfRun, turnBeganInRun } from "../runs/liveRun.ts";
import { disabledRuntimesOf } from "../runs/runnerConfig.ts";
import { accountInKey, catalogOf, claudeAccountsOf, defaultModelOf, hasNamedAccounts, wantedAccount, type ClaudeAccountsOfRunner } from "../runs/claudeAccounts.ts";
import { standingsOf } from "../runs/accountOrder.ts";
import type { AccountUsages } from "../runs/accountUsage.ts";
import { credentialKeyOf, limitedCredentials } from "../runs/credentialLimits.ts";

export type SelectedPanelSlot =
  | {
      readonly runtime: ReviewPanelRuntime;
      readonly available: true;
      readonly runnerId: string;
      readonly runnerName: string;
      readonly defaultModel: string | null;
      /** The account it runs on, and what the daemon is told of it if someone chose it. */
      readonly credentialKey: string;
      readonly account?: ClaudeAccountRef | undefined;
      /** Its account, when what is known of that is no longer recent: it is read again while the review begins. */
      readonly toRead?: readonly AccountToRead[];
    }
  | {
      readonly runtime: ReviewPanelRuntime;
      readonly available: false;
      readonly reason: string;
      /** Whose usage is to be read before it can be told, on which runners. */
      readonly toRead?: readonly AccountToRead[];
    };

interface AccountToRead {
  readonly runnerId: string;
  readonly account: ClaudeAccountRef;
}

export interface RunnerEnvironment {
  readonly isRunnerOnline: (runnerId: string) => boolean;
  readonly acceptsWork: (runnerId: string) => boolean;
  readonly supportsPanels: (runnerId: string) => boolean;
  /** Its daemon can be told which Claude account to use. */
  readonly knowsClaudeAccounts: (runnerId: string) => boolean;
  readonly accountUsage: AccountUsages;
}

/** What of a Task and its assignee decides what its reviews run on. */
export interface ReviewAssignee {
  /** What the Task was last written with. */
  readonly runtime: string | null;
  readonly runnerId: string | null;
  readonly claudeAccounts: readonly ClaudeAccountRef[] | null;
}

const reviewAssigneeColumns = { runnerId: actors.defaultRunnerId, claudeAccounts: actors.claudeAccounts } as const;

/** The runtime of the Task's latest Run in which a turn began: one that is about to start, or could not, wrote nothing. Before the first, what the Task is to be written with. */
async function lastWrittenWith(executor: DbPool | DbTx, taskId: string): Promise<string | null> {
  const [last] = await executor
    .select({ runtime: runtimeOfRun })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(and(eq(runs.taskId, taskId), turnBeganInRun))
    .orderBy(desc(runs.startedAt))
    .limit(1);
  if (last !== undefined) return last.runtime;
  const [task] = await executor
    .select({ runtime: sql<string | null>`coalesce(${tasks.runtime}, ${actors.runtime})` })
    .from(tasks)
    .leftJoin(actors, eq(actors.id, tasks.assigneeId))
    .where(eq(tasks.id, taskId));
  return task?.runtime ?? null;
}

/** The Task's assignee as a review of it goes by; undefined while nobody has it. Nothing is held. */
export async function reviewAssigneeOf(db: DbPool, taskId: string): Promise<ReviewAssignee | undefined> {
  const [assignee] = await db.select(reviewAssigneeColumns).from(tasks).innerJoin(actors, eq(actors.id, tasks.assigneeId)).where(eq(tasks.id, taskId));
  return assignee === undefined ? undefined : { ...assignee, runtime: await lastWrittenWith(db, taskId) };
}

/**
 * A Task's assignee as a review of it is admitted. What decides who pays, the assignee's own choice or else its computer's
 * default, stays as read until the transaction ends: the owner's change to it comes before the review or after it.
 * Taken after the Task and the caller's Run, in the order every change to a Task locks (actors/agentArchive.ts).
 */
export async function holdReviewAssignee(tx: DbTx, assigneeId: string, taskId: string) {
  const [assignee] = await tx
    .select({ id: actors.id, kind: actors.kind, archivedAt: actors.archivedAt, ...reviewAssigneeColumns })
    .from(actors)
    .where(eq(actors.id, assigneeId))
    .for("share");
  if (assignee?.claudeAccounts === null && assignee.runnerId !== null) {
    await tx.select({ id: runners.id }).from(runners).where(eq(runners.id, assignee.runnerId)).for("share");
  }
  return assignee === undefined ? undefined : { ...assignee, runtime: await lastWrittenWith(tx, taskId) };
}

export function heterogeneousRuntimesFor(writtenWith: string | null): readonly ReviewPanelRuntime[] {
  if (writtenWith === "claude") return ["codex"];
  if (writtenWith === "codex") return ["claude"];
  return ["codex", "claude"];
}

/** Why a runner cannot run a review on `account`. Of its own sign-in alone nothing is reported: only the assignee's computer is taken to have it. */
function whyNotOn(account: ClaudeAccountRef, runnerId: string, on: ClaudeAccountsOfRunner, env: RunnerEnvironment, isAssignees: boolean): ClaudeAccountObstacle | undefined {
  const { unavailable } = wantedAccount(runnerId, "claude", [account], on, env.knowsClaudeAccounts(runnerId));
  return unavailable ?? (account.name === OWN_CLAUDE_ACCOUNT && !hasNamedAccounts(on) && !isAssignees ? "unknown" : undefined);
}

async function inspectPanelRuntimes(
  executor: DbPool | DbTx,
  env: RunnerEnvironment,
  assignee: ReviewAssignee | undefined,
  now: Date,
): Promise<ReadonlyMap<ReviewPanelRuntime, SelectedPanelSlot>> {
  const allRunners = await executor
    .select({
      id: runners.id,
      name: runners.name,
      config: runners.config,
      runtimeModels: runners.runtimeModels,
    })
    .from(runners)
    .orderBy(asc(runners.name));

  const activeRunCounts = await executor
    .select({ runnerId: runs.runnerId, count: sql<number>`count(*)::int` })
    .from(runs)
    .where(inArray(runs.status, ACTIVE_RUN_STATUSES))
    .groupBy(runs.runnerId);
  const activePanelCounts = await executor
    .select({ runnerId: panelRuns.runnerId, count: sql<number>`count(*)::int` })
    .from(panelRuns)
    .where(eq(panelRuns.status, "running"))
    .groupBy(panelRuns.runnerId);
  const limits = await limitedCredentials(executor, now);

  const loadByRunner = new Map<string, number>();
  for (const row of activeRunCounts) loadByRunner.set(row.runnerId, (loadByRunner.get(row.runnerId) ?? 0) + row.count);
  for (const row of activePanelCounts) {
    if (row.runnerId !== null) loadByRunner.set(row.runnerId, (loadByRunner.get(row.runnerId) ?? 0) + row.count);
  }
  const theirs = claudeAccountsOf(allRunners.find((runner) => runner.id === assignee?.runnerId)?.config);
  const order = assignee?.claudeAccounts ?? undefined;

  const results = new Map<ReviewPanelRuntime, SelectedPanelSlot>();
  for (const runtime of REVIEW_PANEL_RUNTIMES) {
    if (runtime !== "claude" || order === undefined) {
      results.set(runtime, inspect(runtime, runtime === "claude" && assignee !== undefined ? theirs.byDefault : undefined).slot);
      continue;
    }
    const reasons: string[] = [];
    let found: SelectedPanelSlot | undefined;
    for (const account of order) {
      const { slot, waits } = inspect(runtime, account);
      if (slot.available || waits) found = slot;
      else reasons.push(slot.reason);
      if (found !== undefined) break;
    }
    results.set(runtime, found ?? { runtime, available: false, reason: reasons.join("; ") });
  }
  return results;

  /** Who could run it on `account`, or on its own sign-in. `waits`: not now, but no reason to go to the next account in an order. */
  function inspect(runtime: ReviewPanelRuntime, account: ClaudeAccountRef | undefined): { readonly slot: SelectedPanelSlot; readonly waits: boolean } {
    const candidates: { runnerId: string; runnerName: string; defaultModel: string | null; credentialKey: string; load: number; toRead?: readonly AccountToRead[] }[] = [];
    const reasons: string[] = [];
    const toRead: AccountToRead[] = [];
    let heldBack = false;

    if (allRunners.length === 0) {
      reasons.push("no runner is paired with this workspace");
    }

    for (const runner of allRunners) {
      if (!env.isRunnerOnline(runner.id)) {
        reasons.push(`${runner.name} is offline`);
        continue;
      }
      if (!env.acceptsWork(runner.id)) {
        reasons.push(`${runner.name} is paused`);
        continue;
      }
      if (disabledRuntimesOf(runner.config).includes(runtime)) {
        reasons.push(`${runtime} is turned off on ${runner.name}`);
        continue;
      }
      if (!env.supportsPanels(runner.id)) {
        reasons.push(`${runner.name} runs an older daemon without isolated panel support`);
        continue;
      }
      const on = claudeAccountsOf(runner.config);
      const obstacle = account === undefined ? undefined : whyNotOn(account, runner.id, on, env, runner.id === assignee?.runnerId);
      if (account !== undefined && obstacle !== undefined) {
        reasons.push(`${claudeAccountUnavailable(account.name, obstacle)} (${runner.name})`);
        continue;
      }
      const catalog = account === undefined ? runner.runtimeModels?.[runtime] : catalogOf(account.name, on, runner.runtimeModels);
      if (catalog === undefined) {
        reasons.push(`${runner.name} has not reported its ${runtime} models yet`);
        continue;
      }
      if (catalog.status === "unavailable") {
        reasons.push(`${runtime} on ${runner.name}: ${catalog.reason}`);
        continue;
      }
      if (catalog.isolated_panel !== true) {
        reasons.push(
          `${runtime} on ${runner.name}: ${catalog.isolated_panel_reason ?? "isolated zero-tool execution is not supported by this version"}`,
        );
        continue;
      }
      const credentialKey = credentialKeyOf(runner.id, runtime, accountInKey(account?.name));
      const facts = { runnerId: runner.id, on, daemonKnows: true, limits, usageOf: (its: ClaudeAccountRef) => env.accountUsage.of(runner.id, its, on), modelOf: () => defaultModelOf(catalog), now };
      const standing = account === undefined || order === undefined ? undefined : standingsOf([account], facts)[0]?.standing;
      const limit = limits.get(credentialKey);
      if (limit !== undefined) {
        reasons.push(`${runtime} on ${runner.name} is waiting on a ${limit.failure.replaceAll("_", " ")} limit until ${limit.until.toISOString()}`);
        // Not one of an order that is used up besides: the next is used at once.
        heldBack ||= limit.failure === "rate_limited" && standing?.kind !== "used_up";
        continue;
      }
      if (account !== undefined && order !== undefined) {
        if (standing?.kind === "to_read") toRead.push({ runnerId: runner.id, account });
        if (standing?.kind !== "usable") {
          const until = standing !== undefined && "until" in standing && standing.until !== undefined ? ` until ${standing.until.toISOString()}` : "";
          reasons.push(standing?.kind === "used_up" ? `the Claude account "${account.name}" on ${runner.name} is as good as used up${until}` : `${claudeAccountUnavailable(account.name, "usage_unread")} (${runner.name})`);
          continue;
        }
      }
      candidates.push({
        runnerId: runner.id,
        runnerName: runner.name,
        defaultModel: defaultModelOf(catalog),
        credentialKey,
        load: loadByRunner.get(runner.id) ?? 0,
        ...(account !== undefined && standing?.kind === "usable" && standing.old === true ? { toRead: [{ runnerId: runner.id, account }] } : {}),
      });
    }

    if (candidates.length > 0) {
      const { load: _load, ...chosen } = candidates.toSorted((a, b) => a.load - b.load || a.runnerName.localeCompare(b.runnerName))[0]!;
      return { slot: { runtime, available: true, ...chosen, ...(account === undefined ? {} : { account }) }, waits: false };
    }
    const reason = reasons.join("; ") || `${runtime} is unavailable.`;
    return { slot: { runtime, available: false, reason, ...(toRead.length === 0 ? {} : { toRead }) }, waits: heldBack || toRead.length > 0 };
  }
}

/**
 * Reads the usage of the accounts in the order of the Task's assignee as far as a review needs it: from the first, until one
 * has some left, and does not wait for one that is far from used up by an earlier reading. Outside any transaction: a read
 * starts Claude Code on a computer, and takes seconds. Right before the review is admitted, as it does not count for long.
 */
export async function readForReview(db: DbPool, env: RunnerEnvironment, taskId: string, now: () => Date): Promise<void> {
  const assignee = await reviewAssigneeOf(db, taskId);
  const order = assignee?.claudeAccounts ?? [];
  const allowed = heterogeneousRuntimesFor(assignee?.runtime ?? null);
  if (!allowed.includes("claude")) return;
  // An account takes at most two rounds: one that finds what the database kept, and one that reads it.
  for (let round = 0; round < 2 * order.length; round += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the next account only when this one is used up.
    const slots = await inspectPanelRuntimes(db, env, assignee, now());
    const slot = slots.get("claude");
    // Nor is any read when another runtime can review, which is then taken.
    if (slot?.toRead === undefined || (allowed.find((runtime) => slots.get(runtime)?.available === true) ?? "claude") !== "claude") return;
    const reads = Promise.all(slot.toRead.map(({ runnerId, account }) => env.accountUsage.read(runnerId, account)));
    if (slot.available) return;
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await reads;
  }
}

export async function selectHeterogeneousReviewSlot(
  executor: DbPool | DbTx,
  env: RunnerEnvironment,
  assignee: ReviewAssignee | undefined,
  now: Date,
): Promise<Extract<SelectedPanelSlot, { readonly available: true }>> {
  const inspected = await inspectPanelRuntimes(executor, env, assignee, now);
  const writtenWith = assignee?.runtime ?? null;
  const allowed = heterogeneousRuntimesFor(writtenWith);
  const reasons: string[] = [];
  for (const runtime of allowed) {
    const slot = inspected.get(runtime)!;
    if (slot.available) return slot;
    reasons.push(`${runtime}: ${slot.reason}`);
  }
  const familyNote =
    writtenWith === "claude" || writtenWith === "codex"
      ? ` (heterogeneous to ${writtenWith}; Pier does not fall back to same-family self-review)`
      : "";
  throw new RunnerUnavailableError(`No heterogeneous isolated review runtime is available${familyNote}: ${reasons.join("; ")}.`);
}

/** Orders candidate Task workspaces for a GitHub PR (`owner/name`), trying basename matches first before remaining clones. */
export function orderCandidateWorkspacesForPr<T extends { readonly repoPath: string }>(
  workspaces: readonly T[],
  prRepoLower: string,
): T[] {
  const tail = prRepoLower.split("/").at(-1) ?? prRepoLower;
  const exact: T[] = [];
  const rest: T[] = [];
  for (const ws of workspaces) {
    if (basename(ws.repoPath).toLowerCase() === tail) exact.push(ws);
    else rest.push(ws);
  }
  return [...exact, ...rest];
}

/** Checks whether a daemon-resolved `repo_key` belongs to the GitHub PR's `owner/name`. */
export function repoKeyMatchesPr(materialRepoKey: string, prRepoLower: string): boolean {
  const key = materialRepoKey.toLowerCase();
  if (key === prRepoLower) return true;
  return !key.includes("/") && key === (prRepoLower.split("/").at(-1) ?? prRepoLower);
}

/** Selects the target workspace for a manual `pier task review` request (`--repo` or single-repo default). */
export function chooseManualReviewWorkspace<T extends { readonly repoPath: string }>(
  workspaces: readonly T[],
  ref: string,
  repoArg: string | undefined,
): T {
  if (workspaces.length === 0) {
    throw new InvalidRequestError(
      `${ref} has no git workspace yet. Run "pier task workspace <repo>" and commit your changes, or pass "--plan ${ref}:<seq>" / "--plan D-<n>" to review a plan.`,
    );
  }
  if (repoArg !== undefined) {
    const needle = repoArg.trim().toLowerCase();
    const matches = workspaces.filter(
      (ws) =>
        ws.repoPath.toLowerCase() === needle ||
        basename(ws.repoPath).toLowerCase() === needle ||
        ws.repoPath.toLowerCase().endsWith(`/${needle}`),
    );
    if (matches.length === 0) {
      const known = [...new Set(workspaces.map((ws) => basename(ws.repoPath)))].join(", ");
      throw new InvalidRequestError(`${ref} has no workspace matching "${repoArg}" (known repositories: ${known}).`);
    }
    if (matches.length > 1) {
      throw new InvalidRequestError(
        `"${repoArg}" matches multiple workspaces of ${ref}; pass the full repository path to --repo.`,
      );
    }
    return matches[0]!;
  }
  const uniqueRepoPaths = [...new Set(workspaces.map((ws) => ws.repoPath))];
  if (uniqueRepoPaths.length > 1) {
    const names = uniqueRepoPaths.map((p) => basename(p)).join(", ");
    throw new InvalidRequestError(
      `${ref} has multiple git workspaces (${names}). Pass "--repo <name|path>" to choose one, or "--plan" to review a plan.`,
    );
  }
  return workspaces[0]!;
}
