/**
 * What Pier hands over to agents (T-1136): the open rows of who owes a response (record.ts) that may be handed over
 * now, by agent and conversation. The orchestrator's every pass reads them afresh, so a row written while the server
 * is down, the daemon is offline or every slot is taken is found by the next pass like any other. Nothing here looks at
 * what an agent has read: only a turn that ends well, an answer, a handover or the end of what the row was for
 * settles it (settle.ts).
 */

import { and, eq, gt, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import { AT_WORK_RUN_STATUSES, type ObligationKind, type ObligationReason, type ObligationSettlement } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, messages, obligations, readStates, runs, tasks } from "../db/schema.ts";
import { dropSpentRetries } from "../runs/failures.ts";
import { findRetries, isPassedOn, isWatchedTopic, PASSED_REPLY_KEY } from "../runs/wake.ts";
import { WAITS_SINCE_KEY, waitsSinceSql } from "../tasks/asks.ts";
import { heldUpByNothing } from "../tasks/dependencies.ts";
import { hopLimitFor, REMINDS_KEY, UNANSWERED_KEY, withinHops } from "./owedBy.ts";
import { settleReadByPeople } from "./readByPeople.ts";

/** Who sent the message a row is owed for; `actors` is who owes it. */
const sender = alias(actors, "cause_sender");

/** How long settled rows are kept, for the record. */
export const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** How a turn or an answer of the debtor's own settles a row. */
const DONE_WITH = ["given", "read", "answered"] as const satisfies readonly ObligationSettlement[];

/** An open row, with what decides whether it is handed over now. */
export interface OpenRow {
  readonly debtorId: string;
  readonly conversationId: string;
  readonly causeId: string;
  readonly causeSeq: number;
  readonly kind: ObligationKind;
  readonly reason: ObligationReason;
  readonly depth: number;
  /** An answer handed over, or a turn its Run read in the turn now in flight, which settles it as it ends well. */
  readonly given: boolean;
  /** For a change to a Task: it is for its debtor to act on now (`changeStands`). */
  readonly changeStands: boolean;
}

/** Why an open row is not handed over now, or undefined when it is. */
export function heldBecause(row: OpenRow, wakeDepthLimit: number): "hops" | "task" | "given" | undefined {
  if (!withinHops(row.reason, row.depth, wakeDepthLimit)) return "hops";
  if (row.reason === "task_change" && !row.changeStands) return "task";
  if (row.given) return "given";
  return undefined;
}

/** True for a turn row its Run read in the turn now in flight (settle.ts `markRead`): that turn has it already. */
const readInFlight: SQL<boolean> = sql<boolean>`(${obligations.kind} = 'turn' AND EXISTS (SELECT 1 FROM ${runs}
  WHERE ${runs.id} = ${obligations.givenRunId} AND ${inArray(runs.status, [...AT_WORK_RUN_STATUSES])}))`;

