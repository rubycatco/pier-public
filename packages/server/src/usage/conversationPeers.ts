/**
 * A conversation against others like it (T-586): of the same kind (a direct conversation, a thread or a Task's
 * workroom) and size (chat messages in the window), over the same last `CONVERSATION_PEERS_DAYS` days, itself left
 * out. Only conversations the caller sees, and that had a Run in the window, are peers. Worked out on each request:
 * nothing is stored. With fewer than `CONVERSATION_PEERS_MIN` peers there are no medians, so nothing is called high.
 */

import { and, asc, eq, gte, inArray, or, sql } from "drizzle-orm";

import {
  CONVERSATION_PEERS_DAYS,
  CONVERSATION_PEERS_MIN,
  type ConversationFreshByAgent,
  type ConversationPeerMetrics,
  type ConversationPeersResponse,
  type ConversationSize,
} from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, observable, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, runs } from "../db/schema.ts";
import { countsOfRun } from "./cost.ts";
import { seenConversation } from "./conversationUsage.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;
const COMPARED_KINDS = ["dm", "thread", "task"] as const;

export function sizeOf(messageCount: number): ConversationSize {
  return messageCount <= 10 ? "small" : messageCount <= 50 ? "medium" : "large";
}

/** The middle value, or the mean of the two middle ones. */
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Each agent's new sessions among the Runs that began from `since`, and what came before each, as `resumeDecision`
 * sees it: when the last turn of that agent's Run before it here ended, not when that Run stopped, which an idle
 * Run does an hour later. `rows` are all the conversation's Runs.
 */
export function freshByAgent(
  rows: readonly {
    readonly agentHandle: string;
    readonly sessionStart: string | null;
    readonly startedAt: Date;
    readonly lastTurnEndedAt: Date | null;
    readonly failed: boolean;
  }[],
  since: Date,
): ConversationFreshByAgent[] {
  type Tally = { fresh: number; first: number; withinHour: number; later: number; unknown: number; seen: boolean; failed: boolean; lastTurn: Date | null };
  const byAgent = new Map<string, Tally>();
  for (const row of rows.toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime())) {
    const agent = byAgent.get(row.agentHandle) ?? { fresh: 0, first: 0, withinHour: 0, later: 0, unknown: 0, seen: false, failed: false, lastTurn: null };
    if ((row.sessionStart === "fresh" || row.sessionStart === "fresh_cold") && row.startedAt >= since) {
      agent.fresh += 1;
      if (!agent.seen) agent.first += 1;
      // Pier began anew because the old session had gone cold: what came before cannot have been resumed cheaply.
      else if (row.sessionStart === "fresh_cold") agent.later += 1;
      // Nor after a turn that failed, which may be why it is new (runs/failures.ts): messages sent together save nothing there.
      else if (agent.failed || agent.lastTurn === null) agent.unknown += 1;
      else if (row.startedAt.getTime() - agent.lastTurn.getTime() < HOUR_MS) agent.withinHour += 1;
      else agent.later += 1;
    }
    agent.seen = true;
    agent.failed = row.failed;
    agent.lastTurn = row.lastTurnEndedAt;
    byAgent.set(row.agentHandle, agent);
  }
  return [...byAgent]
    .filter(([, agent]) => agent.fresh > 0)
    .map(([handle, agent]) => ({
      agent_handle: handle,
      fresh_starts: agent.fresh,
      first: agent.first,
      within_hour: agent.withinHour,
      later: agent.later,
      unknown: agent.unknown,
    }))
    .toSorted((a, b) => b.fresh_starts - a.fresh_starts || a.agent_handle.localeCompare(b.agent_handle));
}

/** `GET /api/conversations/:target/usage/peers`. */
export async function getConversationPeers(db: DbPool, actor: Actor, target: string, now = new Date()): Promise<ConversationPeersResponse> {
  const conversation = await seenConversation(db, actor, target);
  const since = new Date(now.getTime() - CONVERSATION_PEERS_DAYS * DAY_MS);
  const kind = (COMPARED_KINDS as readonly string[]).includes(conversation.kind) ? (conversation.kind as (typeof COMPARED_KINDS)[number]) : null;

  // The Runs in the window of every conversation of this kind the caller sees, the conversation's own included.
  const seen = isOwnerWebSession(actor) ? or(visibleTo(actor.id), observable) : visibleTo(actor.id);
  const kindOf = kind === null ? eq(conversations.id, conversation.id) : eq(conversations.kind, kind);
  const windowRuns = await db
    .select({
      conversationId: conversations.id,
      sessionStart: runs.sessionStart,
      inputTokens: runs.inputTokens,
      inputNewTokens: runs.inputNewTokens,
      cacheReadTokens: runs.cacheReadTokens,
      cacheWriteTokens: runs.cacheWriteTokens,
      outputTokens: runs.outputTokens,
    })
    .from(runs)
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(gte(runs.startedAt, since), kindOf, seen));

  const metrics = new Map<string, { runs: number; tokens: number; fresh_starts: number; messages: number }>();
  for (const run of windowRuns) {
    const entry = metrics.get(run.conversationId) ?? { runs: 0, tokens: 0, fresh_starts: 0, messages: 0 };
    const counts = countsOfRun(run);
    entry.runs += 1;
    entry.tokens += (counts.input ?? 0) + counts.output;
    if (run.sessionStart === "fresh" || run.sessionStart === "fresh_cold") entry.fresh_starts += 1;
    metrics.set(run.conversationId, entry);
  }
  if (!metrics.has(conversation.id)) metrics.set(conversation.id, { runs: 0, tokens: 0, fresh_starts: 0, messages: 0 });
  const counted = await db
    .select({ conversationId: messages.conversationId, count: sql<number>`count(*)`.mapWith(Number) })
    .from(messages)
    .where(and(inArray(messages.conversationId, [...metrics.keys()]), eq(messages.kind, "chat"), gte(messages.createdAt, since)))
    .groupBy(messages.conversationId);
  for (const { conversationId, count } of counted) {
    const entry = metrics.get(conversationId);
    if (entry !== undefined) entry.messages = count;
  }

  const current: ConversationPeerMetrics = metrics.get(conversation.id) ?? { runs: 0, tokens: 0, fresh_starts: 0, messages: 0 };
  const size = sizeOf(current.messages);
  const peers =
    kind === null ? [] : [...metrics].filter(([id, entry]) => id !== conversation.id && sizeOf(entry.messages) === size).map(([, entry]) => entry);
  const medians: ConversationPeerMetrics | null =
    peers.length < CONVERSATION_PEERS_MIN
      ? null
      : {
          messages: median(peers.map((peer) => peer.messages)),
          runs: median(peers.map((peer) => peer.runs)),
          tokens: median(peers.map((peer) => peer.tokens)),
          fresh_starts: median(peers.map((peer) => peer.fresh_starts)),
        };

  // All the conversation's own Runs, from before the window too, so what came before each new session is known.
  const own = await db
    .select({ agentHandle: actors.handle, sessionStart: runs.sessionStart, startedAt: runs.startedAt, lastTurnEndedAt: runs.lastTurnEndedAt, failed: sql<boolean>`${runs.status} = 'failed'` })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(eq(runs.targetConversationId, conversation.id))
    .orderBy(asc(runs.startedAt));

  return {
    conversation_id: conversation.id,
    kind,
    size,
    since: since.toISOString(),
    current,
    fresh_by_agent: freshByAgent(own, since),
    peers: peers.length,
    medians,
  };
}
