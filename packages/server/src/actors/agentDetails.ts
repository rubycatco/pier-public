/**
 * An agent as its direct conversation's page shows it: what runs it, what its
 * Runs have spent, and the latest of them. Anyone may ask, as anyone may list
 * the live Runs; where a Run worked is said only to callers who see that
 * conversation, and its transcript is a request of its own (`runLogs.ts`).
 */

import { and, count, desc, eq, gte, sql, type AnyColumn } from "drizzle-orm";

import { AGENT_RUNS_LISTED, HANDLE_PATTERN, type AgentDetailsResponse, type AgentUsageDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, runners, runs } from "../db/schema.ts";
import { AgentNotFoundError } from "../errors.ts";
import { listLimits } from "../runs/credentialLimits.ts";
import { actorNamed } from "./handles.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;

// A sum of bigints comes back as text.
const sumOf = (column: AnyColumn) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);

/** What the agent's Runs that started at `since` or later spent; without it, all of them. */
async function usageSince(db: DbPool, agentId: string, since?: Date): Promise<AgentUsageDto> {
  const [spent] = await db
    .select({
      runs: count(),
      input_new: sumOf(runs.inputNewTokens),
      cache_read: sumOf(runs.cacheReadTokens),
      cache_write: sumOf(runs.cacheWriteTokens),
      output: sumOf(runs.outputTokens),
    })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), since === undefined ? undefined : gte(runs.startedAt, since)));
  if (spent === undefined) throw new Error("Summing an agent's usage returned no row");
  return spent;
}

export async function getAgentDetails(db: DbPool, actor: Actor, handle: string, now = new Date()): Promise<AgentDetailsResponse> {
  const wanted = handle.toLowerCase();
  if (!HANDLE_PATTERN.test(wanted)) throw new AgentNotFoundError(handle);
  const [agent] = await db
    .select({
      id: actors.id,
      handle: actors.handle,
      kind: actors.kind,
      displayName: actors.displayName,
      description: actors.description,
      runtime: actors.runtime,
      avatarSeed: actors.avatarSeed,
      model: actors.model,
      effort: actors.effort,
      runnerId: actors.defaultRunnerId,
      runnerName: runners.name,
      createdAt: actors.createdAt,
      wakeBackoffUntil: actors.wakeBackoffUntil,
      archivedAt: actors.archivedAt,
    })
    .from(actors)
    .leftJoin(runners, eq(runners.id, actors.defaultRunnerId))
    .where(and(actorNamed(wanted), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(handle);

  const { runtime, runnerId } = agent;
  const [lastDay, lastWeek, allTime, latest, limits] = await Promise.all([
    usageSince(db, agent.id, new Date(now.getTime() - DAY_MS)),
    usageSince(db, agent.id, new Date(now.getTime() - 7 * DAY_MS)),
    usageSince(db, agent.id),
    db
      .select({
        id: runs.id,
        status: runs.status,
        runnerName: runners.name,
        startedAt: runs.startedAt,
        endedAt: runs.endedAt,
        inputNew: runs.inputNewTokens,
        cacheRead: runs.cacheReadTokens,
        cacheWrite: runs.cacheWriteTokens,
        output: runs.outputTokens,
        conversationId: conversations.id,
        conversationKind: conversations.kind,
        conversationName: conversations.name,
        conversationTarget: targetFor(actor.id),
        conversationVisible: sql<boolean>`${visibleTo(actor.id)}`,
      })
      .from(runs)
      .innerJoin(runners, eq(runners.id, runs.runnerId))
      .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
      .innerJoin(root, isRootOfConversation)
      .where(eq(runs.agentId, agent.id))
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(AGENT_RUNS_LISTED),
    runnerId === null || runtime === null ? [] : listLimits(db, now, { runnerIds: [runnerId] }),
  ]);

  return {
    agent: {
      id: agent.id,
      handle: agent.handle,
      kind: agent.kind,
      display_name: agent.displayName,
      description: agent.description,
      runtime: agent.runtime,
      avatar_seed: agent.avatarSeed,
      model: agent.model,
      effort: agent.effort,
      runner_name: agent.runnerName,
      created_at: agent.createdAt.toISOString(),
      wake_paused_until: agent.wakeBackoffUntil !== null && agent.wakeBackoffUntil > now ? agent.wakeBackoffUntil.toISOString() : null,
      usage_limit: limits.find((limit) => limit.runtime === runtime) ?? null,
      archived_at: agent.archivedAt?.toISOString() ?? null,
    },
    usage: { last_24_hours: lastDay, last_7_days: lastWeek, all_time: allTime },
    runs: latest.map((run) => ({
      id: run.id,
      status: run.status,
      runner_name: run.runnerName,
      conversation: run.conversationVisible
        ? { id: run.conversationId, kind: run.conversationKind, name: run.conversationName, target: run.conversationTarget }
        : null,
      started_at: run.startedAt.toISOString(),
      ended_at: run.endedAt?.toISOString() ?? null,
      // As this response always gave them: a count not reported as 0. `GET /api/agents/:handle/usage` tells them apart.
      usage: { input_new: run.inputNew, cache_read: run.cacheRead ?? 0, cache_write: run.cacheWrite ?? 0, output: run.output },
    })),
  };
}
