/**
 * A machine's settings in `runners.config`, which the owner sets in Settings through `PATCH /api/runners/:id`
 * (docs/DESIGN.md §4.2 item 3).
 *
 * Concurrency admission belongs to the server; the daemon holds no semaphore. For each runtime on a machine the
 * server counts the Runs at work (`starting` or `running`; an `idle` Run uses no slot) and allows 1 slot reserved for
 * non-Task Runs plus N for Task Runs, where N is `task_slots`, default 4 (`DEFAULT_TASK_SLOTS`). A Task that finds no
 * free slot stays `ready` until the reconciliation loop reschedules it (orchestrator.ts, §4.5).
 *
 * `idle_stop_minutes` (T-494) overrides the machine's default idle timer: whole minutes from 0 to 10080, 0 disables
 * the timer, and sending null removes the key. A daemon reports its own `default_idle_stop_minutes` on each
 * `runner:ready`, and only a daemon that reports it gets the override on `run:start`; older daemons use their local
 * defaults. Existing Runs keep their timers (packages/daemon/src/runs/runSupervisor.ts).
 *
 * `claude_default_account` is the Claude account of agents that have none of their own, checked when it is set against
 * those the daemon reports (claudeAccounts.ts, which keeps that report beside it).
 *
 * `open` lets Tasks of agents whose own computer is another start there (placement.ts, T-2503). A computer is closed until
 * the owner opens it, and one closed again gets no such new Task: those begun there go on there.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { AT_WORK_RUN_STATUSES, DEFAULT_TASK_SLOTS, MAX_IDLE_STOP_MINUTES, type UpdateRunnerBody } from "@pier/shared/protocol";

import { InvalidRequestError, RunnerNotFoundError } from "../errors.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, runners, runs } from "../db/schema.ts";
import { checkAccountOn } from "./claudeAccounts.ts";
import { runtimeOfRun } from "./liveRun.ts";

/** What the owner set, without what the daemon reported of its Claude accounts (claudeAccounts.ts): their lists of models are too much to read for each Run. */
export const ownSettings = sql<Record<string, unknown>>`${runners.config} - 'claude_accounts'`;

/** Machine policy is independent of the catalog. Reconnecting and reporting models never reset it. */
export function disabledRuntimesOf(config: Readonly<Record<string, unknown>> | undefined): string[] {
  const list = config?.disabled_runtimes;
  return Array.isArray(list) ? list.filter((value): value is string => typeof value === "string") : [];
}

