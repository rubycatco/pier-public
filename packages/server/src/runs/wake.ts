/**
 * Which messages need an agent, and which agents therefore need a Run
 * (docs/DESIGN.md §4.5).
 *
 * Whom a message calls on is stored with it, as a row of who owes a response (obligations/, T-1136), and only a turn
 * that ends well, an answer, a handover or the end of what it was for settles that row: what the agent read does not.
 * The orchestrator reads the open rows afresh each pass (`findNeeds`), so a message that arrives while the server is
 * down, the daemon is offline or every slot is taken is found by the next pass like any other. What became of it is
 * recorded for people to look at (wakeTraces.ts), and read by nothing here.
 *
 * What wakes an agent (`wouldWake` has the exact rules, obligations/owedBy.ts the same as they are applied when a
 * message is stored): a direct message, an `@` mention, a Task it is given and what is said in that Task's workroom, a
 * person's reply in a thread it follows or where its Task reports (messages/passToTask.ts), and a person's new
 * top-level message in a channel it watches (conversations/attention.ts). Any other channel message wakes nobody and
 * only adds to its unread; the first turn of its next wake states that as one line of fact, "`#x` has N unread
 * messages" (composeDelivery.ts).
 */

import { and, desc, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, obligations, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { REQUEST_DECISION_KEY } from "../messages/requestStanding.ts";
import { findOwed, withinHopsSql } from "../obligations/owed.ts";
import { REMINDS_KEY, UNANSWERED_KEY } from "../obligations/owedBy.ts";
import { heldUpByNothing } from "../tasks/dependencies.ts";

/** The agent's `read_states` row for the conversation in scope as `conversations`. */
export const readStateOf = (agentId: string | AnyPgColumn | SQL): SQL | undefined =>
  and(eq(readStates.actorId, agentId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id));

/**
 * Metadata of what is recorded or said in a Task's workroom that its assignee has to hear of, once the Task is
 * theirs to work on: an event not made by the Task's own Run, the brief the Task was made with, and what is
 * asked when it is reopened. Also when the assignee wrote it: then another session of its did, not the Task's.
 */
export const WAKES_ASSIGNEE = { wakes_assignee: true } as const;

/**
 * Metadata of the event that brings an agent back at the time it set with `pier wake` (wakes/wakes.ts).
 * The agent itself is its sender.
 */
export const SELF_WAKE = { self_wake: true } as const;

/** On a person's reply in a thread that was passed to the Task reporting there (messages/passToTask.ts): the Task's id. */
export const PASSED_TO_TASK_KEY = "passed_to_task";
/** On the event in a Task's workroom that carries such a reply: the reply's id. */
export const PASSED_REPLY_KEY = "passed_reply";

/** True for a reply in scope as `messages` that was passed to a Task: its Task hears it, and no follower of the thread. */
export const isPassedToTask: SQL<boolean> = sql<boolean>`(${messages.metadata} ? ${sql.raw(`'${PASSED_TO_TASK_KEY}'`)})`;
/** True for the event in scope as `messages` that carries into a Task's workroom a reply passed to it. */
export const isPassedReply: SQL<boolean> = sql<boolean>`(${messages.kind} = 'event' AND ${messages.metadata} ? ${sql.raw(`'${PASSED_REPLY_KEY}'`)})`;

/** How many hops agents may wake each other by what they say before a person has to speak (docs/DESIGN.md §4.5). */
export const DEFAULT_WAKE_DEPTH_LIMIT = 4;

/**
 * How many hops a change to a Task may wake an agent: four times as many as chat (docs/DESIGN.md §4.5).
 * A Task's change has one agent it is for and an end, where chat does not: handing a Task on, asking and answering
 * go further than talk, and still end without a person. An agent's own wake goes as far (wakes/wakes.ts).
 */
export const taskWakeDepthLimit = (wakeDepthLimit: number): number => wakeDepthLimit * 4;

/** True for a message in scope as `messages` with that metadata. */
export const wakesAssignee: SQL = sql`${messages.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb`;
const selfWakeMetadata: SQL = sql`${messages.metadata} @> ${JSON.stringify(SELF_WAKE)}::jsonb`;
const topicSenderIsHuman: SQL = sql`EXISTS (SELECT 1 FROM "actors" "topic_sender" WHERE "topic_sender"."id" = ${messages.senderId} AND "topic_sender"."kind" = 'human')`;

/** True when the conversation in scope as `conversations` is the workroom of a Task the agent has. */
export const isWorkroomOfTaskOf = (agentId: string | AnyPgColumn): SQL =>
  sql`(${conversations.kind} = 'task' AND EXISTS (SELECT 1 FROM ${tasks}
    WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.assigneeId} = ${agentId}))`;

/**
 * True when the conversation in scope as `conversations` is the workroom of a Task that waits for the agent's
 * answer: while it does, the agent takes part there as whoever has the Task does.
 */
export const isWorkroomOfTaskAsking = (agentId: string | AnyPgColumn): SQL =>
  sql`(${conversations.kind} = 'task' AND EXISTS (SELECT 1 FROM ${tasks}
    WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.status} = 'waiting' AND ${tasks.waitingForId} = ${agentId}))`;

const isWatchedByMemberSubquery = (agentId: string | AnyPgColumn): SQL =>
  sql`(${conversations.kind} IN ('channel', 'private')
    AND EXISTS (SELECT 1 FROM ${conversationMembers} WHERE ${conversationMembers.conversationId} = ${conversations.id}
      AND ${conversationMembers.actorId} = ${agentId} AND ${messages.convSeq} > ${conversationMembers.watchFromSeq}))`;

/**
 * True for a person's new message in a channel the agent watches, said after it began to: a new topic, whoever it
 * names. Only in the channel itself, so a reply in a thread under it is no new topic. For a query with `messages`
 * and its conversation as `conversations` in scope; the sender is looked up on its own, since `actors` may stand for
 * the agent there.
 */
export const isWatchedTopic = (agentId: string | AnyPgColumn): SQL =>
  sql`(${messages.kind} = 'chat' AND ${isWatchedByMemberSubquery(agentId)} AND ${topicSenderIsHuman})`;

/**
 * True for a reply in a thread the agent follows, said after what it was spared when it last stopped following it.
 * For a query with the agent's `read_states` row there left-joined. Such a reply wakes the agent only when a person
 * wrote it (`chatOrWatchedWake`, T-952): an agent's reply wakes only the agents it names.
 */
const isReplyInThreadFollowed: SQL = sql`(${conversations.kind} = 'thread' AND coalesce(${readStates.following}, false)
  AND ${messages.convSeq} > coalesce(${readStates.repliesWakeAfterSeq}, 0))`;

/**
 * How the per-conversation and per-membership facts used by the wake rules are read in a query: through correlated
 * subqueries, for callers that check one message or one conversation.
 *
 * Every boolean expression in this scope must evaluate to `true` or `false`, never NULL: `chatOrWatchedWake`
 * negates `wakesAssignee AND isTaskOf`, where NULL would wrongly suppress a mention on an unassigned Task.
 */
interface WakeScope {
  readonly agentId: string | AnyPgColumn | SQL;
  readonly conversationKind: AnyPgColumn | SQL;
  readonly isReplyInThreadFollowed: SQL;
  readonly isTaskOf: SQL;
  readonly isTaskAsking: SQL;
  readonly isTaskRunnable: SQL;
  readonly isWaitingEvent: SQL;
  readonly isWatchedByMember: SQL;
}

function subqueryWakeScope(agentId: string | AnyPgColumn): WakeScope {
  return {
    agentId,
    conversationKind: conversations.kind,
    isReplyInThreadFollowed,
    isTaskOf: isWorkroomOfTaskOf(agentId),
    isTaskAsking: isWorkroomOfTaskAsking(agentId),
    isTaskRunnable: sql`(${conversations.kind} = 'task' AND EXISTS (SELECT 1 FROM ${tasks}
      WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.assigneeId} = ${agentId}
        AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing}))))`,
    isWaitingEvent: sql`(${conversations.kind} = 'task' AND EXISTS (SELECT 1 FROM ${tasks}
      WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.status} = 'waiting'
        AND ${tasks.waitingForId} = ${agentId} AND ${tasks.waitingEventId} = ${messages.id}))`,
    isWatchedByMember: isWatchedByMemberSubquery(agentId),
  };
}

/**
 * True for the owner's decision of a request the agent asked in a message (messages/ownerRequests.ts): it names the
 * agent, and wakes it wherever it asked, whether or not it still follows the thread. A person's, so hop 0.
 */
const isRequestDecisionFor = (agentId: string | AnyPgColumn | SQL): SQL =>
  sql`(${messages.kind} = 'event' AND ${messages.metadata} ? ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} AND ${agentId} = ANY(${messages.mentions}))`;

function chatOrWatchedWake(scope: WakeScope): SQL {
  return sql`(
    ${isRequestDecisionFor(scope.agentId)} OR
    (${messages.kind} = 'chat'
      AND ${messages.senderId} <> ${scope.agentId}
      AND NOT (${wakesAssignee} AND ${scope.isTaskOf})
      AND (${scope.conversationKind} = 'dm'
        OR ${scope.agentId} = ANY(${messages.mentions})
        OR (${scope.isReplyInThreadFollowed} AND ${topicSenderIsHuman} AND NOT ${isPassedToTask})
        OR ${scope.isTaskOf}
        OR ${scope.isTaskAsking}))
    OR (${isPassedReply} AND ${messages.senderId} <> ${scope.agentId} AND ${scope.isTaskOf})
    OR (${messages.kind} = 'chat'
      AND ${scope.isWatchedByMember}
      AND ${topicSenderIsHuman}))`;
}

function taskChangeWake(scope: WakeScope): SQL {
  return sql`(
    (${messages.kind} IN ('event', 'chat')
      AND ${wakesAssignee}
      AND ${scope.isTaskRunnable})
    OR (${messages.kind} = 'event'
      AND ${scope.isWaitingEvent}))`;
}

/**
 * True for the question a Task asks the agent, for as long as the Task waits for its answer to it.
 * For a query with `messages` and its conversation as `conversations` in scope.
 */
export function isQuestionFor(agentId: string | AnyPgColumn): SQL {
  return subqueryWakeScope(agentId).isWaitingEvent;
}

function needsAgentInScope(scope: WakeScope, wakeDepthLimit: number): SQL {
  const taskDepthLimit = Math.max(wakeDepthLimit, taskWakeDepthLimit(wakeDepthLimit));
  return sql`((${messages.wakeDepth} < ${wakeDepthLimit} AND ${chatOrWatchedWake(scope)})
    OR (${messages.wakeDepth} < ${taskDepthLimit} AND ${taskChangeWake(scope)})
    OR ${isOwnWake(scope.agentId)})`;
}

/**
 * True for a message that wakes the agent unless it lies too deep in a chain of agents waking agents,
 * whatever the agent has seen so far. For a query with `messages`, its conversation as `conversations`
 * and the agent's `read_states` row (left-joined) in scope.
 *
 * - Chat written by someone else: a direct message, a mention, a person's reply
 *   in a thread the agent follows, or anything said in the workroom of a Task
 *   the agent has or that waits for the agent's answer. Anything else in a
 *   channel only adds to its unread, and so does another agent's reply in a
 *   followed thread that does not name it (T-952): many agents following one
 *   thread would otherwise each be woken by every reply of every other.
 * - A person's reply in a thread passed to the Task that reports there (messages/passToTask.ts, T-1097): the event
 *   that carries it into the workroom wakes whoever has the Task as chat there does, and the reply itself wakes no
 *   follower of the thread.
 * - A person's new message in a channel the agent watches, whoever it names.
 * - The owner's decision of a request the agent asked in a message (T-1027), wherever it asked.
 * - What happened to a Task the agent has, unless the Task's own Run did it,
 *   while the Task is the agent's to work on: in progress, or to do with
 *   nothing holding it up. Before that it waits, and wakes the agent when the
 *   Task gets there. Being given a Task is such an event, and muting does not hide it.
 *   The brief a Task is made with, and what is asked when it is reopened, are chat
 *   that goes by this rule for whoever has the Task, and not by the one above: they
 *   wait with the Task, and reach its session also when the agent wrote them itself.
 * - The question a Task asks the agent, for as long as it is the one the Task
 *   waits for: asked again, of someone else, or no longer waited for, the event
 *   wakes nobody, so an agent that had no free slot is not woken for nothing later.
 *   Reading it elsewhere does not settle it (obligations/owed.ts).
 */
export function wouldWake(agentId: string | AnyPgColumn): SQL {
  const scope = subqueryWakeScope(agentId);
  return sql`(${chatOrWatchedWake(scope)} OR ${taskChangeWake(scope)})`;
}

/**
 * True for what happened to a Task that wakes the agent, the last two rules of `wouldWake`: what whoever has the
 * Task has to hear of (`wakes_assignee`: being given it, an answer, nothing holding it up any more, its brief,
 * what is asked when it is reopened, a change by someone else), and the question it asks the agent. These may wake
 * an agent further along a chain of agents than anything else (`taskWakeDepthLimit`). Only the Task's assignee and
 * the agent it asks: whoever else a brief names is woken by the mention, and goes by the limit for chat.
 */
export function isTaskChangeFor(agentId: string | AnyPgColumn): SQL {
  return taskChangeWake(subqueryWakeScope(agentId));
}

/** True for the event that brings the agent back at a time it set itself: wherever it is, and however the Task there stands. */
export const isOwnWake = (agentId: string | AnyPgColumn | SQL): SQL =>
  sql`(${messages.kind} = 'event' AND ${messages.senderId} = ${agentId} AND ${selfWakeMetadata})`;

/**
 * True for a return of a wake the agent set with a rule (`pier wake --every`): an own wake (`isOwnWake`) whose
 * `wake` number names a row with `every`. Not a wake that comes due once, nor what a Task's pull request did, which
 * comes as an own wake while the Task waits (tasks/prWatch.ts) but names no wake.
 */
export const isOwnEveryWake = (agentId: string | AnyPgColumn | SQL): SQL =>
  sql`(${isOwnWake(agentId)} AND EXISTS (SELECT 1 FROM ${wakes} WHERE ${wakes.agentId} = ${messages.senderId}
    AND ${wakes.wakeNumber}::text = ${messages.metadata} ->> 'wake' AND ${wakes.every} IS NOT NULL))`;

/**
 * True for a message that should wake the agent, whatever the agent has seen so far. Scope as for `wouldWake`.
 *
 * - What `wouldWake` says, but not at the end of a chain of agents waking agents: a message whose
 *   `wake_depth` has reached the limit wakes nobody. A person's message is depth 0.
 * - What happened to a Task (`isTaskChangeFor`) goes on waking further, up to `taskWakeDepthLimit`.
 * - The agent's own wake, at any depth: whether it may have one more was decided when it set it,
 *   and what was announced in the conversation then happens.
 */
export function needsAgent(agentId: string | AnyPgColumn, wakeDepthLimit: number): SQL {
  return needsAgentInScope(subqueryWakeScope(agentId), wakeDepthLimit);
}

/** A turn that failed before it finished, to be done again: see `runs.retry_through`. */
export interface Retry {
  /** Where the failed turn began: what it was given came after this. */
  readonly from: number;
  /** How far into the conversation the failed turn had been given. */
  readonly through: number;
  /** Why it failed. */
  readonly reason: string;
  /** The Run whose turn failed: what it was given is what the turn done again answers (wakeTraces.ts). */
  readonly runId?: string;
}

export interface Need {
  readonly agentId: string;
  readonly conversationId: string;
  /** The Task whose workroom the conversation is, when the agent has that Task: its own Run serves the need. */
  readonly taskId: string | null;
  /** When the oldest message that needs the agent there was sent, or when the turn to be done again failed. */
  readonly since: Date;
  /** Set when a turn here failed and is to be done again. */
  readonly retry?: Retry;
  /**
   * The messages that need the agent there and that it is not done with, oldest first: all of them.
   * Only for the record of what became of them (wakeTraces.ts).
   */
  readonly causes: readonly NeedCause[];
}

export interface NeedCause {
  readonly id: string;
  readonly convSeq: number;
  /** For an event that carries a person's reply into a Task's workroom: the reply's id, so that its record says what waits. */
  readonly carries?: string;
}

/**
 * True when a failed turn of the Run in scope as `runs` is still its agent's to do: it was for no Task, or for one the
 * agent has that is in progress, or to do with nothing holding it up. While the Task is none of these, only when
 * something the turn was given needs the agent as the Task stands, such as what someone said there while it waits or
 * after it was closed, or that a question the Task still waits on went unanswered (obligations/recall.ts), which is
 * handed even while it waits. What was given before the Task last left its agent's hands or came back to them is
 * dropped by that change (`dropRetriesOfTask`). With `conversations` and the agent's `read_states` row in scope.
 */
const turnStillTheirs = (wakeDepthLimit: number): SQL => sql`(${runs.taskId} IS NULL OR EXISTS (SELECT 1 FROM ${tasks}
  WHERE ${tasks.id} = ${runs.taskId} AND ${tasks.assigneeId} = ${runs.agentId}
    AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing})))
  OR (${isWorkroomOfTaskOf(runs.agentId)} AND EXISTS (SELECT 1 FROM ${messages}
    WHERE ${messages.conversationId} = ${runs.targetConversationId} AND ${messages.convSeq} > coalesce(${runs.turnFrom}, 0)
      AND ${messages.convSeq} <= ${runs.retryThrough} AND (${needsAgent(runs.agentId, wakeDepthLimit)}
        OR (${messages.metadata} ? ${sql.raw(`'${UNANSWERED_KEY}'`)} AND ${questionOpen(sql`${messages.metadata} ->> ${sql.raw(`'${UNANSWERED_KEY}'`)}`)})))))`;

/** True while the question with the id `questionId` (text) is still owed an answer: not answered, asked anew or no longer waited on. */
const questionOpen = (questionId: SQL): SQL => sql`EXISTS (SELECT 1 FROM ${obligations} AS "q"
  WHERE "q"."cause_id" = (${questionId})::uuid AND "q"."kind" = 'answer' AND "q"."settled_at" IS NULL)`;

/**
 * True when what the failed turn of the Run in scope as `runs` was given that calls on its agent asked a question again,
 * or told of one left unanswered (obligations/recall.ts), and every such question has ended since: it was answered,
 * asked anew or no longer waited on. Not when only the row of what told of it was settled, as a reply in the workroom
 * settles it while the question stands (Codex on PR #606). A row held for the hops behind it calls on nobody. Done again
 * for that alone, the turn would be for nothing (T-1136:65, T-1136:71); failures.ts `dropSpentRetries` drops it for good.
 */
export function onlyRecallsSettled(wakeDepthLimit: number): SQL {
  const owedFor = sql`${obligations} JOIN ${messages} AS "m" ON "m"."id" = ${obligations.causeId}`;
  const given = sql`${obligations.debtorId} = ${runs.agentId} AND ${obligations.conversationId} = ${runs.targetConversationId}
    AND ${obligations.causeSeq} > coalesce(${runs.turnFrom}, 0) AND ${obligations.causeSeq} <= ${runs.retryThrough}`;
  const recall = sql`("m"."metadata" ? ${sql.raw(`'${REMINDS_KEY}'`)} OR "m"."metadata" ? ${sql.raw(`'${UNANSWERED_KEY}'`)})`;
  const recalled = sql`coalesce("m"."metadata" ->> ${sql.raw(`'${REMINDS_KEY}'`)}, "m"."metadata" ->> ${sql.raw(`'${UNANSWERED_KEY}'`)})`;
  return sql`(EXISTS (SELECT 1 FROM ${owedFor} WHERE ${given} AND ${recall})
    AND NOT EXISTS (SELECT 1 FROM ${owedFor}
      WHERE ${given} AND ${withinHopsSql(wakeDepthLimit)} AND (NOT ${recall} OR ${questionOpen(recalled)})))`;
}

/**
 * Every failed turn still to be done again, one per agent, conversation and Task: the furthest-reaching.
 * Measured against what the agent was given (`last_delivered_seq`) alone, never against what it read:
 * a turn usually reads its own conversation, and then nothing there would be unread to wake it again.
 */
async function findRetries(db: DbPool, wakeDepthLimit: number): Promise<(Need & { readonly retry: Retry })[]> {
  const found = await db
    .selectDistinctOn([runs.agentId, runs.targetConversationId, runs.taskId], {
      runId: runs.id,
      agentId: runs.agentId,
      // The joined conversation's id: the Run's, which the inner join makes sure is there.
      conversationId: conversations.id,
      taskId: runs.taskId,
      from: sql<number>`coalesce(${runs.turnFrom}, 0)`.mapWith(Number),
      through: sql<number>`${runs.retryThrough}`.mapWith(Number),
      reason: runs.failureReason,
      endedAt: runs.endedAt,
      startedAt: runs.startedAt,
    })
    .from(runs)
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, readStateOf(runs.agentId))
    .where(
      and(
        isNotNull(runs.retryThrough),
        gt(runs.retryThrough, sql`coalesce(${readStates.lastDeliveredSeq}, 0)`),
        isNotArchived,
        visibleTo(runs.agentId),
        // Nor is an archived agent's failed turn done again; the archive dropped them, this is for the record.
        sql`NOT EXISTS (SELECT 1 FROM ${actors} WHERE ${actors.id} = ${runs.agentId} AND ${actors.archivedAt} IS NOT NULL)`,
        turnStillTheirs(wakeDepthLimit),
        sql`NOT ${onlyRecallsSettled(wakeDepthLimit)}`,
        // What a Run outside the Task was given in a workroom that has since become the agent's own is the Task's Run's now.
        sql`(${runs.taskId} IS NOT NULL OR NOT ${isWorkroomOfTaskOf(runs.agentId)})`,
      ),
    )
    // The last to fail, when they were given as much: its reason is the one to tell.
    .orderBy(runs.agentId, runs.targetConversationId, runs.taskId, desc(runs.retryThrough), desc(runs.endedAt));
  return found.map((row) => ({
    agentId: row.agentId,
    conversationId: row.conversationId,
    taskId: row.taskId,
    since: row.endedAt ?? row.startedAt,
    retry: { from: row.from, through: row.through, reason: row.reason ?? "no reason given", runId: row.runId },
    causes: [],
  }));
}

/**
 * Every agent and conversation where the agent owes a response that may be handed over now (obligations/owed.ts), or
 * where a turn failed and is to be done again, longest waiting first. A failed turn leaves what it was handed owed, so
 * its rows bring it back; a turn that failed after it answered what woke it has none, and is done again all the same.
 */
export async function findNeeds(db: DbPool, wakeDepthLimit: number): Promise<Need[]> {
  const owed: Need[] = await findOwed(db, wakeDepthLimit);
  const retries = await findRetries(db, wakeDepthLimit);
  if (retries.length === 0) return owed.toSorted(longestWaitingFirst);
  const needs = [...owed];
  for (const retry of retries) {
    const at = needs.findIndex((need) => need.agentId === retry.agentId && need.conversationId === retry.conversationId);
    const same = needs[at];
    if (same === undefined) needs.push(retry);
    else needs[at] = { ...same, since: same.since < retry.since ? same.since : retry.since, retry: retry.retry };
  }
  return needs.toSorted(longestWaitingFirst);
}

const longestWaitingFirst = (a: Need, b: Need): number =>
  a.since.getTime() - b.since.getTime() ||
  (a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0) ||
  (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);