/** True when the conversation is the workroom of a Task that is `debtorId`'s to work on now, or waits for what they asked. */
export const taskWorkable = (debtorId: string | AnyPgColumn, conversationId: AnyPgColumn): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId}
    AND ${tasks.assigneeId} = ${debtorId}
    AND (${tasks.status} IN ('in_progress', 'waiting') OR (${tasks.status} = 'todo' AND ${heldUpByNothing})))`;

/**
 * True for a change to a Task, in scope as `obligations`, that its debtor is to act on now. While the Task waits, that is
 * what came after it began to (T-1155): an answer to one of its questions, what became of its pull request, a question
 * left unanswered, the Task handed on. Not what came before, which whoever had it wait was done with or put away, nor
 * what the debtor itself says it waits for now, or an agent that asks from another session would be woken by its own question.
 */
const changeStands = (): SQL<boolean> =>
  sql<boolean>`(${taskWorkable(obligations.debtorId, obligations.conversationId)} AND NOT EXISTS (SELECT 1 FROM ${tasks}
    WHERE ${tasks.workroomConversationId} = ${obligations.conversationId} AND ${tasks.status} = 'waiting'
      AND (${obligations.causeSeq} <= ${waitsSinceSql(tasks)} OR EXISTS (SELECT 1 FROM ${messages} AS "cause"
        WHERE "cause"."id" = ${obligations.causeId} AND "cause"."sender_id" = ${obligations.debtorId} AND "cause"."metadata" ? ${sql.raw(`'${WAITS_SINCE_KEY}'`)}))))`;

/** True for a row, in scope as `obligations`, unless it is a change to a Task that its debtor is not to act on yet: `heldBecause` "task" in SQL. */
export const notHeldByItsTask = (): SQL<boolean> => sql<boolean>`(${obligations.reason} <> 'task_change' OR ${changeStands()})`;

/** True for a row, in scope as `obligations`, that is not held for how many hops lie behind it: `withinHops` in SQL. */
export function withinHopsSql(wakeDepthLimit: number): SQL {
  const taskLimit = hopLimitFor("task_change", wakeDepthLimit);
  return sql`(${obligations.reason} = 'own_wake'
      OR (${obligations.reason} IN ('question', 'task_change') AND ${obligations.depth} < ${taskLimit})
      OR ${obligations.depth} < ${wakeDepthLimit})`;
}

/** True for a row of the agent's, in scope as `obligations`, held neither for hops nor for a Task it cannot work on yet. */
const notHeld = (agentId: string | AnyPgColumn, wakeDepthLimit: number): SQL =>
  sql`${obligations.debtorId} = ${agentId} AND ${withinHopsSql(wakeDepthLimit)} AND ${notHeldByItsTask()}`;

/**
 * True for an open row of the agent's, in scope as `obligations`, that is not held (`notHeld`): `heldBecause` is
 * undefined or "given". Handed over now, or once already and still owed.
 */
const stillOwed = (agentId: string, wakeDepthLimit: number): SQL =>
  sql`(${notHeld(agentId, wakeDepthLimit)} AND ${obligations.settledAt} IS NULL)`;

/**
 * True for a row, in scope as `obligations`, that a failed turn still to be done again was shown and was done with before
 * it failed: `keepForRetry` (runs/runLifecycle.ts) keeps which on its Run. Only of a Run outside Tasks: a Task's own is
 * shown all of its workroom, and one that failed after it handed the Task on is not done again (runs/wake.ts `turnStillTheirs`).
 */
const settledInATurnToDoAgain: SQL = sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.agentId} = ${obligations.debtorId}
  AND ${runs.targetConversationId} = ${obligations.conversationId} AND ${runs.taskId} IS NULL
  AND ${runs.pendingDeliveries} -> ${obligations.conversationId}::text -> 'shown' @> jsonb_build_array(jsonb_build_object('id', ${obligations.causeId}::text))
  AND ${runs.retryThrough} > coalesce((SELECT ${readStates.lastDeliveredSeq} FROM ${readStates} WHERE ${readStates.actorId} = ${runs.agentId}
    AND ${readStates.targetKind} = 'conv' AND ${readStates.targetId} = ${runs.targetConversationId}), 0))`;

/** Which of these messages of the conversation the agent owed a response to, and has answered or been given since. */
export async function settledOf(tx: DbTx, agentId: string, conversationId: string, causeIds: readonly string[]): Promise<Set<string>> {
  if (causeIds.length === 0) return new Set();
  const here = and(eq(obligations.debtorId, agentId), eq(obligations.conversationId, conversationId));
  const rows = await tx
    .select({ causeId: obligations.causeId })
    .from(obligations)
    .where(and(here, inArray(obligations.causeId, [...causeIds]), inArray(obligations.settledHow, [...DONE_WITH])));
  return new Set(rows.map((row) => row.causeId));
}

/**
 * True for a row of the agent's, in scope as `obligations`, that is not held (`notHeld`), done with or not: open, or
 * settled by a turn or an answer of its own. Not one another change took from it: its Task handed on or closed, the
 * question withdrawn or asked anew, the reply passed to a Task, the channel no longer watched. For what a failed turn is
 * done again for (runs/wake.ts) and what a delivery shows (runs/composeDelivery.ts), since a reply settles what a turn
 * saw before that turn fails (T-1529). It wakes nobody: that takes an open row (`isOwedTo`).
 */
