/**
 * Writes who a message calls on (owedBy.ts), in the transaction that stores it (messages/appendMessage.ts). The
 * facts the rules need are read here, as that transaction sees them: what a later change decides (a reply passed to
 * a Task, a question asked anew) settles the rows it made obsolete (settle.ts) rather than waiting to be read.
 *
 * What needs a person beyond a Task's question (`Owed.shadow`, T-1254) is written in a savepoint of its own, with what a
 * request's decision or a newer request settles: until the inbox and Web Push read it, a failure there is logged
 * (`person_rows_failed`) and the message is stored without it. Every other row is stored with the message, or neither.
 */

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { DOC_REVIEW_DIRECT_FOR_KEY } from "../docs/comments.ts";
import type { Message } from "../messages/appendMessage.ts";
import { isRequest, isRequestMessage, REQUEST_DECISION_KEY, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { ASKS_KEY, owedBy, type Candidate, type CallingPlace } from "./owedBy.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inList = (ids: readonly string[]): SQL => sql.join(ids.map((id) => sql`${id}`), sql`, `);

type Row = typeof obligations.$inferInsert;

/** Records whom the just-stored message calls on. Call it in the transaction that stored it. */
export async function recordObligations(tx: DbTx, message: Message): Promise<void> {
  const rows = await owedRowsFor(tx, message);
  const recorded = rows.filter((row) => !row.shadow).map(({ row }) => row);
  if (recorded.length > 0) await tx.insert(obligations).values(recorded).onConflictDoNothing({ target: [obligations.debtorId, obligations.causeId] });
  await recordForPeople(tx, message, rows.filter((row) => row.shadow).map(({ row }) => row));
}

/**
 * What needs a person beyond a Task's question, and what the message settles of it: a request's decision settles the
 * request; a newer request from the same asker there settles the ones before it, as `stillWaits` reads them. In a
 * savepoint, so that a failure costs the comparison a row and never the message (T-1254:10).
 */
async function recordForPeople(tx: DbTx, message: Message, rows: readonly Row[]): Promise<void> {
  const metadata = (message.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const decided = message.kind === "event" ? requestIdOf(metadata[REQUEST_DECISION_KEY]) : undefined;
  const asksAgain = isRequestMessage({ kind: message.kind, metadata });
  if (rows.length === 0 && decided === undefined && !asksAgain) return;
  try {
    await tx.transaction(async (savepoint) => {
      if (rows.length > 0) await savepoint.insert(obligations).values([...rows]).onConflictDoNothing({ target: [obligations.debtorId, obligations.causeId] });
      if (decided !== undefined) await settleRequest(savepoint, sql`${obligations.causeId} = ${decided}`, "answered");
      if (asksAgain) {
        await settleRequest(
          savepoint,
          sql`${obligations.causeId} IN (SELECT ${messages.id} FROM ${messages} WHERE ${messages.conversationId} = ${message.conversationId}
            AND ${messages.convSeq} < ${message.convSeq} AND ${messages.senderId} = ${message.senderId} AND ${isRequest})`,
          "replaced",
        );
      }
    });
  } catch (error) {
    console.error(JSON.stringify({ event: "person_rows_failed", message_id: message.id, code: codeOf(error) }));
  }
}

/** A request's open row, for whom it waits, settled as `how`. */
async function settleRequest(tx: DbTx, cause: SQL, how: "answered" | "replaced"): Promise<void> {
  await tx
    .update(obligations)
    .set({ settledAt: sql`now()`, settledHow: how })
    .where(and(cause, eq(obligations.kind, "answer"), isNull(obligations.taskId), isNull(obligations.settledAt)));
}

const requestIdOf = (decision: unknown): string | undefined => {
  if (typeof decision !== "object" || decision === null) return undefined;
  const id = (decision as Record<string, unknown>)["request_id"];
  return typeof id === "string" && UUID.test(id) ? id : undefined;
};

/** A database error's code, or its name: never its words, which may quote what was written. */
const codeOf = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const { code, cause } = error as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    if (cause !== undefined && cause !== error) return codeOf(cause);
    if (error instanceof Error) return error.name;
  }
  return "unknown";
};

