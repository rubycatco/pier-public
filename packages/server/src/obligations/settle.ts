/**
 * What settles a row of who owes whom a response (T-1136). Each is called in the transaction of what settles it.
 *
 * - A turn given the message ends (`settleGiven`): a `turn` row is settled; a question is only marked given, since
 *   only an answer settles it.
 * - The Run serving the conversation reads it there (`settleRead`). A read anywhere else settles nothing.
 * - The agent answers there, having seen it (`settleByReply`); a reply in a thread answers the message it hangs from.
 * - A question is answered, decided, asked anew or withdrawn, or its Task is closed (`settleQuestion`).
 * - A Task changes hands (`handOn`) or is closed (`closeTask`).
 * - A person's reply is passed to the Task reporting in its thread (`settlePassed`).
 *
 * Until the switch these only keep the record, and a failure must never undo what settles it: each runs in a
 * savepoint and a failure is logged, to show as a difference in the comparison (shadow.ts).
 */

import { and, eq, gte, inArray, isNull, lte, lt, or, sql, type SQL } from "drizzle-orm";

import type { ObligationSettlement } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, conversations, obligations } from "../db/schema.ts";

const open = isNull(obligations.settledAt);

/** Runs `work` in a savepoint; a failure is logged and leaves the caller's transaction as it was. */
export async function quietly(tx: DbTx, what: string, work: (tx: DbTx) => Promise<void>): Promise<void> {
  try {
    await tx.transaction(work);
  } catch (error) {
    console.error(`Recording who owes a response (${what}) failed:`, error);
  }
}

const settled = (how: ObligationSettlement, runId: string | null | undefined) => ({
  settledAt: sql`now()`,
  settledHow: how,
  settledRunId: runId ?? null,
});

/**
 * A turn of the agent's, or the Run it was in, was given each conversation up to `delivered` and is done with it:
 * ended well, stopped, or given up on.
 */
export async function settleGiven(
  tx: DbTx,
  agentId: string,
  pending: Readonly<Record<string, { readonly delivered: number }>>,
  runId: string | undefined,
): Promise<void> {
  const given = Object.entries(pending).filter(([, { delivered }]) => delivered > 0);
  if (given.length === 0) return;
  await quietly(tx, "given", async (sp) => {
    for (const [conversationId, { delivered }] of given) {
      const here = and(eq(obligations.debtorId, agentId), eq(obligations.conversationId, conversationId), lte(obligations.causeSeq, delivered), open);
      await sp.update(obligations).set(settled("given", runId)).where(and(here, eq(obligations.kind, "turn")));
      await sp
        .update(obligations)
        .set({ givenAt: sql`now()`, givenRunId: runId ?? null })
        .where(and(here, eq(obligations.kind, "answer"), isNull(obligations.givenAt)));
    }
  });
}

/** The Run serving the conversation read a page of it there, from `from` up to `through`. */
export async function settleRead(
  tx: DbTx,
  agentId: string,
  runId: string,
  conversationId: string,
  { from, through }: { readonly from: number; readonly through: number },
): Promise<void> {
  if (through < from) return;
  await quietly(tx, "read", async (sp) => {
    await sp
      .update(obligations)
      .set(settled("read", runId))
      .where(
        and(
          eq(obligations.debtorId, agentId),
          eq(obligations.conversationId, conversationId),
          eq(obligations.kind, "turn"),
          gte(obligations.causeSeq, from),
          lte(obligations.causeSeq, through),
          open,
        ),
      );
  });
}

/**
 * The agent said something in the conversation, as `sentSeq`, having seen it up to `seen` (the Freshness Gate's
 * cursor): what it saw there is answered. In a thread, so is the message the thread hangs from.
 */