export const stillCallsOn = (agentId: string | AnyPgColumn, wakeDepthLimit: number): SQL =>
  sql`(${notHeld(agentId, wakeDepthLimit)}
    AND (${obligations.settledHow} IS NULL OR ${inArray(obligations.settledHow, [...DONE_WITH])}))`;

/**
 * True for a row, in scope as `obligations`, owed as the one a Task asks: its question, or what is said there meanwhile.
 * Whoever has a Task is never asked by it: any such row of theirs is from before they had it.
 */
export const owedAsAsked: SQL = sql`${obligations.reason} IN ('question', 'asked_chat')`;

/**
 * True for a message in scope as `messages`, its conversation as `conversations`, with such a row of the agent's
 * (`stillCallsOn`), for what a delivery shows. One settled was owed for what the agent was to the message, and it may be
 * that no more: asked by the Task, in charge of it (`hasTheTask`: it is now), following the thread, watching the channel.
 * Then it is shown only to do a turn again that was shown it: any other would read that a Task waits for its answer, and
 * not that it gave one, or what was said to it in a Task it has handed on.
 *
 * A wake of the agent's own, and what names it, is shown whatever it was. So is the second when it went with a question to
 * the agent (`asked_chat`, as such words were on record before T-1779) that was withdrawn: whoever wrote it meant the
 * agent, asked or not. Withdrawn, it wakes nobody.
 */
export function callsOn(agentId: string, wakeDepthLimit: number, hasTheTask: boolean): SQL {
  const named = sql`${agentId} = ANY(${messages.mentions})`;
  const stands = sql`(${hasTheTask}::boolean OR ${obligations.reason} = 'own_wake' OR ${named} OR ${isWatchedTopic(agentId)})`;
  return sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id} AND (
    (${stillCallsOn(agentId, wakeDepthLimit)} AND (${obligations.settledAt} IS NULL OR ${stands} OR ${settledInATurnToDoAgain}))
    OR (${notHeld(agentId, wakeDepthLimit)} AND ${obligations.reason} = 'asked_chat' AND ${named})))`;
}

/**
 * Of a message by its `metadata`. `recall`: it asked a question again, or told of one left unanswered (recall.ts).
 * `questionStands`: that question is still owed an answer, not answered, asked anew or no longer waited on.
 */
export function recallIn(metadata: SQL | AnyPgColumn): { readonly recall: SQL; readonly questionStands: SQL } {
  const [reminds, unanswered] = [sql.raw(`'${REMINDS_KEY}'`), sql.raw(`'${UNANSWERED_KEY}'`)];
  return {
    recall: sql`(${metadata} ? ${reminds} OR ${metadata} ? ${unanswered})`,
    questionStands: sql`EXISTS (SELECT 1 FROM ${obligations} AS "q"
      WHERE "q"."cause_id" = coalesce(${metadata} ->> ${reminds}, ${metadata} ->> ${unanswered})::uuid
        AND "q"."kind" = 'answer' AND "q"."settled_at" IS NULL)`,
  };
}

/**
 * True for a message in scope as `messages`, but for a recall whose question has ended: it says that an answer is still
 * waited for, and what to do about it. An open row's never is one, since both are settled at once (settle.ts `settleQuestion`).
 */
export function isNoSpentRecall(): SQL {
  const { recall, questionStands } = recallIn(messages.metadata);
  return sql`(NOT ${recall} OR ${questionStands})`;
}

/** True for an open row of the agent's, in scope as `obligations`, that may be handed over now: `heldBecause` in SQL. */
function mayBeHanded(agentId: string, wakeDepthLimit: number): SQL {
  return sql`(${stillOwed(agentId, wakeDepthLimit)}
    AND (${obligations.kind} <> 'answer' OR ${obligations.givenAt} IS NULL) AND NOT ${readInFlight})`;
}

/**
 * True for a conversation, in scope as `conversations`, where the agent owes a response (`stillOwed`): what an agent's
 * `pier inbox` and the tail of its delivery list of what is unread (T-1262, inbox/getInbox.ts `only`).
 */
export const owesInSql = (agentId: string, wakeDepthLimit: number): SQL =>
  sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.conversationId} = ${conversations.id} AND ${stillOwed(agentId, wakeDepthLimit)})`;

