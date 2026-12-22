/**
 * What an agent's Runs spent, for its details page: by Task, by the conversation each Run was started for, Run by Run
 * and turn by turn, with what it cost at list prices (`GET /api/agents/:handle/usage`). Anyone may ask, as for the
 * agent's details; a Task or conversation is named only to callers who see it, and the rest is one group of each kind
 * (`hidden_task`, `hidden_conversation`).
 */

import { and, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";

import {
  AGENT_USAGE_RUNS_LISTED,
  AGENT_USAGE_TURNS_LISTED,
  HANDLE_PATTERN,
  USAGE_PERIODS,
  taskRef,
  type AgentUsageResponse,
  type ConversationDto,
  type RunStatus,
  type RunUsageDto,
  type TurnUsageDto,
  type UnattributedUsageDto,
  type UsageCost,
  type UsageGroupDto,
  type UsagePeriod,
  type UsageSummaryDto,
  type UsageTaskDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, runTurnUsage, runners, runs, tasks, type ModelTokens } from "../db/schema.ts";
import { AgentNotFoundError, InvalidRequestError } from "../errors.ts";
import { costOf, countsOfRun, less, lessByModel, NO_COUNTS, spentNothing, sumCosts, sumTokens, tokensOf, type Counts, type Spending } from "./cost.ts";
import { CURRENT_PRICE_VERSION } from "./prices.ts";
import { actorNamed } from "../actors/handles.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const PERIOD_MS: Readonly<Record<UsagePeriod, number | null>> = { "24h": DAY_MS, "7d": 7 * DAY_MS, all: null };

const HIDDEN_TASK = "hidden_task";
const HIDDEN_CONVERSATION = "hidden_conversation";
const NO_TASK = "no_task";

export function parsePeriod(text: string | undefined): UsagePeriod {
  if (text === undefined || text === "") return "7d";
  if ((USAGE_PERIODS as readonly string[]).includes(text)) return text as UsagePeriod;
  throw new InvalidRequestError(`period must be one of ${USAGE_PERIODS.join(", ")}.`);
}

interface RunRow {
  readonly id: string;
  readonly status: RunStatus;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly runnerName: string;
  readonly runtime: string | null;
  readonly model: string | null;
  readonly priceVersion: string | null;
  readonly taskId: string | null;
  readonly counts: Counts;
  readonly byModel: readonly ModelTokens[];
  readonly conversation: ConversationDto | null;
  readonly cost: UsageCost;
}

interface TaskRow {
  readonly task: UsageTaskDto;
  readonly conversation: ConversationDto;
}

/** Adds Runs up into one summary. */
function summaryOf(rows: readonly RunRow[]): UsageSummaryDto {
  return { runs: rows.length, tokens: sumTokens(rows.map((row) => row.counts)), cost: sumCosts(rows.map((row) => row.cost)) };
}

const tokensOfGroup = (group: UsageGroupDto): number => (group.summary.tokens.input.value ?? 0) + (group.summary.tokens.output.value ?? 0);

/** Most spent first: by cost where known, then by tokens. */
function bySpending(a: UsageGroupDto, b: UsageGroupDto): number {
  const cost = (b.summary.cost.usd ?? 0) - (a.summary.cost.usd ?? 0);
  return cost === 0 ? tokensOfGroup(b) - tokensOfGroup(a) : cost;
}

function groupRuns(rows: readonly RunRow[], keyOf: (row: RunRow) => string): Map<string, RunRow[]> {
  const groups = new Map<string, RunRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [row]);
    else members.push(row);
  }
  return groups;
}

const taskKeyOf = (taskRows: ReadonlyMap<string, TaskRow>) => (row: RunRow) =>
  row.taskId === null ? NO_TASK : taskRows.has(row.taskId) ? `task:${row.taskId}` : HIDDEN_TASK;

const conversationKeyOf = (row: RunRow) => (row.conversation === null ? HIDDEN_CONVERSATION : `conversation:${row.conversation.id}`);

