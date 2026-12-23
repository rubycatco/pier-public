/**
 * What Pier hands over to agents (T-1136): the open rows of who owes a response (record.ts) that may be handed over
 * now, by agent and conversation. The orchestrator's every pass reads them afresh, so a row written while the server
 * is down, the daemon is offline or every slot is taken is found by the next pass like any other. Nothing here looks at
 * what an agent has read: only a turn that ends well, an answer, a handover or the end of what the row was for
 * settles it (settle.ts).
 */

import { and, eq, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { AT_WORK_RUN_STATUSES, type ObligationKind, type ObligationReason } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, messages, obligations, runs, tasks } from "../db/schema.ts";
import { dropSpentRetries } from "../runs/failures.ts";
import { PASSED_REPLY_KEY } from "../runs/wake.ts";
import { heldUpByNothing } from "../tasks/dependencies.ts";
import { hopLimitFor, UNANSWERED_KEY, withinHops } from "./owedBy.ts";
import { settleReadByPeople } from "./readByPeople.ts";

/** How long settled rows are kept, for the record. */
export const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;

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
  /** For a change to a Task: the Task is its debtor's to work on now, or what it says is for them while it waits (recall.ts). */
  readonly taskWorkable: boolean;
}

/** Why an open row is not handed over now, or undefined when it is. */
export function heldBecause(row: OpenRow, wakeDepthLimit: number): "hops" | "task" | "given" | undefined {
  if (!withinHops(row.reason, row.depth, wakeDepthLimit)) return "hops";
  if (row.reason === "task_change" && !row.taskWorkable) return "task";
  if (row.given) return "given";
  return undefined;
}

/** True for a turn row its Run read in the turn now in flight (settle.ts `markRead`): that turn has it already. */
const readInFlight: SQL<boolean> = sql<boolean>`(${obligations.kind} = 'turn' AND EXISTS (SELECT 1 FROM ${runs}
  WHERE ${runs.id} = ${obligations.givenRunId} AND ${inArray(runs.status, [...AT_WORK_RUN_STATUSES])}))`;

/** True when the Task whose workroom the row is in is its debtor's to work on now. */
const taskWorkable = (debtorId: AnyPgColumn, conversationId: AnyPgColumn): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId}
    AND ${tasks.assigneeId} = ${debtorId}
    AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing})))`;

/**
 * True for a row, in scope as `obligations`, whose message tells whoever has the Task that a question went unanswered
 * (recall.ts): for them while the Task waits, too.
 */
const toldUnanswered = (): SQL<boolean> => sql<boolean>`EXISTS (SELECT 1 FROM ${messages} AS "cause"
  WHERE "cause"."id" = ${obligations.causeId} AND "cause"."metadata" ? ${sql.raw(`'${UNANSWERED_KEY}'`)})`;

/** True for a row, in scope as `obligations`, unless it is a change to a Task that its debtor cannot work on yet: `heldBecause` "task" in SQL. */
export const notHeldByItsTask = (): SQL<boolean> =>
  sql<boolean>`(${obligations.reason} <> 'task_change' OR ${taskWorkable(obligations.debtorId, obligations.conversationId)} OR ${toldUnanswered()})`;

/** True for a row, in scope as `obligations`, that is not held for how many hops lie behind it: `withinHops` in SQL. */
export function withinHopsSql(wakeDepthLimit: number): SQL {
  const taskLimit = hopLimitFor("task_change", wakeDepthLimit);
  return sql`(${obligations.reason} = 'own_wake'
      OR (${obligations.reason} IN ('question', 'task_change') AND ${obligations.depth} < ${taskLimit})
      OR ${obligations.depth} < ${wakeDepthLimit})`;
}

/**
 * True for an open row of the agent's, in scope as `obligations`, held neither for hops nor for a Task it cannot work on
 * yet: `heldBecause` is undefined or "given". Handed over now, or once already and still owed.
 */
function stillOwed(agentId: string, wakeDepthLimit: number): SQL {
  return sql`(${obligations.debtorId} = ${agentId} AND ${obligations.settledAt} IS NULL
    AND ${withinHopsSql(wakeDepthLimit)} AND ${notHeldByItsTask()})`;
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

/** The `conv_seq` of the first message in `conversationId` the agent owes a response to and may be handed now; null if none. */
export const firstOwedIn = (agentId: string, conversationId: string | AnyPgColumn, wakeDepthLimit: number): SQL<number | string | null> =>
  sql<number | string | null>`(SELECT min(${obligations.causeSeq}) FROM ${obligations}
    WHERE ${obligations.conversationId} = ${conversationId} AND ${mayBeHanded(agentId, wakeDepthLimit)})`;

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
      taskWorkable: sql<boolean>`(${taskWorkable(obligations.debtorId, obligations.conversationId)} OR ${toldUnanswered()})`,
      createdAt: obligations.createdAt,
      // The Task whose workroom it is, when the debtor has it: that Task's Run serves the row. A Task's question to
      // another agent is answered from that agent's Run outside Tasks.
      ownTaskId: sql<string | null>`(SELECT ${tasks.id} FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${obligations.conversationId}
        AND ${tasks.assigneeId} = ${obligations.debtorId})`,
      carries: sql<string | null>`CASE WHEN ${messages.kind} = 'event' THEN ${messages.metadata} ->> ${sql.raw(`'${PASSED_REPLY_KEY}'`)} END`,
    })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "agent"), isNull(actors.archivedAt)))
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(isNull(obligations.settledAt), isNotArchived, visibleTo(obligations.debtorId)))
    .orderBy(obligations.causeSeq);
}

interface OwedDetail {
  readonly createdAt: Date;
  readonly ownTaskId: string | null;
  readonly carries: string | null;
}

/** What an agent owes in one conversation, as the orchestrator serves it (runs/wake.ts `Need`, less a failed turn). */
export interface Owed {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
  readonly since: Date;
  readonly causes: readonly { readonly id: string; readonly convSeq: number; readonly carries?: string }[];
}

/** Every agent and conversation with a row that may be handed over now, the causes oldest first. */
export async function findOwed(db: DbPool, wakeDepthLimit: number): Promise<Owed[]> {
  const rows = (await openAgentRows(db)).filter((row) => heldBecause(row, wakeDepthLimit) === undefined);
  const owed = new Map<string, { agentId: string; conversationId: string; taskId: string | null; since: Date; causes: Owed["causes"][number][] }>();
  for (const row of rows) {
    const key = `${row.debtorId} ${row.conversationId}`;
    const cause = { id: row.causeId, convSeq: row.causeSeq, ...(row.carries === null ? {} : { carries: row.carries }) };
    const at = owed.get(key);
    if (at === undefined) {
      owed.set(key, { agentId: row.debtorId, conversationId: row.conversationId, taskId: row.ownTaskId, since: row.createdAt, causes: [cause] });
      continue;
    }
    at.causes.push(cause);
    if (row.createdAt < at.since) at.since = row.createdAt;
  }
  return [...owed.values()];
}

/**
 * Forgets rows settled longer ago than they are kept for, and settles what people read (readByPeople.ts). First drops
 * what a failed turn would do again only for what they alone tell is settled (runs/failures.ts `dropSpentRetries`),
 * whatever ran before (T-1136:76).
 */
export async function forgetSettled(db: DbPool, now: Date, wakeDepthLimit: number): Promise<void> {
  await dropSpentRetries(db, wakeDepthLimit);
  await settleReadByPeople(db);
  await db.delete(obligations).where(lt(obligations.settledAt, new Date(now.getTime() - SETTLED_RETENTION_MS)));
}
