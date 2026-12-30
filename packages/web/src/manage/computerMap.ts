import { AGENT_RUNTIMES, isRunAtWork, type ManagedAgentDto, type QueuedWakeDto, type RunDto, type RunnerDto } from "@pier/shared/protocol";
import { runtimeName } from "../agents/agentDetails.ts";
import { wakeWaitLabel, type WaitsFor } from "../runs/activity.ts";
import { quotaKey, type AccountReading, type ComputerAttention } from "./computerSummary.ts";
import type { summarizeComputerSlotGroups } from "./manageView.ts";

/** One agent on the map: how many of its Runs are at work there, and what a conversation waiting for it there waits for. */
export interface MapAgent {
  readonly handle: string;
  readonly atWork: number;
  /** Why it is queued (a slot, the computer offline, a limit, a backoff), or null when nothing waits for it. */
  readonly waiting: string | null;
}

/** The agents of one runtime on one computer. */
export interface MapRuntime {
  /** `null` for agents with no runtime set. */
  readonly runtime: string | null;
  readonly label: string;
  readonly agents: readonly MapAgent[];
  readonly atWork: number;
}

export interface MapComputer {
  readonly runner: RunnerDto;
  readonly runtimes: readonly MapRuntime[];
  readonly assignedCount: number;
  readonly atWork: number;
}

export interface ComputerMap {
  readonly computers: readonly MapComputer[];
  /** Agents set to no computer this list knows: drawn after the computers so none goes missing. */
  readonly unplaced: readonly MapRuntime[];
}

export const runtimeLabel = (runtime: string | null): string =>
  runtime === null ? "No runtime" : runtime === "claude" ? "Claude" : runtimeName(runtime);

const runtimeRank = (runtime: string | null): number => (runtime === "claude" ? 0 : runtime === "codex" ? 1 : runtime === null ? 3 : 2);

function groupByRuntime(entries: Iterable<{ readonly runtime: string | null; readonly agent: MapAgent }>): MapRuntime[] {
  const groups = new Map<string | null, MapAgent[]>();
  for (const { runtime, agent } of entries) {
    const list = groups.get(runtime) ?? [];
    if (!list.some((known) => known.handle === agent.handle)) list.push(agent);
    groups.set(runtime, list);
  }
  return Array.from(groups, ([runtime, agents]) => ({
    runtime,
    label: runtimeLabel(runtime),
    // By name, not by activity: a map whose nodes jump around each time someone starts work is hard to read.
    agents: agents.toSorted((a, b) => a.handle.localeCompare(b.handle)),
    atWork: agents.reduce((sum, agent) => sum + agent.atWork, 0),
  })).toSorted((a, b) => runtimeRank(a.runtime) - runtimeRank(b.runtime) || a.label.localeCompare(b.label));
}

type Assignment = Pick<ManagedAgentDto, "handle" | "runtime" | "runner_id" | "runner_name" | "archived_at">;

/** A runner also lists archived agents. Count only the assignments the Agents filter will show. */
export function assignedAgents(runner: RunnerDto, agents: readonly Assignment[]) {
  return agents.filter((agent) => agent.archived_at == null &&
    (agent.runner_id == null ? agent.runner_name === runner.name : agent.runner_id === runner.id));
}

/**
 * Computers → runtimes → agents, from the lists Manage already holds. An agent sits under the computer it is set to
 * (by id, by name from an older server); one still at work on a computer it has since left is drawn there as well,
 * under the runtime of that Run, so the map never shows less work than the list. Archived agents are left out.
 */