/** Serialize changes to independent switches and preserve all other settings, including unknown ones. */
export async function runnerSettings(tx: DbTx, runnerId: string, options: UpdateRunnerBody) {
  const { task_slots, idle_stop_minutes, runtime_change: change, claude_default_account: account, open } = options;
  const base = idle_stop_minutes === null ? sql`${runners.config} - 'idle_stop_minutes'` : runners.config;
  let disabled: string[] | undefined;
  if (change !== undefined) {
    const [row] = await tx.select({ config: runners.config }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
    if (row === undefined) throw new RunnerNotFoundError("No such computer.");
    disabled = disabledRuntimesOf(row.config).filter((runtime) => runtime !== change.runtime);
    if (!change.enabled) disabled.push(change.runtime);
  }
  if (account != null) await checkAccountOn(tx, runnerId, account);
  const patch = JSON.stringify({ task_slots, idle_stop_minutes: idle_stop_minutes ?? undefined, disabled_runtimes: disabled, claude_default_account: account, open });
  return sql`(${base}) || ${patch}::jsonb`;
}

/** Check the confirmation against current assignments before committing. Never turn off a newly occupied runtime silently. */
export async function runnerAgents(tx: DbTx, runnerId: string, change: UpdateRunnerBody["runtime_change"]) {
  const agents = await tx
    .select({ handle: actors.handle, runtime: actors.runtime, archivedAt: actors.archivedAt })
    .from(actors)
    .where(and(eq(actors.kind, "agent"), eq(actors.defaultRunnerId, runnerId)))
    .orderBy(actors.handle);
  if (change?.enabled === false) {
    const expected = new Set(change.agents);
    const current = agents.filter((agent) => agent.runtime === change.runtime && agent.archivedAt === null);
    if (expected.size !== current.length || current.some((agent) => !expected.has(agent.handle))) {
      throw new InvalidRequestError("The agents on this runtime changed. Check the updated list and try again.");
    }
  }
  return agents.map((agent) => agent.handle);
}

export function idleStopOfConfig(config: Readonly<Record<string, unknown>> | undefined): number | null {
  const value = config?.idle_stop_minutes;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_IDLE_STOP_MINUTES ? value : null;
}

/** Whether the owner opened the computer to Tasks of agents whose own is another. */
export const isOpen = (config: Readonly<Record<string, unknown>> | null | undefined): boolean => config?.open === true;

/** Reads `task_slots` from `runners.config`, falling back when unset or invalid. */
export function taskSlotsOfConfig(
  runnerConfig: Readonly<Record<string, unknown>> | null | undefined,
  fallback = DEFAULT_TASK_SLOTS,
): number {
  const configured = runnerConfig?.task_slots;
  return typeof configured === "number" && Number.isInteger(configured) && configured >= 0 ? configured : fallback;
}

/**
 * How many Runs may be at work at once, per runtime on a machine: they share
 * one login and its rate limits. A Run waiting between turns uses none of it.
 * What every machine has at work is read once, when first asked for; `take` keeps it current from then on.
 */
export function slotCounter(db: DbPool, defaultTaskSlots: number) {
  type Counts = { all: number; forTasks: number };
  type Machine = { taskSlots: number; idleStopMinutes: number | null; byRuntime: Map<string | null, Counts> };
  const machines = new Map<string, Machine>();
  let snapshot: ReturnType<typeof atWorkByMachine> | undefined;
  const machineOf = async (runnerId: string): Promise<Machine> => {
    const known = machines.get(runnerId);
    if (known !== undefined) return known;

    snapshot ??= atWorkByMachine(db);
    const rows = (await snapshot).filter((row) => row.runnerId === runnerId);
    const config = rows[0]?.config;
    const machine = {
      taskSlots: taskSlotsOfConfig(config, defaultTaskSlots),
      idleStopMinutes: idleStopOfConfig(config),
      byRuntime: new Map(rows.map(({ runtime, all, forTasks }) => [runtime, { all, forTasks }])),
    };
    machines.set(runnerId, machine);
    return machine;
  };
  return {
    /** Only Runs on the requested runtime compete for its slots. */
    async full(runnerId: string, runtime: string, forTask: boolean): Promise<"no_slot" | "no_task_slot" | undefined> {
      const { byRuntime, taskSlots } = await machineOf(runnerId);
      const used = byRuntime.get(runtime);
      if ((used?.all ?? 0) >= 1 + taskSlots) return "no_slot";
      if (forTask && (used?.forTasks ?? 0) >= taskSlots) return "no_task_slot";
      return undefined;
    },
    /** All runtimes share the computer. Their combined Task count can exceed the per-runtime limit. */
    async taskShare(runnerId: string): Promise<number> {
      const { byRuntime, taskSlots } = await machineOf(runnerId);
      let tasks = 0;
      for (const used of byRuntime.values()) tasks += used.forTasks;
      return taskSlots === 0 ? 1 : tasks / taskSlots;
    },
    /** Reserve one slot and return the idle policy read with its capacity for this pass. */
    take(runnerId: string, runtime: string, forTask: boolean): number | null {
      const machine = machines.get(runnerId);
      if (machine === undefined) return null;
      const used = machine.byRuntime.get(runtime) ?? { all: 0, forTasks: 0 };
      used.all += 1;
      if (forTask) used.forTasks += 1;
      machine.byRuntime.set(runtime, used);
      return machine.idleStopMinutes;
    },
  };
}

/** Each machine's settings with how many Runs of a runtime are at work there: a row per runtime, and one without any when none is. */
function atWorkByMachine(db: DbPool) {
  return db
    .select({
      runnerId: runners.id,
      config: ownSettings,
      runtime: runtimeOfRun,
      all: sql<number>`count(${runs.id})::int`,
      forTasks: sql<number>`count(${runs.taskId})::int`,
    })
    .from(runners)
    .leftJoin(runs, and(eq(runs.runnerId, runners.id), inArray(runs.status, AT_WORK_RUN_STATUSES)))
    .leftJoin(actors, eq(actors.id, runs.agentId))
    .groupBy(runners.id, runtimeOfRun)
    .execute();
}