/**
 * True for a message in scope as `messages` that the agent owes a response to and that may be handed over now: what
 * brings a delivery (runs/composeDelivery.ts).
 */
export const isOwedTo = (agentId: string, wakeDepthLimit: number): SQL =>
  sql`EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id} AND ${mayBeHanded(agentId, wakeDepthLimit)})`;

/**
 * How many hops from a person's message the message in scope as `messages` is for the agent: by its row where it owes a
 * response to it, which is further along than the message itself once the Task was handed on (settle.ts `handOn`).
 */
export const hopFor = (agentId: string): SQL<number> =>
  sql<number>`coalesce((SELECT ${obligations.depth} FROM ${obligations}
    WHERE ${obligations.causeId} = ${messages.id} AND ${obligations.debtorId} = ${agentId}), ${messages.wakeDepth})`.mapWith(Number);

/** The `conv_seq` of the first message in `conversationId` the agent owes a response to and may be handed now; null if none. */
export const firstOwedIn = (agentId: string, conversationId: string | AnyPgColumn, wakeDepthLimit: number): SQL<number | string | null> =>
  sql<number | string | null>`(SELECT min(${obligations.causeSeq}) FROM ${obligations}
    WHERE ${obligations.conversationId} = ${conversationId} AND ${mayBeHanded(agentId, wakeDepthLimit)})`;

/**
 * The `conv_seq` of every question that the Task whose workroom `conversationId` is still asks the agent (tasks/asks.ts),
 * the oldest first, handed over or not; null if none. Not what reminds of one, which is owed the same answer (recall.ts).
 */
export const questionsOwedIn = (agentId: string, conversationId: string | AnyPgColumn): SQL<number[] | null> =>
  sql<number[] | null>`(SELECT jsonb_agg(${obligations.causeSeq} ORDER BY ${obligations.causeSeq}) FROM ${obligations}
    WHERE ${obligations.debtorId} = ${agentId} AND ${obligations.conversationId} = ${conversationId}
      AND ${obligations.kind} = 'answer' AND ${obligations.settledAt} IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.id} = ${obligations.causeId} AND ${messages.metadata} ? ${sql.raw(`'${REMINDS_KEY}'`)}))`;

/** The open rows of agents that may be handed over: the agent and the conversation still there, and seen by it. */
export async function openAgentRows(executor: DbPool | DbTx): Promise<(OpenRow & OwedDetail)[]> {
  return executor
    .select({
      debtorId: obligations.debtorId,
      conversationId: obligations.conversationId,
      causeId: obligations.causeId,
      causeSeq: sql<number>`${obligations.causeSeq}`.mapWith(Number),
      kind: obligations.kind,
      reason: obligations.reason,
      depth: obligations.depth,
      given: sql<boolean>`((${obligations.kind} = 'answer' AND ${obligations.givenAt} IS NOT NULL) OR ${readInFlight})`,
      changeStands: changeStands(),
      createdAt: obligations.createdAt,
      // The Task whose workroom it is, when the debtor has it: that Task's Run serves the row. A Task's question to
      // another agent is answered from that agent's Run outside Tasks.
      ownTaskId: sql<string | null>`(SELECT ${tasks.id} FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${obligations.conversationId}
        AND ${tasks.assigneeId} = ${obligations.debtorId})`,
      carries: sql<string | null>`CASE WHEN ${messages.kind} = 'event' THEN ${messages.metadata} ->> ${sql.raw(`'${PASSED_REPLY_KEY}'`)} END`,
      fromPerson: sql<boolean>`${sender.kind} = 'human'`,
      isChat: sql<boolean>`${messages.kind} = 'chat'`,
      passedOn: isPassedOn(obligations.debtorId),
    })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "agent"), isNull(actors.archivedAt)))
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .innerJoin(sender, eq(sender.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(isNull(obligations.settledAt), isNotArchived, visibleTo(obligations.debtorId)))
    .orderBy(obligations.causeSeq);
}