/** The rows for whom the message calls on, and why (`owedBy`), as things stand now; `shadow` as `Owed.shadow`. */
export async function owedRowsFor(tx: DbTx, message: Message): Promise<{ readonly row: Row; readonly shadow: boolean }[]> {
  const [found] = await tx
    .select({
      kind: conversations.kind,
      taskId: tasks.id,
      assigneeId: tasks.assigneeId,
      status: tasks.status,
      waitingForId: tasks.waitingForId,
      senderKind: actors.kind,
    })
    .from(conversations)
    .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .leftJoin(actors, eq(actors.id, message.senderId))
    .where(eq(conversations.id, message.conversationId));
  if (found === undefined) return [];
  const place: CallingPlace = {
    kind: found.kind,
    task:
      found.taskId === null || found.status === null
        ? null
        : { id: found.taskId, assigneeId: found.assigneeId, status: found.status, waitingForId: found.waitingForId },
  };
  const metadata = (message.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const asked = metadata[ASKS_KEY];
  const requestFor = metadata[REQUEST_FOR_KEY];
  const directFor = metadata[DOC_REVIEW_DIRECT_FOR_KEY];
  const ids = [asked, requestFor, ...(Array.isArray(directFor) ? directFor : [])].filter((id): id is string => typeof id === "string" && UUID.test(id));
  const named = [...new Set([...message.mentions, message.senderId, ...ids])];
  const candidates = await candidatesFor(tx, message, found.kind, named);
  const owed = owedBy(
    {
      id: message.id,
      convSeq: message.convSeq,
      senderId: message.senderId,
      senderKind: found.senderKind === "agent" ? "agent" : "human",
      kind: message.kind,
      mentions: message.mentions,
      metadata,
      wakeDepth: message.wakeDepth,
    },
    place,
    candidates,
  );
  return owed.map((each) => ({
    row: {
      debtorId: each.debtorId,
      conversationId: message.conversationId,
      taskId: each.taskId,
      causeId: message.id,
      causeSeq: message.convSeq,
      kind: each.kind,
      reason: each.reason,
      depth: message.wakeDepth,
    },
    shadow: each.shadow,
  }));
}

/**
 * Everyone the message may call on, with what is so of each there: those it names or asks, its sender (for its own
 * wake), the members of a direct conversation, those watching a channel, those following a thread, and whoever has
 * or is asked by the Task whose workroom it is.
 */
async function candidatesFor(tx: DbTx, message: Message, kind: string, named: readonly string[]): Promise<Candidate[]> {
  const conversationId = message.conversationId;
  const members =
    kind === "dm"
      ? sql`SELECT ${conversationMembers.actorId} FROM ${conversationMembers} WHERE ${conversationMembers.conversationId} = ${conversationId}`
      : kind === "channel" || kind === "private"
        ? sql`SELECT ${conversationMembers.actorId} FROM ${conversationMembers}
            WHERE ${conversationMembers.conversationId} = ${conversationId} AND ${conversationMembers.watchFromSeq} IS NOT NULL`
        : undefined;
  const followers =
    kind === "thread"
      ? sql`SELECT ${readStates.actorId} FROM ${readStates}
          WHERE ${readStates.targetKind} = 'conv' AND ${readStates.targetId} = ${conversationId} AND ${readStates.following}`
      : undefined;
  const ofTheTask =
    kind === "task"
      ? sql`SELECT ${tasks.assigneeId} FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId} AND ${tasks.assigneeId} IS NOT NULL
          UNION SELECT ${tasks.waitingForId} FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId} AND ${tasks.waitingForId} IS NOT NULL`
      : undefined;
  const sources: SQL[] = [
    ...(named.length === 0 ? [] : [sql`${actors.id} IN (${inList(named)})`]),
    ...[members, followers, ofTheTask].flatMap((each) => (each === undefined ? [] : [sql`${actors.id} IN (${each})`])),
  ];
  if (sources.length === 0) return [];
  const rows = await tx
    .select({
      id: actors.id,
      kind: actors.kind,
      reachable: sql<boolean>`${visibleTo(actors.id)}`,
      member: sql<boolean>`EXISTS (SELECT 1 FROM ${conversationMembers} AS "own_membership"
        WHERE "own_membership"."conversation_id" = ${conversations.id} AND "own_membership"."actor_id" = ${actors.id})`,
      following: sql<boolean>`coalesce(${readStates.following}, false)`,
      repliesWakeAfterSeq: sql<number>`coalesce(${readStates.repliesWakeAfterSeq}, 0)`.mapWith(Number),
      watchFromSeq: sql<number | null>`(SELECT "watch"."watch_from_seq" FROM ${conversationMembers} AS "watch"
        WHERE "watch"."conversation_id" = ${conversations.id} AND "watch"."actor_id" = ${actors.id})`,
    })
    .from(actors)
    .innerJoin(conversations, eq(conversations.id, conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, and(eq(readStates.actorId, actors.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id)))
    .where(sql.join(sources.map((each) => sql`(${each})`), sql` OR `));
  const mentioned = new Set(message.mentions);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind === "agent" ? "agent" : "human",
    reachable: row.reachable,
    mentioned: mentioned.has(row.id),
    member: row.member,
    following: row.following,
    repliesWakeAfterSeq: row.repliesWakeAfterSeq,
    watchFromSeq: row.watchFromSeq === null ? null : Number(row.watchFromSeq),
  }));
}