/** A Run's turns from its running totals: only a turn whose total and the one before it are kept is a turn of its own. */
function turnsOf(row: RunRow, snapshots: readonly Snapshot[]): Pick<RunUsageDto, "turns" | "unattributed" | "turns_recorded"> {
  const turns: TurnUsageDto[] = [];
  const unattributed: UnattributedUsageDto[] = [];
  let before: Spending = { counts: NO_COUNTS, byModel: [] };
  let beforeSeq = 0;
  for (const snapshot of snapshots) {
    const spent: Spending = { counts: less(snapshot.counts, before.counts), byModel: lessByModel(snapshot.byModel, before.byModel) };
    const tokens = tokensOf(spent.counts);
    const cost = costOf(spent, row.priceVersion);
    if (snapshot.seq === beforeSeq + 1) turns.push({ seq: snapshot.seq, ended_at: snapshot.endedAt.toISOString(), tokens, cost });
    else unattributed.push({ kind: "gap", after_seq: beforeSeq, through_seq: snapshot.seq, tokens, cost });
    before = { counts: snapshot.counts, byModel: snapshot.byModel };
    beforeSeq = snapshot.seq;
  }
  if (snapshots.length > 0) {
    const after: Spending = { counts: less(row.counts, before.counts), byModel: lessByModel(row.byModel, before.byModel) };
    if (!spentNothing(after.counts)) {
      unattributed.push({ kind: "after_last_turn", after_seq: beforeSeq, through_seq: null, tokens: tokensOf(after.counts), cost: costOf(after, row.priceVersion) });
    }
  }
  return { turns_recorded: snapshots.length > 0, turns, unattributed };
}

interface Snapshot {
  readonly seq: number;
  readonly endedAt: Date;
  readonly counts: Counts;
  readonly byModel: readonly ModelTokens[];
}

