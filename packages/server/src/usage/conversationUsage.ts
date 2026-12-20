/**
 * What the Runs started for one conversation spent, by every agent (T-586): a direct conversation, a thread or a
 * Task's workroom, each by the Runs whose `target_conversation_id` it is, so a thread under a direct conversation
 * counts apart from it. The badge in its header reads the summary; its details add how each Run began, what led to
 * it, and, for those who may read transcripts, what the transcripts record by part (`getConversationContext`).
 *
 * Whoever sees the conversation sees what it spent, as on an agent's usage page; the owner signed in to the web page
 * also a direct conversation it looks on. A Run's start and later deliveries come from the records of what messages
 * led to (`wake_traces`), which are kept a week: an older Run's are unknown, never none.
 */

import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import {
  CONVERSATION_USAGE_RUNS_LISTED,
  RUN_CONTEXT_LIMITS,
  type ConversationContextResponse,
  type ConversationRunDto,
  type ConversationRunTimelineDto,
  type ConversationSessionStarts,
  type ConversationUsageResponse,
  type ConversationUsageSummaryResponse,
  type ConversationWakeMessageDto,
  type ConversationWakeSourceDto,
  type RunContextDto,
  type UsageValue,
} from "@pier/shared/protocol";

import { isOwnerOrAdminAgent, isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { findConversation, parseTarget, type VisibleConversation } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, messages, panelRuns, panels, runners, runs, runTurnUsage, wakeTraces, wakeTraceSources, type ModelTokens } from "../db/schema.ts";
import { ConversationNotFoundError, ForbiddenError } from "../errors.ts";
import { isByServer } from "../messages/byServer.ts";
import { wakeReturnOf } from "../messages/queries.ts";
import type { RunLogs } from "../runs/runLogs.ts";
import { costOf, countsOfRun, sumCosts, sumTokens, tokensOf, type UsageColumns } from "./cost.ts";
import { CURRENT_PRICE_VERSION } from "./prices.ts";
import { runTimeline, sourceOf, TIMELINE_STEPS, type TimelineTrace } from "./runTimeline.ts";

const usageColumns = {
  priceVersion: runs.priceVersion,
  inputTokens: runs.inputTokens,
  inputNewTokens: runs.inputNewTokens,
  cacheReadTokens: runs.cacheReadTokens,
  cacheWriteTokens: runs.cacheWriteTokens,
  outputTokens: runs.outputTokens,
  usageByModel: runs.usageByModel,
};

interface UsageRow extends UsageColumns {
  readonly priceVersion: string | null;
  readonly usageByModel: readonly ModelTokens[] | null;
}

/** The id of the conversation the target names (its id, `T-12`, `@handle`, …), when the actor may see it; otherwise not found. */
export async function seenConversation(db: DbPool, actor: Actor, target: string): Promise<VisibleConversation> {
  const found = await findConversation(db, actor.id, parseTarget(target), { observe: isOwnerWebSession(actor) });
  if (found === undefined) throw new ConversationNotFoundError(target);
  return found;
}

function summaryOf(rows: readonly UsageRow[]): ConversationUsageSummaryResponse["total"] {
  const spent = rows.map((row) => {
    const counts = countsOfRun(row);
    return { counts, cost: costOf({ counts, byModel: row.usageByModel ?? [] }, row.priceVersion) };
  });
  return { runs: rows.length, tokens: sumTokens(spent.map((one) => one.counts)), cost: sumCosts(spent.map((one) => one.cost)) };
}

async function panelUsageRowsOfConversation(executor: DbPool | DbTx, conversationId: string): Promise<UsageRow[]> {
  const rows = await executor
    .select({
      priceVersion: panelRuns.priceVersion,
      inputTokens: panelRuns.inputTokens,
      inputNewTokens: panelRuns.inputNewTokens,
      cacheReadTokens: panelRuns.cacheReadTokens,
      cacheWriteTokens: panelRuns.cacheWriteTokens,
      outputTokens: panelRuns.outputTokens,
      usageByModel: panelRuns.usageByModel,
    })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .where(and(eq(panels.conversationId, conversationId), isNotNull(panelRuns.inputNewTokens)));
  return rows.flatMap((row) =>
    row.inputNewTokens === null
      ? []
      : [
          {
            priceVersion: row.priceVersion,
            inputTokens: row.inputTokens,
            inputNewTokens: row.inputNewTokens,
            cacheReadTokens: row.cacheReadTokens,
            cacheWriteTokens: row.cacheWriteTokens,
            outputTokens: row.outputTokens ?? 0,
            usageByModel: row.usageByModel,
          },
        ],
  );
}

