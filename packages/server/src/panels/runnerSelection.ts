/**
 * Selects eligible connected runners for isolated `discuss` and heterogeneous `task review` panels (T-1229).
 *
 * A runner is eligible for `runtime` (`claude` or `codex`) only when:
 * 1. Its daemon is connected, unpaused, and advertised `PANEL_RUN_FEATURE` in `runner:ready`.
 * 2. Its latest `runner:models` report has `status === "ok"` and `isolated_panel === true` for `runtime`.
 * 3. `(runnerId, runtime)` is not currently waiting on `credential_limits`.
 *
 * `task review` strictly picks a runtime family heterogeneous to the Task assignee's runtime and never falls back to
 * same-family self-review or unverified non-isolated runtimes.
 */

import { basename } from "node:path";

import { asc, eq, inArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  ISOLATED_PANEL_RUNTIMES,
  type IsolatedPanelRuntime,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { credentialLimits, panelRuns, runners, runs } from "../db/schema.ts";
import { InvalidRequestError, RunnerUnavailableError } from "../errors.ts";
import { credentialKeyOf } from "../runs/credentialLimits.ts";

export type SelectedPanelSlot =
  | {
      readonly runtime: IsolatedPanelRuntime;
      readonly available: true;
      readonly runnerId: string;
      readonly runnerName: string;
      readonly defaultModel: string | null;
    }
  | {
      readonly runtime: IsolatedPanelRuntime;
      readonly available: false;
      readonly reason: string;
    };

export interface RunnerEnvironment {
  readonly isRunnerOnline: (runnerId: string) => boolean;
  readonly acceptsWork: (runnerId: string) => boolean;
  readonly supportsPanels: (runnerId: string) => boolean;
}

function defaultModelOf(catalog: Extract<RuntimeCatalogDto, { readonly status: "ok" }>): string | null {
  return catalog.models.find((m) => m.default === true)?.id ?? catalog.models[0]?.id ?? null;
}

export function heterogeneousRuntimesFor(assigneeRuntime: string | null): readonly IsolatedPanelRuntime[] {
  if (assigneeRuntime === "claude") return ["codex"];
  if (assigneeRuntime === "codex") return ["claude"];
  return ["codex", "claude"];
}

export async function inspectPanelRuntimes(
  executor: DbPool | DbTx,
  env: RunnerEnvironment,
  now: Date,
): Promise<ReadonlyMap<IsolatedPanelRuntime, SelectedPanelSlot>> {
  const allRunners = await executor
    .select({
      id: runners.id,
      name: runners.name,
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
  const activeLimits = await executor
    .select({
      key: credentialLimits.credentialKey,
      until: credentialLimits.limitedUntil,
      failure: credentialLimits.failure,
    })
    .from(credentialLimits)
    .where(sql`${credentialLimits.limitedUntil} > ${now.toISOString()}::timestamptz`);

  const loadByRunner = new Map<string, number>();
  for (const row of activeRunCounts) loadByRunner.set(row.runnerId, (loadByRunner.get(row.runnerId) ?? 0) + row.count);
  for (const row of activePanelCounts) {
    if (row.runnerId !== null) loadByRunner.set(row.runnerId, (loadByRunner.get(row.runnerId) ?? 0) + row.count);
  }
  const limitByKey = new Map(activeLimits.map((row) => [row.key, row]));

  const results = new Map<IsolatedPanelRuntime, SelectedPanelSlot>();
  for (const runtime of ISOLATED_PANEL_RUNTIMES) {
    const candidates: { runnerId: string; runnerName: string; defaultModel: string | null; load: number }[] = [];
    const reasons: string[] = [];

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
      if (!env.supportsPanels(runner.id)) {
        reasons.push(`${runner.name} runs an older daemon without isolated panel support`);
        continue;
      }
      const catalog = runner.runtimeModels?.[runtime];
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
      const limit = limitByKey.get(credentialKeyOf(runner.id, runtime));
      if (limit !== undefined) {
        reasons.push(`${runtime} on ${runner.name} is waiting on a ${limit.failure.replaceAll("_", " ")} limit until ${limit.until.toISOString()}`);
        continue;
      }
      candidates.push({
        runnerId: runner.id,
        runnerName: runner.name,
        defaultModel: defaultModelOf(catalog),
        load: loadByRunner.get(runner.id) ?? 0,
      });
    }

    if (candidates.length > 0) {
      const chosen = candidates.toSorted((a, b) => a.load - b.load || a.runnerName.localeCompare(b.runnerName))[0]!;
      results.set(runtime, {
        runtime,
        available: true,
        runnerId: chosen.runnerId,
        runnerName: chosen.runnerName,
        defaultModel: chosen.defaultModel,
      });
    } else {
      results.set(runtime, {
        runtime,
        available: false,
        reason: reasons.join("; ") || `${runtime} is unavailable.`,
      });
    }
  }

  return results;
}

export async function selectDiscussSlots(
  executor: DbPool | DbTx,
  env: RunnerEnvironment,
  now: Date,
): Promise<readonly [SelectedPanelSlot, SelectedPanelSlot]> {
  const inspected = await inspectPanelRuntimes(executor, env, now);
  const claude = inspected.get("claude")!;
  const codex = inspected.get("codex")!;
  if (!claude.available && !codex.available) {
    throw new RunnerUnavailableError(
      `No isolated panel runtime is available now (claude: ${claude.reason}; codex: ${codex.reason}).`,
    );
  }
  return [claude, codex];
}

export async function selectHeterogeneousReviewSlot(
  executor: DbPool | DbTx,
  env: RunnerEnvironment,
  assigneeRuntime: string | null,
  now: Date,
): Promise<Extract<SelectedPanelSlot, { readonly available: true }>> {
  const inspected = await inspectPanelRuntimes(executor, env, now);
  const allowed = heterogeneousRuntimesFor(assigneeRuntime);
  const reasons: string[] = [];
  for (const runtime of allowed) {
    const slot = inspected.get(runtime)!;
    if (slot.available) return slot;
    reasons.push(`${runtime}: ${slot.reason}`);
  }
  const familyNote =
    assigneeRuntime === "claude" || assigneeRuntime === "codex"
      ? ` (heterogeneous to ${assigneeRuntime}; Pier does not fall back to same-family self-review)`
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