export async function getAgentUsage(
  db: DbPool,
  actor: Actor,
  handle: string,
  options: { readonly period?: string | undefined; readonly group?: string | undefined },
  now = new Date(),
): Promise<AgentUsageResponse> {
  // One snapshot, so a turn that ends meanwhile shows in both a Run's total and its turns, or in neither.
  return await db.transaction(async (tx) => await readAgentUsage(tx, actor, handle, options, now), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function readAgentUsage(
  db: DbTx,
  actor: Actor,
  handle: string,
  options: { readonly period?: string | undefined; readonly group?: string | undefined },
  now: Date,
): Promise<AgentUsageResponse> {
  const period = parsePeriod(options.period);
  const wanted = handle.toLowerCase();
  if (!HANDLE_PATTERN.test(wanted)) throw new AgentNotFoundError(handle);
  const [agent] = await db
    .select({ id: actors.id })
    .from(actors)
    .where(and(actorNamed(wanted), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(handle);

  const span = PERIOD_MS[period];
  const since = span === null ? null : new Date(now.getTime() - span);
  const inPeriod: SQL | undefined = since === null ? undefined : gte(runs.startedAt, since);
  const found = await db
    .select({
      id: runs.id,
      status: runs.status,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      runnerName: runners.name,
      runtime: runs.runtime,
      model: runs.model,
      priceVersion: runs.priceVersion,
      taskId: runs.taskId,
      inputTokens: runs.inputTokens,
      inputNewTokens: runs.inputNewTokens,
      cacheReadTokens: runs.cacheReadTokens,
      cacheWriteTokens: runs.cacheWriteTokens,
      outputTokens: runs.outputTokens,
      usageByModel: runs.usageByModel,
      conversationId: conversations.id,
      conversationKind: conversations.kind,
      conversationName: conversations.name,
      conversationTarget: targetFor(actor.id),
      conversationVisible: sql<boolean>`coalesce(${visibleTo(actor.id)}, false)`,
    })
    .from(runs)
    // Left: a Run of a deleted thread has no conversation, and is counted as one in a conversation not seen (T-1493).
    .leftJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .leftJoin(root, isRootOfConversation)
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .where(and(eq(runs.agentId, agent.id), inPeriod))
    .orderBy(desc(runs.startedAt), desc(runs.id));

  const rows: RunRow[] = found.map((run) => {
    const counts = countsOfRun(run);
    const byModel = run.usageByModel ?? [];
    return {
      id: run.id,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      runnerName: run.runnerName,
      runtime: run.runtime,
      model: run.model,
      priceVersion: run.priceVersion,
      taskId: run.taskId,
      counts,
      byModel,
      conversation:
        run.conversationVisible && run.conversationId !== null && run.conversationKind !== null
          ? { id: run.conversationId, kind: run.conversationKind, name: run.conversationName, target: run.conversationTarget }
          : null,
      cost: costOf({ counts, byModel }, run.priceVersion),
    };
  });

  // The Tasks the caller sees, as their workrooms are seen.
  const taskIds = [...new Set(rows.flatMap((row) => (row.taskId === null ? [] : [row.taskId])))];
  const taskRows = new Map<string, TaskRow>();
  if (taskIds.length > 0) {
    const seen = await db
      .select({
        id: tasks.id,
        number: tasks.taskNumber,
        title: tasks.title,
        conversationId: conversations.id,
        conversationKind: conversations.kind,
        conversationName: conversations.name,
        conversationTarget: targetFor(actor.id),
      })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .innerJoin(root, isRootOfConversation)
      .where(and(inArray(tasks.id, taskIds), visibleTo(actor.id)));
    for (const task of seen) {
      taskRows.set(task.id, {
        task: { ref: taskRef(task.number), title: task.title },
        conversation: { id: task.conversationId, kind: task.conversationKind, name: task.conversationName, target: task.conversationTarget },
      });
    }
  }

  const taskKey = taskKeyOf(taskRows);
  const byTask = [...groupRuns(rows, taskKey)].map(([key, members]): UsageGroupDto => {
    const task = key.startsWith("task:") ? taskRows.get(key.slice("task:".length)) : undefined;
    return { key, task: task?.task ?? null, conversation: task?.conversation ?? null, summary: summaryOf(members) };
  });
  const byConversation = [...groupRuns(rows, conversationKeyOf)].map(
    ([key, members]): UsageGroupDto => ({ key, task: null, conversation: members[0]?.conversation ?? null, summary: summaryOf(members) }),
  );

  const group = options.group === undefined || options.group === "" ? null : options.group;
  const inGroup = group === null ? rows : rows.filter((row) => taskKey(row) === group || conversationKeyOf(row) === group);
  const listed = inGroup.slice(0, AGENT_USAGE_RUNS_LISTED);

  const snapshotsByRun = new Map<string, Snapshot[]>();
  if (listed.length > 0) {
    const kept = await db
      .select()
      .from(runTurnUsage)
      .where(
        and(
          inArray(
            runTurnUsage.runId,
            listed.map((row) => row.id),
          ),
          // Its latest turns only: what one request reads stays bounded however long a Run has gone on.
          sql`${runTurnUsage.turnSeq} > (SELECT max(latest.turn_seq) FROM run_turn_usage AS latest WHERE latest.run_id = ${runTurnUsage.runId}) - ${AGENT_USAGE_TURNS_LISTED}`,
        ),
      )
      .orderBy(runTurnUsage.runId, runTurnUsage.turnSeq);
    for (const snapshot of kept) {
      const list = snapshotsByRun.get(snapshot.runId) ?? [];
      list.push({
        seq: snapshot.turnSeq,
        endedAt: snapshot.endedAt,
        counts: {
          input: snapshot.inputTokens,
          cacheRead: snapshot.cacheReadTokens,
          cacheWrite: snapshot.cacheWriteTokens,
          output: snapshot.outputTokens,
        },
        byModel: snapshot.usageByModel,
      });
      snapshotsByRun.set(snapshot.runId, list);
    }
  }

  return {
    period,
    since: since?.toISOString() ?? null,
    estimate: { basis: "api_list_price", current_price_version: CURRENT_PRICE_VERSION, cache_write_rate: "shortest" },
    total: summaryOf(rows),
    by_task: byTask.toSorted(bySpending),
    by_conversation: byConversation.toSorted(bySpending),
    group,
    runs: listed.map(
      (row): RunUsageDto => ({
        id: row.id,
        status: row.status,
        started_at: row.startedAt.toISOString(),
        ended_at: row.endedAt?.toISOString() ?? null,
        runner_name: row.runnerName,
        runtime: row.runtime,
        model: row.model,
        price_version: row.priceVersion,
        task: row.taskId === null ? null : (taskRows.get(row.taskId)?.task ?? null),
        conversation: row.conversation,
        tokens: tokensOf(row.counts),
        cost: row.cost,
        ...turnsOf(row, snapshotsByRun.get(row.id) ?? []),
      }),
    ),
    more_runs: inGroup.length > listed.length,
  };
}
