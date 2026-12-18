/**
 * Which messages need an agent, and which agents therefore need a Run
 * (docs/DESIGN.md §4.5).
 *
 * Nothing is stored about a wake that a decision reads. What needs an agent is worked out from the
 * messages and the agent's `read_states` each time it is asked, so a message
 * that arrives while the server is down, the daemon is offline or every slot is
 * taken is found by the next pass like any other. What became of it is recorded for people
 * to look at (wakeTraces.ts), and read by nothing here. No wake table exists: the one thing stored is the due time
 * of a wake the agent set itself (wakes/wakes.ts), and once due that too is only a message in the conversation.
 *
 * What wakes an agent (`wouldWake` has the exact rules): a direct message, an `@` mention, a Task it is given and what
 * is said in that Task's workroom, a person's reply in a thread it follows or where its Task reports (messages/passToTask.ts),
 * and a person's new top-level message in a channel it watches (conversations/attention.ts). Any other channel message
 * wakes nobody and only adds to its unread; the first turn of its next wake states that as one line of fact, "`#x` has
 * N unread messages" (composeDelivery.ts).
 */

import { and, desc, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { REQUEST_DECISION_KEY } from "../messages/requestStanding.ts";
import { heldUpByNothing } from "../tasks/dependencies.ts";

/**
 * How far the agent is done with a conversation: what it read itself, or what a
 * turn that ended well was given. For a query that has the agent's `read_states`
 * row left-joined. The question a Task asks the agent is the exception: see `unhandledBy`.
 */
export const handledSeq: SQL<number> = sql<number>`GREATEST(coalesce(${readStates.lastReadSeq}, 0), coalesce(${readStates.lastDeliveredSeq}, 0))`;

/** How far turns of the agent that ended well were given the conversation, whatever it read. Scope as for `handledSeq`. */
export const deliveredSeq: SQL<number> = sql<number>`coalesce(${readStates.lastDeliveredSeq}, 0)`;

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

const wakesAssignee: SQL = sql`${messages.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb`;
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
 * How the per-conversation and per-membership facts used by the wake rules are read in a query: either through
 * correlated subqueries (for callers that check one message or one conversation) or from columns already joined
 * once per `(agent, conversation)` pair (for `findUnreadNeeds`).
 *
 * Every boolean expression in this scope must evaluate to `true` or `false`, never NULL: `chatOrWatchedWake`
 * negates `wakesAssignee AND isTaskOf`, where NULL would wrongly suppress a mention on an unassigned Task.
 */
interface WakeScope {
  readonly agentId: string | AnyPgColumn | SQL;
  readonly conversationKind: AnyPgColumn | SQL;
  /** How far the agent read the conversation or was given it (`handledSeq`). */
  readonly handledSeq: SQL;
  /** How far it was given the conversation alone (`last_delivered_seq`). */
  readonly deliveredSeq: SQL;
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
    handledSeq,
    deliveredSeq,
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
 * True for a message the agent is not done with. What it read or was given it is done with, except the question
 * a Task asks it: that one only a turn of its in the Task's workroom handles, by being given it. Read in another
 * session, as when the agent looks at how the Task stands from one of its own, it still waits for an answer.
 */
function unhandledInScope(scope: WakeScope): SQL {
  return sql`(${messages.convSeq} > ${scope.handledSeq}
    OR (${messages.convSeq} > ${scope.deliveredSeq} AND ${scope.isWaitingEvent}))`;
}

/**
 * True for a message in the conversation in scope as `conversations` that the agent is not done with
 * (`unhandledInScope`). For a query with the agent's `read_states` row left-joined.
 */
export function unhandledBy(agentId: string | AnyPgColumn): SQL {
  return unhandledInScope(subqueryWakeScope(agentId));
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
 *   Reading it elsewhere does not settle it (`unhandledBy`).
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
 * after it was closed. What was given before the Task last left its agent's hands or came back to them is dropped by that change
 * (`dropRetriesOfTask`). With `conversations` and the agent's `read_states` row in scope.
 */
const turnStillTheirs = (wakeDepthLimit: number): SQL => sql`(${runs.taskId} IS NULL OR EXISTS (SELECT 1 FROM ${tasks}
  WHERE ${tasks.id} = ${runs.taskId} AND ${tasks.assigneeId} = ${runs.agentId}
    AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing})))
  OR (${isWorkroomOfTaskOf(runs.agentId)} AND EXISTS (SELECT 1 FROM ${messages}
    WHERE ${messages.conversationId} = ${runs.targetConversationId} AND ${messages.convSeq} > coalesce(${runs.turnFrom}, 0)
      AND ${messages.convSeq} <= ${runs.retryThrough} AND ${needsAgent(runs.agentId, wakeDepthLimit)})))`;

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
      conversationId: runs.targetConversationId,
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
 * Every agent and conversation with a message that needs the agent and that it is not done with, or a turn
 * there to be done again, longest waiting first.
 */
export async function findNeeds(db: DbPool, wakeDepthLimit: number): Promise<Need[]> {
  const unread = await findUnreadNeeds(db, wakeDepthLimit);
  const retries = await findRetries(db, wakeDepthLimit);
  if (retries.length === 0) return unread;
  const needs = [...unread];
  for (const retry of retries) {
    const at = needs.findIndex((need) => need.agentId === retry.agentId && need.conversationId === retry.conversationId);
    const same = needs[at];
    if (same === undefined) needs.push(retry);
    else needs[at] = { ...same, since: same.since < retry.since ? same.since : retry.since, retry: retry.retry };
  }
  return needs.toSorted(
    (a, b) =>
      a.since.getTime() - b.since.getTime() ||
      (a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0) ||
      (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0),
  );
}

const scopedAgentId = sql`"scoped"."agent_id"`;
const scopedWakeScope: WakeScope = {
  agentId: scopedAgentId,
  conversationKind: sql`"scoped"."conv_kind"`,
  handledSeq: sql`"scoped"."handled_seq"`,
  deliveredSeq: sql`"scoped"."delivered_seq"`,
  isReplyInThreadFollowed: sql`("scoped"."conv_kind" = 'thread' AND "scoped"."following" AND ${messages.convSeq} > "scoped"."replies_wake_after_seq")`,
  isTaskOf: sql`"scoped"."is_task_of"`,
  isTaskAsking: sql`"scoped"."is_task_asking"`,
  isTaskRunnable: sql`"scoped"."is_task_runnable"`,
  isWaitingEvent: sql`coalesce("scoped"."is_task_asking" AND "scoped"."waiting_event_id" = ${messages.id}, false)`,
  isWatchedByMember: sql`coalesce("scoped"."watch_from_seq" IS NOT NULL AND ${messages.convSeq} > "scoped"."watch_from_seq", false)`,
};

interface UnreadNeedRow {
  readonly agent_id: string;
  readonly conversation_id: string;
  readonly task_id: string | null;
  readonly since: Date | string;
  readonly causes: readonly NeedCause[] | string;
}

/**
 * Builds the SQL query for `findUnreadNeeds`. Exported so real-PostgreSQL plan tests can run `EXPLAIN`
 * against the exact statement executed in production.
 *
 * Instead of scanning `actors CROSS JOIN conversations` and running correlated subqueries per message,
 * this materializes `open_conversations`, `conv_read_states`, and `message_targets` (mentions and
 * self-wakes rolled up to `max(conv_seq)` per `(agent, conversation)`) once, gathers narrow deduplicated
 * `(agent_id, conversation_id)` candidates from every wake source, joins per-conversation state once in
 * `scoped`, and computes `since` and `causes` in a single `LATERAL` pass over `messages` using the
 * shared `needsAgentInScope` rules.
 */
export function unreadNeedsQuery(wakeDepthLimit: number): SQL {
  const candidateAgentId = sql`"candidates"."agent_id"`;
  // `wake_from_seq` bounds the scan of a conversation from below; `unhandledInScope` then says exactly which messages count.
  const needed = sql`${messages.conversationId} = "scoped"."conversation_id" AND ${messages.convSeq} > "scoped"."wake_from_seq"
    AND ${unhandledInScope(scopedWakeScope)} AND ${needsAgentInScope(scopedWakeScope, wakeDepthLimit)}`;
  const isTaskAsking = sql`coalesce(${tasks.id} IS NOT NULL AND ${tasks.status} = 'waiting' AND ${tasks.waitingForId} = ${candidateAgentId}, false)`;
  // Where what the agent is not done with may begin: what it was given, in a Task's workroom that asks it a question, since
  // reading that question elsewhere does not settle it; elsewhere what it read or was given.
  const wakeFromSeq = sql`CASE WHEN ${isTaskAsking} THEN coalesce("rs"."delivered_seq", 0) ELSE coalesce("rs"."handled_seq", 0) END`;
  const selfWakeJson = JSON.stringify(SELF_WAKE);

  return sql`
    WITH "agents" AS MATERIALIZED (
      SELECT ${actors.id} AS "id"
      FROM ${actors}
      -- An archived agent is woken by nothing (actors/agentArchive.ts).
      WHERE ${actors.kind} = 'agent' AND ${actors.archivedAt} IS NULL
    ),
    "open_conversations" AS MATERIALIZED (
      -- Read once so candidate branches do not fall back to per-row PK probes if \`agents\` is underestimated.
      SELECT ${conversations.id} AS "id", ${conversations.kind} AS "kind", ${conversations.lastSeq} AS "last_seq"
      FROM ${conversations}
      WHERE ${conversations.archivedAt} IS NULL
    ),
    "conv_read_states" AS MATERIALIZED (
      -- Read once across Branches 2, 3, 5 and \`scoped\`. Any LEFT JOIN against this CTE must coalesce
      -- \`handled_seq\` to 0 AFTER the join so agents with no \`read_states\` row still wake.
      SELECT
        ${readStates.actorId} AS "actor_id",
        ${readStates.targetId} AS "target_id",
        GREATEST(${readStates.lastReadSeq}, ${readStates.lastDeliveredSeq}) AS "handled_seq",
        ${readStates.lastDeliveredSeq} AS "delivered_seq",
        ${readStates.following} AS "following",
        coalesce(${readStates.repliesWakeAfterSeq}, 0) AS "replies_wake_after_seq"
      FROM ${readStates}
      WHERE ${readStates.targetKind} = 'conv'
    ),
    "message_targets" AS MATERIALIZED (
      -- Scan \`messages\` once for mentions and self-wakes before joining \`agents\`, filtering self-mentions
      -- directly on \`target.actor_id\` so the planner cannot nest \`messages\` under \`agents\` even when
      -- \`actors.archived_at\` has no statistics. Rolling up to \`max(conv_seq)\` only filters candidates;
      -- \`scoped\` + \`LATERAL\` still computes \`since\` and ordered \`causes\` from every qualifying message.
      SELECT
        "target"."actor_id" AS "agent_id",
        "m"."conversation_id" AS "conversation_id",
        max("m"."conv_seq") AS "max_conv_seq"
      FROM (
        SELECT "msg"."conversation_id", "msg"."conv_seq", "msg"."sender_id", "msg"."kind", "msg"."mentions", "msg"."metadata"
        FROM ${messages} AS "msg"
        WHERE ("msg"."kind" = 'chat' AND cardinality("msg"."mentions") > 0 AND "msg"."wake_depth" < ${wakeDepthLimit})
           OR ("msg"."kind" = 'event' AND "msg"."metadata" @> ${selfWakeJson}::jsonb)
           -- The owner's decision of a request names the agent that asked (messages/ownerRequests.ts).
           OR ("msg"."kind" = 'event' AND "msg"."metadata" ? ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} AND "msg"."wake_depth" < ${wakeDepthLimit})
      ) AS "m"
      CROSS JOIN LATERAL unnest(
        CASE
          WHEN "m"."kind" = 'chat' OR "m"."metadata" ? ${sql.raw(`'${REQUEST_DECISION_KEY}'`)} THEN "m"."mentions"
          ELSE ARRAY["m"."sender_id"]
        END
      ) AS "target"("actor_id")
      WHERE "m"."kind" = 'event' OR "m"."sender_id" <> "target"."actor_id"
      GROUP BY "target"."actor_id", "m"."conversation_id"
    ),
    "candidates" AS (
      -- 1. DM members and agents watching open channels.
      SELECT "cm"."actor_id" AS "agent_id", "cm"."conversation_id" AS "conversation_id"
      FROM ${conversationMembers} AS "cm"
      INNER JOIN "agents" AS "a" ON "a"."id" = "cm"."actor_id"
      INNER JOIN "open_conversations" AS "c" ON "c"."id" = "cm"."conversation_id"
      WHERE "c"."kind" = 'dm'
         OR ("c"."kind" IN ('channel', 'private') AND "cm"."watch_from_seq" IS NOT NULL AND "c"."last_seq" > "cm"."watch_from_seq")

      UNION

      -- 2. Followed threads with replies after the agent's cursor and unfollow watermark.
      SELECT "rs"."actor_id" AS "agent_id", "rs"."target_id" AS "conversation_id"
      FROM "conv_read_states" AS "rs"
      INNER JOIN "agents" AS "a" ON "a"."id" = "rs"."actor_id"
      INNER JOIN "open_conversations" AS "c" ON "c"."id" = "rs"."target_id" AND "c"."kind" = 'thread'
      WHERE "rs"."following" = true
        AND "c"."last_seq" > GREATEST("rs"."handled_seq", "rs"."replies_wake_after_seq")

      UNION

      -- 3. Task assignees: active Tasks, or waiting / closed Tasks that received another actor's chat after the cursor.
      SELECT "t"."assignee_id" AS "agent_id", "t"."workroom_conversation_id" AS "conversation_id"
      FROM ${tasks} AS "t"
      INNER JOIN "agents" AS "a" ON "a"."id" = "t"."assignee_id"
      INNER JOIN "open_conversations" AS "c" ON "c"."id" = "t"."workroom_conversation_id" AND "c"."kind" = 'task'
      LEFT JOIN "conv_read_states" AS "rs"
        ON "rs"."actor_id" = "t"."assignee_id" AND "rs"."target_id" = "c"."id"
      WHERE "c"."last_seq" > coalesce("rs"."handled_seq", 0)
        AND (
          "t"."status" IN ('in_progress', 'todo')
          OR EXISTS (
            SELECT 1 FROM ${messages} AS "m"
            WHERE "m"."conversation_id" = "c"."id"
              AND "m"."conv_seq" > coalesce("rs"."handled_seq", 0)
              AND ("m"."kind" = 'chat' OR ("m"."kind" = 'event' AND "m"."metadata" ? ${sql.raw(`'${PASSED_REPLY_KEY}'`)}))
              AND "m"."sender_id" <> "t"."assignee_id"
              AND "m"."wake_depth" < ${wakeDepthLimit}
          )
        )

      UNION

      -- 4. Tasks waiting on an agent's answer.
      SELECT "t"."waiting_for_id" AS "agent_id", "t"."workroom_conversation_id" AS "conversation_id"
      FROM ${tasks} AS "t"
      INNER JOIN "agents" AS "a" ON "a"."id" = "t"."waiting_for_id"
      WHERE "t"."status" = 'waiting' AND "t"."waiting_for_id" IS NOT NULL

      UNION

      -- 5. Unread mentions and self-wakes from the single materialized scan of \`messages\`.
      SELECT "mt"."agent_id" AS "agent_id", "mt"."conversation_id" AS "conversation_id"
      FROM "message_targets" AS "mt"
      INNER JOIN "agents" AS "a" ON "a"."id" = "mt"."agent_id"
      LEFT JOIN "conv_read_states" AS "rs"
        ON "rs"."actor_id" = "mt"."agent_id" AND "rs"."target_id" = "mt"."conversation_id"
      WHERE "mt"."max_conv_seq" > coalesce("rs"."handled_seq", 0)
    ),
    "scoped" AS (
      SELECT
        ${candidateAgentId} AS "agent_id",
        ${conversations.id} AS "conversation_id",
        ${conversations.kind} AS "conv_kind",
        coalesce("rs"."handled_seq", 0) AS "handled_seq",
        coalesce("rs"."delivered_seq", 0) AS "delivered_seq",
        ${wakeFromSeq} AS "wake_from_seq",
        coalesce("rs"."following", false) AS "following",
        coalesce("rs"."replies_wake_after_seq", 0) AS "replies_wake_after_seq",
        CASE WHEN ${conversations.kind} IN ('channel', 'private') THEN (
          SELECT "watch_cm"."watch_from_seq"
          FROM ${conversationMembers} AS "watch_cm"
          WHERE "watch_cm"."conversation_id" = ${conversations.id}
            AND "watch_cm"."actor_id" = ${candidateAgentId}
        ) END AS "watch_from_seq",
        coalesce(${tasks.id} IS NOT NULL AND ${tasks.assigneeId} = ${candidateAgentId}, false) AS "is_task_of",
        ${isTaskAsking} AS "is_task_asking",
        CASE WHEN ${tasks.id} IS NOT NULL AND ${tasks.assigneeId} = ${candidateAgentId} THEN ${tasks.id} ELSE NULL END AS "task_id",
        ${tasks.waitingEventId} AS "waiting_event_id",
        coalesce(
          ${tasks.id} IS NOT NULL
            AND ${tasks.assigneeId} = ${candidateAgentId}
            AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing})),
          false
        ) AS "is_task_runnable"
      FROM "candidates"
      INNER JOIN ${conversations} ON ${conversations.id} = "candidates"."conversation_id"
      INNER JOIN ${conversations} AS "root" ON ${isRootOfConversation}
      LEFT JOIN "conv_read_states" AS "rs"
        ON "rs"."actor_id" = ${candidateAgentId} AND "rs"."target_id" = ${conversations.id}
      LEFT JOIN ${tasks} ON ${conversations.kind} = 'task' AND ${tasks.workroomConversationId} = ${conversations.id}
      WHERE ${isNotArchived}
        AND ${conversations.lastSeq} > ${wakeFromSeq}
        AND ${visibleTo(candidateAgentId)}
    )
    SELECT
      "scoped"."agent_id",
      "scoped"."conversation_id",
      "scoped"."task_id",
      "agg"."since",
      "agg"."causes"
    FROM "scoped"
    INNER JOIN LATERAL (
      SELECT
        min(${messages.createdAt}) AS "since",
        coalesce(json_agg(json_strip_nulls(json_build_object('id', ${messages.id}, 'convSeq', ${messages.convSeq},
          'carries', CASE WHEN ${messages.kind} = 'event' THEN ${messages.metadata} ->> ${sql.raw(`'${PASSED_REPLY_KEY}'`)} END))
          ORDER BY ${messages.convSeq}), '[]'::json) AS "causes"
      FROM ${messages}
      WHERE ${needed}
      HAVING count(*) > 0
    ) AS "agg" ON true
    ORDER BY "agg"."since" ASC, "scoped"."conversation_id" ASC, "scoped"."agent_id" ASC
  `;
}

/** Finds every `(agent, conversation)` pair with an unhandled message that needs the agent. */
async function findUnreadNeeds(db: DbPool, wakeDepthLimit: number): Promise<Need[]> {
  const result = (await db.execute(unreadNeedsQuery(wakeDepthLimit))) as { readonly rows: readonly UnreadNeedRow[] };

  return result.rows.map((row) => ({
    agentId: row.agent_id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    since: row.since instanceof Date ? row.since : new Date(row.since),
    causes: typeof row.causes === "string" ? (JSON.parse(row.causes) as readonly NeedCause[]) : row.causes,
  }));
}
