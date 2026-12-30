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
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { AT_WORK_RUN_STATUSES, DEFAULT_TASK_SLOTS, MAX_IDLE_STOP_MINUTES, type UpdateRunnerBody } from "@pier/shared/protocol";

import { InvalidRequestError, RunnerNotFoundError } from "../errors.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, runners, runs } from "../db/schema.ts";
import { checkAccountOn } from "./claudeAccounts.ts";

/** What the owner set, without what the daemon reported of its Claude accounts (claudeAccounts.ts): their lists of models are too much to read for each Run. */
export const ownSettings = sql<Record<string, unknown>>`${runners.config} - 'claude_accounts'`;

/** Machine policy is independent of the catalog. Reconnecting and reporting models never reset it. */
export function disabledRuntimesOf(config: Readonly<Record<string, unknown>> | undefined): string[] {
  const list = config?.disabled_runtimes;
  return Array.isArray(list) ? list.filter((value): value is string => typeof value === "string") : [];
}

/** Serialize changes to independent switches and preserve all other settings, including unknown ones. */
export async function runnerSettings(tx: DbTx, runnerId: string, options: UpdateRunnerBody) {
  const { task_slots, idle_stop_minutes, runtime_change: change, claude_default_account: account } = options;
  const base = idle_stop_minutes === null ? sql`${runners.config} - 'idle_stop_minutes'` : runners.config;
  let disabled: string[] | undefined;
  if (change !== undefined) {
    const [row] = await tx.select({ config: runners.config }).from(runners).where(eq(runners.id, runnerId)).for("no key update");
    if (row === undefined) throw new RunnerNotFoundError("No such computer.");
    disabled = disabledRuntimesOf(row.config).filter((runtime) => runtime !== change.runtime);
    if (!change.enabled) disabled.push(change.runtime);
  }
  if (account != null) await checkAccountOn(tx, runnerId, account);
  const patch = JSON.stringify({ task_slots, idle_stop_minutes: idle_stop_minutes ?? undefined, disabled_runtimes: disabled, claude_default_account: account });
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

/** Reads `task_slots` from `runners.config`, falling back when unset or invalid. */
export function taskSlotsOfConfig(
  runnerConfig: Readonly<Record<string, unknown>> | null | undefined,
  fallback = DEFAULT_TASK_SLOTS,
): number {
  const configured = runnerConfig?.task_slots;
  return typeof configured === "number" && Number.isInteger(configured) && configured >= 0 ? configured : fallback;
}

const slotKey = (runnerId: string, runtime: string): string => `${runnerId} ${runtime}`;

/**
 * How many Runs may be at work at once, per runtime on a machine: they share
 * one login and its rate limits. A Run waiting between turns uses none of it.
 * What every machine has at work is read once, when first asked for; `take` keeps it current from then on.
 */
export function slotCounter(db: DbPool, defaultTaskSlots: number) {
  /** What is left per runtime on a machine: for any Run, and of that for Runs of Tasks. */
  type Capacity = { any: number; forTasks: number; idleStopMinutes: number | null };
  const left = new Map<string, Capacity>();
  let machines: ReturnType<typeof atWorkByMachine> | undefined;
  const freeOn = async (runnerId: string, runtime: string): Promise<Capacity> => {
    const known = left.get(slotKey(runnerId, runtime));
    if (known !== undefined) return known;

    machines ??= atWorkByMachine(db);
    const onMachine = (await machines).filter((row) => row.runnerId === runnerId);
    const config = onMachine[0]?.config;
    const atWork = onMachine.find((row) => row.runtime === runtime);
    const taskSlots = taskSlotsOfConfig(config, defaultTaskSlots);
    const free = {
      any: 1 + taskSlots - (atWork?.all ?? 0),
      forTasks: taskSlots - (atWork?.forTasks ?? 0),
      idleStopMinutes: idleStopOfConfig(config),
    };
    left.set(slotKey(runnerId, runtime), free);
    return free;
  };
  return {
    /** Which share is used up, if one is: all the machine has for the runtime, or what it has for Tasks. */
    async full(runnerId: string, runtime: string, forTask: boolean): Promise<"no_slot" | "no_task_slot" | undefined> {
      const free = await freeOn(runnerId, runtime);
      if (free.any <= 0) return "no_slot";
      if (forTask && free.forTasks <= 0) return "no_task_slot";
      return undefined;
    },
    /** Reserve one slot and return the idle policy read with its capacity for this pass. */
    take(runnerId: string, runtime: string, forTask: boolean): number | null {
      const free = left.get(slotKey(runnerId, runtime));
      if (free === undefined) return null;
      free.any -= 1;
      if (forTask) free.forTasks -= 1;
      return free.idleStopMinutes;
    },
  };
}

/** Each machine's settings with how many Runs of a runtime are at work there: a row per runtime, and one without any when none is. */
function atWorkByMachine(db: DbPool) {
  return db
    .select({
      runnerId: runners.id,
      config: ownSettings,
      runtime: actors.runtime,
      all: sql<number>`count(${runs.id})::int`,
      forTasks: sql<number>`count(${runs.taskId})::int`,
    })
    .from(runners)
    .leftJoin(runs, and(eq(runs.runnerId, runners.id), inArray(runs.status, AT_WORK_RUN_STATUSES)))
    .leftJoin(actors, eq(actors.id, runs.agentId))
    .groupBy(runners.id, actors.runtime)
    .execute();
}
