/**
 * Which MCP tools an agent's Runs called, for its details page (`GET /api/agents/:handle/mcp`, T-603): read from the
 * transcripts on the machines the Runs ran on, as `run:context` is, so nothing new is stored. Only names, counts and
 * times come back. What could not be read, or cannot be told on a Run's runtime, is said as a gap, never as "none".
 */

import { and, desc, eq, gte, sql } from "drizzle-orm";

import {
  AGENT_MCP_GAPS,
  AGENT_MCP_WINDOW,
  HANDLE_PATTERN,
  RUN_MCP_LIMITS,
  type AgentMcpGap,
  type AgentMcpGapDto,
  type AgentMcpResponse,
  type AgentMcpServerDto,
  type ConversationDto,
  type RunContextMissing,
  type RunMcpReading,
} from "@pier/shared/protocol";

import { isOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, runners, runs } from "../db/schema.ts";
import { AgentNotFoundError, ForbiddenError } from "../errors.ts";
import type { RunLogs } from "../runs/runLogs.ts";
import { actorNamed } from "../actors/handles.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
/** How long the machines are given in all; a batch not asked by then is a `timeout` gap. */
const DEADLINE_MS = 20_000;

/**
 * Runtimes whose transcripts say which calls are MCP tools: Claude and pi name them `mcp__<server>__<tool>`; Codex
 * names the server apart (`unmarked` on transcripts written before T-603). Any other runtime, or none recorded, is a gap.
 */
const NAMED_IN_TOOL = new Set(["claude", "pi"]);
const NAMED_APART = new Set(["codex"]);

const newestFirst = <T extends { readonly last_at: string }>(a: T, b: T): number => (a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0);

/** One of the agent's Runs in the window, as the caller may see it. */
export interface McpRun {
  readonly id: string;
  readonly runnerId: string;
  readonly runnerName: string;
  readonly runtime: string | null;
  /** The conversation the Run was started for; null when the caller does not see it. */
  readonly conversation: ConversationDto | null;
}

export type McpAnswer = RunMcpReading | { readonly missing: RunContextMissing };

/** Puts what the machines answered together: by server, the most recently called first, and the gaps. */
export function summarizeAgentMcp(read: readonly McpRun[], answers: ReadonlyMap<string, McpAnswer>, older: number, total: number): AgentMcpResponse {
  const servers = new Map<string, { calls: number; last_at: string; lastRun: McpRun; tools: Map<string, { calls: number; last_at: string }> }>();
  const gaps = new Map<string, AgentMcpGapDto & { runs: number }>();
  const gap = (reason: AgentMcpGap, runtime: string | null, runner: string | null): void => {
    const key = JSON.stringify([reason, runtime, runner]);
    const seen = gaps.get(key) ?? { reason, runs: 0, runtime, runner };
    seen.runs += 1;
    gaps.set(key, seen);
  };
  let runsRead = 0;
  for (const run of read) {
    const answer = answers.get(run.id) ?? { missing: "timeout" as const };
    if ("missing" in answer) {
      gap(answer.missing, null, run.runnerName);
      continue;
    }
    runsRead += 1;
    if (answer.partial) gap("partial", null, null);
    if (run.runtime === null || (!NAMED_IN_TOOL.has(run.runtime) && !NAMED_APART.has(run.runtime))) gap("unreported_runtime", run.runtime, null);
    else if (NAMED_APART.has(run.runtime) && answer.unmarked > 0) gap("unmarked", run.runtime, null);
    for (const call of answer.calls) {
      const server = servers.get(call.server) ?? { calls: 0, last_at: call.last_at, lastRun: run, tools: new Map() };
      server.calls += call.calls;
      // The last call decides where it was made, even when the caller does not see that place: no earlier one stands in.
      if (call.last_at > server.last_at) [server.last_at, server.lastRun] = [call.last_at, run];
      const tool = server.tools.get(call.tool) ?? { calls: 0, last_at: call.last_at };
      tool.calls += call.calls;
      if (call.last_at > tool.last_at) tool.last_at = call.last_at;
      server.tools.set(call.tool, tool);
      servers.set(call.server, server);
    }
  }
  if (older > 0) gaps.set("older", { reason: "older_runs", runs: older, runtime: null, runner: null });
  return {
    days: AGENT_MCP_WINDOW.days,
    runs_total: total,
    runs_read: runsRead,
    servers: [...servers]
      .map(
        ([server, found]): AgentMcpServerDto => ({
          server,
          calls: found.calls,
          last_at: found.last_at,
          last_conversation: found.lastRun.conversation,
          tools: [...found.tools].map(([tool, { calls, last_at }]) => ({ tool, calls, last_at })).toSorted(newestFirst),
        }),
      )
      .toSorted(newestFirst),
    gaps: [...gaps.values()].toSorted((a, b) => AGENT_MCP_GAPS.indexOf(a.reason) - AGENT_MCP_GAPS.indexOf(b.reason)),
  };
}