export function buildComputerMap({
  runners,
  agents,
  runs,
  queued,
}: {
  readonly runners: readonly RunnerDto[];
  readonly agents: readonly Assignment[];
  readonly runs: readonly Pick<RunDto, "agent_handle" | "runner_id" | "runtime" | "status">[] | undefined;
  readonly queued: readonly (WaitsFor & Pick<QueuedWakeDto, "agent_handle" | "runner_id">)[];
}): ComputerMap {
  const live = agents.filter((agent) => agent.archived_at == null);
  const placedHandles = new Set<string>();

  const atWorkOn = (runnerId: string, handle: string) =>
    (runs ?? []).filter((run) => run.runner_id === runnerId && run.agent_handle === handle && isRunAtWork(run.status)).length;
  const waitingOn = (runnerId: string | null, handle: string) => {
    const wake = queued.find((one) => one.agent_handle === handle && (one.runner_id === runnerId || one.runner_id === null));
    return wake === undefined ? null : wakeWaitLabel(wake);
  };

  const computers = runners.map((runner): MapComputer => {
    const placed = assignedAgents(runner, live);
    for (const agent of placed) placedHandles.add(agent.handle);
    const entries = placed.map((agent) => ({
      runtime: agent.runtime,
      agent: { handle: agent.handle, atWork: atWorkOn(runner.id, agent.handle), waiting: waitingOn(runner.id, agent.handle) },
    }));
    for (const run of runs ?? []) {
      if (run.runner_id !== runner.id || !isRunAtWork(run.status) || placed.some((agent) => agent.handle === run.agent_handle)) continue;
      entries.push({ runtime: run.runtime, agent: { handle: run.agent_handle, atWork: atWorkOn(runner.id, run.agent_handle), waiting: null } });
    }
    const runtimes = groupByRuntime(entries);
    return {
      runner,
      runtimes,
      assignedCount: placed.length,
      atWork: runtimes.reduce((sum, group) => sum + group.atWork, 0),
    };
  });

  const unplaced = groupByRuntime(
    live
      .filter((agent) => !placedHandles.has(agent.handle))
      .map((agent) => ({ runtime: agent.runtime, agent: { handle: agent.handle, atWork: 0, waiting: waitingOn(null, agent.handle) } })),
  );
  // Surface computers that cannot take new work. Within each group keep the server's order, even as Runs come and go.
  computers.sort((a, b) => Number(a.runner.accepts_work) - Number(b.runner.accepts_work));
  return { computers, unplaced };
}

/** `team: 12% left this week`, where the runtime has several accounts there. */
const named = (account: string | undefined, text: string): string => (account === undefined ? text : `${account}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`);

/**
 * The marks of the computer list (T-707), each put on the node it is about: a weekly quota or an account limit
 * on its runtime, memory, disk, the daemon and a lowered cap on the computer. Runtime marks drop the runtime's name,
 * which the node beside them already says; those of a runtime the map does not draw stay on the computer, named.
 */
export function placeAttention({
  online,
  items,
  rows,
  slots,
  drawn,
  formatWhen,
}: {
  readonly online: boolean;
  readonly items: readonly ComputerAttention[];
  readonly rows: readonly { readonly runtime: string; readonly readings: readonly Pick<AccountReading, "account" | "quota">[] }[];
  readonly slots: Pick<ReturnType<typeof summarizeComputerSlotGroups>, "overCap" | "limits">;
  /** The runtimes drawn under this computer. */
  readonly drawn: readonly (string | null)[];
  formatWhen(iso: string): string;
}): { readonly computer: readonly ComputerAttention[]; readonly runtimes: ReadonlyMap<string | null, readonly ComputerAttention[]> } {
  const onNode = (runtime: string | null) => drawn.includes(runtime);
  const computer = items.filter((item) => item.runtime === undefined || !onNode(item.runtime));
  const runtimes = new Map<string | null, ComputerAttention[]>();
  const add = (runtime: string | null, item: ComputerAttention) => runtimes.set(runtime, [...(runtimes.get(runtime) ?? []), item]);
  if (online) {
    for (const { runtime, readings } of rows) {
      if (!onNode(runtime)) continue;
      for (const { account, quota } of readings) {
        const key = quotaKey(runtime, account);
        const title = quota === undefined || quota.reset === "—" ? undefined : `Resets in ${quota.reset}`;
        if (quota?.level === "full") add(runtime, { key, text: named(account, "Weekly quota used up"), tone: "amber", title });
        else if (quota?.level === "high") add(runtime, { key, text: named(account, `${quota.remaining} left this week`), tone: "amber", title });
      }
    }
  }
  if (slots.overCap) computer.push({ key: "over-cap", text: "Over lowered cap", tone: "amber" });
  for (const { runtime, runtimeLabel: label, limit, account } of slots.limits) {
    const kind = limit.failure === "rate_limited" ? "rate limited" : "usage limit";
    const until = `until ${formatWhen(limit.until)}`;
    const key = `limit-${runtime ?? ""}${account === undefined ? "" : `/${account}`}`;
    if (onNode(runtime)) add(runtime, { key, text: named(account, `${kind === "rate limited" ? "Rate limited" : "Usage limit"} ${until}`), tone: "amber" });
    else computer.push({ key, text: `${label}${account === undefined ? "" : ` (${account})`} ${kind} ${until}`, tone: "amber" });
  }
  return { computer, runtimes };
}