export async function settleByReply(
  tx: DbTx,
  agentId: string,
  runId: string | undefined,
  conversation: { readonly id: string; readonly kind: string },
  sentSeq: number,
  seen: { readonly upToSeq: number; readonly messageIds: readonly string[] },
): Promise<void> {
  await quietly(tx, "reply", async (sp) => {
    const sawIt: SQL | undefined =
      seen.messageIds.length === 0
        ? lte(obligations.causeSeq, seen.upToSeq)
        : or(lte(obligations.causeSeq, seen.upToSeq), inArray(obligations.causeId, [...seen.messageIds]));
    await sp
      .update(obligations)
      .set(settled("answered", runId))
      .where(
        and(
          eq(obligations.debtorId, agentId),
          eq(obligations.conversationId, conversation.id),
          eq(obligations.kind, "turn"),
          lt(obligations.causeSeq, sentSeq),
          sawIt,
          open,
        ),
      );
    if (conversation.kind !== "thread") return;
    await sp
      .update(obligations)
      .set(settled("answered", runId))
      .where(
        and(
          eq(obligations.debtorId, agentId),
          eq(obligations.kind, "turn"),
          sql`${obligations.causeId} = (SELECT ${conversations.parentMessageId} FROM ${conversations} WHERE ${conversations.id} = ${conversation.id})`,
          open,
        ),
      );
  });
}

/**
 * The question asked with `eventId` is answered, asked anew, no longer waited for, or ends with its Task. When the
 * Task no longer asks `askedId` anything, what was said in its workroom is no longer theirs to hear either.
 */
export async function settleQuestion(
  tx: DbTx,
  eventId: string,
  how: ObligationSettlement,
  stillAsks: { readonly askedId: string | null; readonly workroomId: string; readonly stillAsked: boolean },
): Promise<void> {
  await quietly(tx, "question", async (sp) => {
    await sp.update(obligations).set(settled(how, null)).where(and(eq(obligations.causeId, eventId), eq(obligations.kind, "answer"), open));
    if (stillAsks.askedId === null || stillAsks.stillAsked) return;
    await sp
      .update(obligations)
      .set(settled(how, null))
      .where(
        and(
          eq(obligations.debtorId, stillAsks.askedId),
          eq(obligations.conversationId, stillAsks.workroomId),
          eq(obligations.reason, "asked_chat"),
          open,
        ),
      );
  });
}

/** The reasons owed by whoever has a Task, which go with it when it changes hands. */
const OWED_AS_ASSIGNEE = ["task_change", "report_reply", "workroom"] as const;

/**
 * The Task changed hands: what its former assignee owed as such, its new one owes now, if an agent. Back with one that
 * had it before, what that one passed on is owed again; what it settled otherwise stays settled.
 */
export async function handOn(tx: DbTx, task: { readonly id: string; readonly workroomId: string }, fromId: string | null, toId: string | null): Promise<void> {
  if (fromId === null || fromId === toId) return;
  await quietly(tx, "handover", async (sp) => {
    const moved = await sp
      .update(obligations)
      .set(settled("handed_on", null))
      .where(
        and(
          eq(obligations.debtorId, fromId),
          eq(obligations.conversationId, task.workroomId),
          inArray(obligations.reason, [...OWED_AS_ASSIGNEE]),
          open,
        ),
      )
      .returning();
    if (toId === null || moved.length === 0) return;
    const [to] = await sp.select({ kind: actors.kind }).from(actors).where(eq(actors.id, toId));
    if (to?.kind !== "agent") return;
    await sp
      .insert(obligations)
      .values(
        moved.map((row) => ({
          debtorId: toId,
          conversationId: row.conversationId,
          taskId: task.id,
          causeId: row.causeId,
          causeSeq: row.causeSeq,
          kind: row.kind,
          reason: row.reason,
          depth: row.depth,
        })),
      )
      .onConflictDoUpdate({
        target: [obligations.debtorId, obligations.causeId],
        set: { taskId: task.id, settledAt: null, settledHow: null, settledRunId: null },
        setWhere: eq(obligations.settledHow, "handed_on"),
      });
  });
}

/** The Task was done or canceled: what happened to it is no longer for its assignee to hear of. */
export async function closeTask(tx: DbTx, taskId: string): Promise<void> {
  await quietly(tx, "close", async (sp) => {
    await sp
      .update(obligations)
      .set(settled("closed", null))
      .where(and(eq(obligations.taskId, taskId), eq(obligations.reason, "task_change"), open));
  });
}

/** A person's reply was passed to the Task reporting in its thread: its followers owe it nothing. */
export async function settlePassed(tx: DbTx, replyId: string): Promise<void> {
  await quietly(tx, "passed", async (sp) => {
    await sp.update(obligations).set(settled("passed", null)).where(and(eq(obligations.causeId, replyId), eq(obligations.kind, "turn"), open));
  });
}