/**
 * Asks each machine about its Runs, `RUN_MCP_LIMITS.runs` at a time: the machines at once, one batch after another on
 * each, and none started after `deadline`.
 */
export async function askMachines(read: readonly McpRun[], runLogs: RunLogs | undefined, deadline: number): Promise<Map<string, McpAnswer>> {
  const answers = new Map<string, McpAnswer>();
  const byRunner = new Map<string, string[]>();
  for (const run of read) byRunner.set(run.runnerId, [...(byRunner.get(run.runnerId) ?? []), run.id]);
  await Promise.all(
    [...byRunner].map(async ([runnerId, runIds]) => {
      for (let at = 0; at < runIds.length; at += RUN_MCP_LIMITS.runs) {
        const batch = runIds.slice(at, at + RUN_MCP_LIMITS.runs);
        const answered =
          runLogs === undefined ? { missing: "runner_offline" as const } : Date.now() > deadline ? { missing: "timeout" as const } : await runLogs.mcp(runnerId, batch);
        for (const runId of batch) {
          const reading = "runs" in answered ? answered.runs.get(runId) : undefined;
          answers.set(runId, reading ?? { missing: "runs" in answered ? "no_transcript" : answered.missing });
        }
        // A machine that is not there, or too old, is not asked again for its next batch.
        if ("missing" in answered && answered.missing !== "timeout") {
          for (const rest of runIds.slice(at + RUN_MCP_LIMITS.runs)) answers.set(rest, { missing: answered.missing });
          return;
        }
      }
    }),
  );
  return answers;
}

export async function getAgentMcp(db: DbPool, actor: Actor, handle: string, runLogs: RunLogs | undefined, now = new Date()): Promise<AgentMcpResponse> {
  if (!isOwnerOrAdminAgent(actor)) {
    throw new ForbiddenError("Only the owner, or an agent the owner made an admin, can read which MCP tools an agent's Runs called.");
  }
  const wanted = handle.toLowerCase();
  if (!HANDLE_PATTERN.test(wanted)) throw new AgentNotFoundError(handle);
  const [agent] = await db
    .select({ id: actors.id })
    .from(actors)
    .where(and(actorNamed(wanted), eq(actors.kind, "agent")));
  if (agent === undefined) throw new AgentNotFoundError(handle);

  const since = new Date(now.getTime() - AGENT_MCP_WINDOW.days * DAY_MS);
  const where = and(eq(runs.agentId, agent.id), gte(runs.startedAt, since));
  const [counted] = await db
    .select({ total: sql<number>`count(*)`.mapWith(Number) })
    .from(runs)
    .where(where);
  const found = await db
    .select({
      id: runs.id,
      runnerId: runs.runnerId,
      runnerName: runners.name,
      runtime: runs.runtime,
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
    .where(where)
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(AGENT_MCP_WINDOW.runs);
  const read: McpRun[] = found.map((run) => ({
    id: run.id,
    runnerId: run.runnerId,
    runnerName: run.runnerName,
    runtime: run.runtime,
    conversation:
      run.conversationVisible && run.conversationId !== null && run.conversationKind !== null
        ? { id: run.conversationId, kind: run.conversationKind, name: run.conversationName, target: run.conversationTarget }
        : null,
  }));
  const total = counted?.total ?? 0;
  const answers = await askMachines(read, runLogs, Date.now() + DEADLINE_MS);
  return summarizeAgentMcp(read, answers, Math.max(0, total - read.length), total);
}