/** One runtime on a computer's card: its agents from the map, and its row of the list (slots, weekly quota), if any. */
export interface CardRuntime<Row> {
  readonly runtime: string | null;
  readonly label: string;
  readonly agents: readonly MapAgent[];
  readonly reading: Row | undefined;
}

/**
 * The runtimes of one computer's card (T-744), each said once: those with agents in the map's order, each with its
 * reading, then those with only a reading (installed, or with work but no agent set there), so that a quota or a
 * "Not read yet" is not lost and still takes no more than its line.
 */
export function cardRuntimes<Row extends { readonly runtime: string }>(
  drawn: readonly MapRuntime[],
  rows: readonly Row[],
): CardRuntime<Row>[] {
  const withAgents = drawn.map(({ runtime, label, agents }) => ({
    runtime, label, agents, reading: rows.find((row) => row.runtime === runtime),
  }));
  const readingsOnly = rows
    .filter((row) => !drawn.some((group) => group.runtime === row.runtime))
    .map((row) => ({ runtime: row.runtime, label: runtimeLabel(row.runtime), agents: [], reading: row }));
  return [...withAgents, ...readingsOnly];
}

/** Leave installed and explicitly disabled runtimes in reach, even without an agent, slots or a quota reading. */
export function runtimeRows<Row extends { readonly runtime: string }>(
  runner: RunnerDto,
  drawn: readonly MapRuntime[],
  rows: readonly Row[],
  expanded: boolean,
) {
  const visible = cardRuntimes(drawn, rows);
  const more = [];
  if (runner.disabled_runtimes !== undefined) {
    for (const runtime of AGENT_RUNTIMES) {
      if (visible.some((row) => row.runtime === runtime)) continue;
      const row = { runtime, label: runtimeLabel(runtime), agents: [], reading: undefined };
      if (runner.disabled_runtimes.includes(runtime) || runner.runtimes?.[runtime]?.status === "ok") visible.push(row);
      else more.push(row);
    }
  }
  return { runtimes: expanded ? [...visible, ...more] : visible, hiddenCount: more.length };
}

/**
 * The marks of one card: the computer's in its head, without memory and disk, whose own readings turn amber when
 * low; a runtime's on its line, without a weekly quota, which its quota reading says in the same tone.
 */
export function cardMarks(placed: ReturnType<typeof placeAttention>): ReturnType<typeof placeAttention> {
  return {
    computer: placed.computer.filter((item) => item.key !== "memory" && item.key !== "disk"),
    runtimes: new Map(
      [...placed.runtimes].map(([runtime, items]) => [runtime, items.filter((item) => !item.key.startsWith("quota-"))]),
    ),
  };
}