interface OwedDetail {
  readonly createdAt: Date;
  readonly ownTaskId: string | null;
  readonly carries: string | null;
  /** A person sent the message it is owed for, as `Delivery.fromHuman` reads it (runs/composeDelivery.ts). */
  readonly fromPerson: boolean;
  readonly isChat: boolean;
  /** The debtor itself said it, in a Task it has, from another session (runs/wake.ts `isPassedOn`). */
  readonly passedOn: boolean;
}

/** What an agent owes in one conversation, as the orchestrator serves it (runs/wake.ts `Need`, less a failed turn). */
export interface Owed {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
  readonly since: Date;
  readonly causes: readonly { readonly id: string; readonly convSeq: number; readonly carries?: string; readonly said?: true }[];
  /** The `conv_seq` of the last of `causes` that goes into a turn under way: a person's, or one passed on (`Need.lastIntoTurn`). */
  readonly lastIntoTurn?: number;
}

/** Every agent and conversation with a row that may be handed over now, the causes oldest first. */
export async function findOwed(db: DbPool, wakeDepthLimit: number): Promise<Owed[]> {
  const rows = (await openAgentRows(db)).filter((row) => heldBecause(row, wakeDepthLimit) === undefined);
  const owed = new Map<string, { agentId: string; conversationId: string; taskId: string | null; since: Date; causes: Owed["causes"][number][]; lastIntoTurn?: number }>();
  for (const row of rows) {
    const key = `${row.debtorId} ${row.conversationId}`;
    const said = row.passedOn || (row.fromPerson && (row.isChat || row.carries !== null));
    const cause = { id: row.causeId, convSeq: row.causeSeq, ...(row.carries === null ? {} : { carries: row.carries }), ...(said ? { said: true as const } : {}) };
    // Rows come in the order of the messages, so a later one that goes into the turn is the last so far.
    const intoTurn = row.fromPerson || row.passedOn ? { lastIntoTurn: row.causeSeq } : {};
    const at = owed.get(key);
    if (at === undefined) {
      owed.set(key, { agentId: row.debtorId, conversationId: row.conversationId, taskId: row.ownTaskId, since: row.createdAt, causes: [cause], ...intoTurn });
      continue;
    }
    at.causes.push(cause);
    Object.assign(at, intoTurn);
    if (row.createdAt < at.since) at.since = row.createdAt;
  }
  return [...owed.values()];
}

/**
 * Forgets rows settled longer ago than they are kept for, and settles what people read (readByPeople.ts). First drops what
 * a failed turn would do again only for what they alone tell is settled (runs/failures.ts `dropSpentRetries`), whatever ran
 * before (T-1136:76). Kept, however old, is what a turn still to be done again is shown then: all from where it began, which
 * is more than it was given, as what came while it was under way it may have answered too. Which turns those are is for
 * runs/wake.ts `findRetries` alone to say: `retry_through` also stands on one that never will be done again, such as one
 * that closed its Task and then failed (T-1529:30).
 */
export async function forgetSettled(db: DbPool, now: Date, wakeDepthLimit: number): Promise<void> {
  await dropSpentRetries(db, wakeDepthLimit);
  await settleReadByPeople(db);
  const toDoAgain = (await findRetries(db, wakeDepthLimit)).map(({ agentId, conversationId, retry }) =>
    and(eq(obligations.debtorId, agentId), eq(obligations.conversationId, conversationId), gt(obligations.causeSeq, retry.from)),
  );
  const old = lt(obligations.settledAt, new Date(now.getTime() - SETTLED_RETENTION_MS));
  await db.delete(obligations).where(and(old, ...toDoAgain.map((shown) => sql`NOT (${shown})`)));
}