/** `GET /api/conversations/:id/usage/summary`. */
export async function getConversationUsageSummary(db: DbPool, actor: Actor, conversationId: string): Promise<ConversationUsageSummaryResponse> {
  const { id } = await seenConversation(db, actor, conversationId);
  const [rows, panelRows] = await Promise.all([
    db.select(usageColumns).from(runs).where(eq(runs.targetConversationId, id)),
    panelUsageRowsOfConversation(db, id),
  ]);
  return { conversation_id: id, total: summaryOf([...rows, ...panelRows]) };
}

/** `GET /api/conversations/:id/usage`. */
export async function getConversationUsage(db: DbPool, actor: Actor, conversationId: string): Promise<ConversationUsageResponse> {
  const { id } = await seenConversation(db, actor, conversationId);
  // One snapshot, so a Run's turns and its total agree.
  return await db.transaction(async (tx) => await readConversationUsage(tx, id), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readConversationUsage(tx: DbTx, id: string): Promise<ConversationUsageResponse> {
  const rows = await tx
    .select({
      ...usageColumns,
      id: runs.id,
      agentHandle: actors.handle,
      status: runs.status,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      runtime: runs.runtime,
      model: runs.model,
      runnerName: runners.name,
      sessionStart: runs.sessionStart,
      lastContextTokens: runs.lastContextTokens,
    })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .innerJoin(runners, eq(runners.id, runs.runnerId))
    .where(eq(runs.targetConversationId, id))
    .orderBy(desc(runs.startedAt), desc(runs.id));

  const turnsByRun = new Map<string, number>();
  if (rows.length > 0) {
    const counted = await tx
      .select({ runId: runTurnUsage.runId, turns: sql<number>`max(${runTurnUsage.turnSeq})`.mapWith(Number) })
      .from(runTurnUsage)
      .innerJoin(runs, eq(runs.id, runTurnUsage.runId))
      .where(eq(runs.targetConversationId, id))
      .groupBy(runTurnUsage.runId);
    for (const { runId, turns } of counted) turnsByRun.set(runId, turns);
  }

  const listed = rows.slice(0, CONVERSATION_USAGE_RUNS_LISTED);
  const traced = await tracesOf(
    tx,
    id,
    listed.map((row) => row.id),
  );

  const starts: Record<keyof ConversationSessionStarts, number> = { fresh: 0, fresh_cold: 0, resumed: 0, unknown: 0 };
  for (const row of rows) starts[row.sessionStart ?? "unknown"] += 1;
  const numbered = rows.filter((row) => turnsByRun.has(row.id));
  const turns: UsageValue = {
    value: numbered.length === 0 ? null : numbered.reduce((sum, row) => sum + (turnsByRun.get(row.id) ?? 0), 0),
    status: numbered.length === 0 ? "unknown" : numbered.length === rows.length ? "complete" : "partial",
  };

  const panelRows = await panelUsageRowsOfConversation(tx, id);

  return {
    conversation_id: id,
    estimate: { basis: "api_list_price", current_price_version: CURRENT_PRICE_VERSION, cache_write_rate: "shortest" },
    total: summaryOf([...rows, ...panelRows]),
    starts,
    turns,
    runs: listed.map((row): ConversationRunDto => {
      const counts = countsOfRun(row);
      const trace = traced.get(row.id);
      return {
        id: row.id,
        agent_handle: row.agentHandle,
        status: row.status,
        started_at: row.startedAt.toISOString(),
        ended_at: row.endedAt?.toISOString() ?? null,
        runtime: row.runtime,
        model: row.model,
        runner_name: row.runnerName,
        session_start: row.sessionStart,
        turns: turnsByRun.get(row.id) ?? null,
        last_context_tokens: row.lastContextTokens,
        tokens: tokensOf(counts),
        cost: costOf({ counts, byModel: row.usageByModel ?? [] }, row.priceVersion),
        started_by: trace?.startedBy ?? null,
        later_deliveries: trace?.startedBy === undefined ? null : trace.later,
        timeline: trace?.timeline ?? EMPTY_TIMELINE,
      };
    }),
    more_runs: rows.length > listed.length,
  };
}

interface RunTraces {
  startedBy?: ConversationWakeSourceDto;
  later: { woke: number; joined: number };
  timeline: ConversationRunTimelineDto;
}

const EMPTY_TIMELINE: ConversationRunTimelineDto = { deliveries: [], turns: [], trimmed: false };

/**
 * The start, later deliveries and turns of each Run, from what was recorded of it in this conversation. A delivery
 * is counted once, however many messages it carried; a message of another conversation is never named.
 */
async function tracesOf(tx: DbTx, conversationId: string, runIds: readonly string[]): Promise<Map<string, RunTraces>> {
  const byRun = new Map<string, RunTraces>();
  if (runIds.length === 0) return byRun;
  const found = await tx
    .select({
      id: wakeTraces.id,
      seq: wakeTraces.seq,
      at: wakeTraces.at,
      runId: wakeTraces.runId,
      step: wakeTraces.step,
      reason: wakeTraces.reason,
      deliverySeq: wakeTraces.deliverySeq,
      turnSeq: wakeTraces.turnSeq,
      detail: wakeTraces.detail,
    })
    .from(wakeTraces)
    .where(and(inArray(wakeTraces.runId, [...runIds]), eq(wakeTraces.conversationId, conversationId), inArray(wakeTraces.step, [...TIMELINE_STEPS])));
  const sources = new Map<string, ConversationWakeMessageDto[]>();
  const deliveries = found.filter((trace) => trace.step === "run_started" || trace.step === "delivered");
  for (const chunk of inChunks(deliveries.map((trace) => trace.id))) {
    const named = await tx
      .select({
        traceId: wakeTraceSources.traceId,
        id: messages.id,
        seq: messages.convSeq,
        author: actors.handle,
        createdAt: messages.createdAt,
        kind: messages.kind,
        metadata: messages.metadata,
      })
      .from(wakeTraceSources)
      .innerJoin(messages, eq(messages.id, wakeTraceSources.messageId))
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(and(inArray(wakeTraceSources.traceId, chunk), eq(messages.conversationId, conversationId)))
      .orderBy(messages.convSeq);
    for (const source of named) {
      const list = sources.get(source.traceId) ?? [];
      const wakeReturn = wakeReturnOf(source);
      list.push({
        id: source.id,
        conv_seq: source.seq,
        author_handle: source.author,
        created_at: source.createdAt.toISOString(),
        kind: source.kind,
        ...(isByServer(source.metadata) ? { by_server: true as const } : {}),
        ...(wakeReturn === undefined ? {} : { wake_return: wakeReturn }),
      });
      sources.set(source.traceId, list);
    }
  }
  const messagesOf = (traceId: string) => sources.get(traceId) ?? [];
  const recordsByRun = new Map<string, TimelineTrace[]>();
  for (const trace of found) {
    if (trace.runId === null) continue;
    recordsByRun.set(trace.runId, [...(recordsByRun.get(trace.runId) ?? []), trace]);
  }
  for (const [runId, records] of recordsByRun) {
    const entry: RunTraces = { later: { woke: 0, joined: 0 }, timeline: runTimeline(records, messagesOf) };
    for (const trace of records) {
      if (trace.step === "run_started") entry.startedBy = sourceOf(trace, messagesOf(trace.id));
      else if (trace.step !== "delivered") continue;
      else if (trace.detail.starts_turn === true) entry.later.woke += 1;
      else entry.later.joined += 1;
    }
    byRun.set(runId, entry);
  }
  return byRun;
}

/** Ids for an `IN` list, a few hundred at a time. */
const inChunks = (ids: readonly string[], size = 500): string[][] => Array.from({ length: Math.ceil(ids.length / size) }, (_, index) => ids.slice(index * size, (index + 1) * size));

/**
 * `GET /api/conversations/:id/usage/context`: what the transcripts of the newest Runs record, by part, asked of
 * the machines they ran on. Only for those who may read transcripts, as their words stay on the machine and only
 * numbers come back.
 */
export async function getConversationContext(db: DbPool, actor: Actor, conversationId: string, runLogs: RunLogs | undefined): Promise<ConversationContextResponse> {
  if (!isOwnerOrAdminAgent(actor)) {
    throw new ForbiddenError("Only the owner, or an agent the owner made an admin, can read what Runs' transcripts record.");
  }
  const { id } = await seenConversation(db, actor, conversationId);
  const [counted] = await db
    .select({ total: sql<number>`count(*)`.mapWith(Number) })
    .from(runs)
    .where(eq(runs.targetConversationId, id));
  const newest = await db
    .select({ id: runs.id, runnerId: runs.runnerId })
    .from(runs)
    .where(eq(runs.targetConversationId, id))
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(RUN_CONTEXT_LIMITS.runs);
  const byRunner = new Map<string, string[]>();
  for (const run of newest) byRunner.set(run.runnerId, [...(byRunner.get(run.runnerId) ?? []), run.id]);
  const answers = new Map<string, RunContextDto>();
  await Promise.all(
    [...byRunner].map(async ([runnerId, runIds]) => {
      const answered = runLogs === undefined ? { missing: "runner_offline" as const } : await runLogs.context(runnerId, runIds);
      for (const runId of runIds) {
        const parts = "runs" in answered ? answered.runs.get(runId) : undefined;
        answers.set(runId, parts !== undefined ? { run_id: runId, parts } : { run_id: runId, missing: "runs" in answered ? "no_transcript" : answered.missing });
      }
    }),
  );
  return { conversation_id: id, runs_total: counted?.total ?? 0, runs: newest.flatMap((run) => answers.get(run.id) ?? []) };
}
