/**
 * Writes who a message calls on (owedBy.ts), in the transaction that stores it (messages/appendMessage.ts). The
 * facts the rules need are read here, as that transaction sees them: what a later change decides (a reply passed to
 * a Task, a question asked anew) settles the rows it made obsolete (settle.ts) rather than waiting to be read.
 * The rows, and what a request's decision or a newer request settles, are stored with the message, or neither is.
 */

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { DOC_REVIEW_DIRECT_FOR_KEY } from "../docs/commentsFor.ts";
import type { Message } from "../messages/appendMessage.ts";
import { isRequest, isRequestMessage, REQUEST_DECISION_KEY, REQUEST_FOR_KEY } from "../messages/requestStanding.ts";
import { openAsksOf } from "../tasks/asks.ts";
import { ASKS_KEY, owedBy, type Candidate, type CallingPlace } from "./owedBy.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inList = (ids: readonly string[]): SQL => sql.join(ids.map((id) => sql`${id}`), sql`, `);

type Row = typeof obligations.$inferInsert;

/** Records whom the just-stored message calls on. Call it in the transaction that stored it. */
export async function recordObligations(tx: DbTx, message: Message): Promise<void> {
  const rows = await owedRowsFor(tx, message);
  if (rows.length > 0) await tx.insert(obligations).values(rows).onConflictDoNothing({ target: [obligations.debtorId, obligations.causeId] });
  // A request's decision settles the request; a newer request from the same asker there, the ones before it.
  const metadata = (message.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const decided = message.kind === "event" ? requestIdOf(metadata[REQUEST_DECISION_KEY]) : undefined;
  if (decided !== undefined) await settleRequest(tx, sql`${obligations.causeId} = ${decided}`, "answered");
  if (isRequestMessage({ kind: message.kind, metadata })) {
    await settleRequest(
      tx,
      sql`${obligations.causeId} IN (SELECT ${messages.id} FROM ${messages} WHERE ${messages.conversationId} = ${message.conversationId}
        AND ${messages.convSeq} < ${message.convSeq} AND ${messages.senderId} = ${message.senderId} AND ${isRequest})`,
      "replaced",
    );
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

/** What is so of a message for whom it calls on, stored or, for a draft (messages/previewSend.ts), not. */
type Calling = Pick<Message, "id" | "conversationId" | "convSeq" | "senderId" | "kind" | "mentions" | "metadata" | "wakeDepth">;

/** What sending a draft makes before it stores the message: taken as there already. */
interface NotMadeYet {
  /** Those its mentions put in the channel: they see what is said there. */
  readonly joining?: readonly string[];
  /** For the first reply under a message, which makes the thread: those who follow it from its start. The draft's `conversationId` is then of the channel. */
  readonly newThreadFollowedBy?: readonly string[] | undefined;
}

/** The rows for whom the message calls on, and why (`owedBy`), as things stand now. */
export async function owedRowsFor(tx: DbTx, message: Calling, { joining = [], newThreadFollowedBy }: NotMadeYet = {}): Promise<Row[]> {
  const [found] = await tx
    .select({
      kind: conversations.kind,
      taskId: tasks.id,
      assigneeId: tasks.assigneeId,
      status: tasks.status,
      senderKind: actors.kind,
    })
    .from(conversations)
    .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .leftJoin(actors, eq(actors.id, message.senderId))
    .where(eq(conversations.id, message.conversationId));
  if (found === undefined) return [];
  const openAsks = found.taskId === null || found.status !== "waiting" ? [] : ((await openAsksOf(tx, [found.taskId])).get(found.taskId) ?? []);
  const askedNow = openAsks.flatMap((ask) => ask.askedId ?? []);
  const kind = newThreadFollowedBy === undefined ? found.kind : "thread";
  const place: CallingPlace = {
    kind,
    task:
      found.taskId === null || found.status === null
        ? null
        : { id: found.taskId, assigneeId: found.assigneeId, status: found.status, asked: askedNow },
  };
  const metadata = (message.metadata ?? {}) as Readonly<Record<string, unknown>>;
  const asked = metadata[ASKS_KEY];
  const requestFor = metadata[REQUEST_FOR_KEY];
  const directFor = metadata[DOC_REVIEW_DIRECT_FOR_KEY];
  const ids = [asked, requestFor, ...(Array.isArray(directFor) ? directFor : [])].filter((id): id is string => typeof id === "string" && UUID.test(id));
  const named = [...new Set([...message.mentions, message.senderId, ...ids, ...askedNow])];
  const candidates =
    newThreadFollowedBy === undefined
      ? await candidatesFor(tx, message, kind, named)
      : (await candidatesFor(tx, message, undefined, [...new Set([...named, ...newThreadFollowedBy])])).map((each) => ({
          ...each, following: newThreadFollowedBy.includes(each.id), repliesWakeAfterSeq: 0,
        }));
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
    candidates.map((each) => (joining.includes(each.id) ? { ...each, reachable: true } : each)),
  );
  return owed.map((each) => ({
    debtorId: each.debtorId,
    conversationId: message.conversationId,
    taskId: each.taskId,
    causeId: message.id,
    causeSeq: message.convSeq,
    kind: each.kind,
    reason: each.reason,
    depth: message.wakeDepth,
  }));
}

/**
 * Everyone the message may call on, with what is so of each there: `named`, those it names or asks, its sender (for its
 * own wake) and whom the Task whose workroom it is asks; the members of a direct conversation, those watching a channel,
 * those following a thread, and whoever has that Task. Without a `kind`, only those `named`.
 */
async function candidatesFor(tx: DbTx, message: Calling, kind: string | undefined, named: readonly string[]): Promise<Candidate[]> {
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
      ? sql`SELECT ${tasks.assigneeId} FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId} AND ${tasks.assigneeId} IS NOT NULL`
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
