/**
 * Compares, on the primary, whom the record of who owes a response (T-1136) would hand messages to with whom the
 * wake rules of runs/wake.ts do, one by one: by agent, conversation and the message that calls on it. Both are read
 * in one read-only snapshot, so a message committing between the two reads makes no difference. Nothing here sends,
 * pushes, decides or changes anything but its own log lines and the deletion of rows settled 30 days ago.
 *
 * Every difference is written as one JSON line when it appears (`obligation_diff`) and one when it is gone
 * (`obligation_diff_gone`, with how many comparisons saw it), however short it lasted: a wake the old rules gave
 * and the new would not have is a miss even if it is gone at the next pass, because the old rules handed it over.
 * Lines carry ids and codes only, never words. Read them from Fly's logs (`notes` in T-1136 has the query).
 */

import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import type { ObligationKind, ObligationReason, ObligationSettlement } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { findNeeds, type Need } from "../runs/wake.ts";
import { deployedCommitShort } from "../slowOperations.ts";
import { heldUpByNothing } from "../tasks/dependencies.ts";
import { withinHops } from "./owedBy.ts";

/** How long settled rows are kept, for the record. */
export const SETTLED_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** At most one comparison this often: a wake the old rules hand over stays theirs until its turn ends. */
const COMPARE_EVERY_MS = 2_000;

/** An open row, with what decides whether it is handed over now. */
export interface OpenRow {
  readonly debtorId: string;
  readonly conversationId: string;
  readonly causeId: string;
  readonly causeSeq: number;
  readonly kind: ObligationKind;
  readonly reason: ObligationReason;
  readonly depth: number;
  readonly given: boolean;
  /** For a change to a Task: the Task is its debtor's to work on now. */
  readonly taskWorkable: boolean;
}

/** Why an open row is not handed over now, or undefined when it is. */
export function heldBecause(row: OpenRow, wakeDepthLimit: number): "hops" | "task" | "given" | undefined {
  if (!withinHops(row.reason, row.depth, wakeDepthLimit)) return "hops";
  if (row.reason === "task_change" && !row.taskWorkable) return "task";
  if (row.kind === "answer" && row.given) return "given";
  return undefined;
}

/** The open rows of agents that may be handed over: the agent and the conversation still there, and seen by it. */
export async function openAgentRows(executor: DbPool | DbTx): Promise<OpenRow[]> {
  return executor
    .select({
      debtorId: obligations.debtorId,
      conversationId: obligations.conversationId,
      causeId: obligations.causeId,
      causeSeq: obligations.causeSeq,
      kind: obligations.kind,
      reason: obligations.reason,
      depth: obligations.depth,
      given: sql<boolean>`${obligations.givenAt} IS NOT NULL`,
      taskWorkable: sql<boolean>`EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${obligations.conversationId}
        AND ${tasks.assigneeId} = ${obligations.debtorId}
        AND (${tasks.status} = 'in_progress' OR (${tasks.status} = 'todo' AND ${heldUpByNothing})))`,
    })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "agent"), isNull(actors.archivedAt)))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(isNull(obligations.settledAt), isNotArchived, visibleTo(obligations.debtorId)));
}

export type DiffSide = "old_only" | "new_only";

export interface Diff {
  readonly side: DiffSide;
  /**
   * Why. For `old_only`: `no_row` (nothing records that the message calls on the agent), `before_question` (no row
   * for chat in a workroom said before the question the agent is asked there: the old rules count all of it, the record
   * the question), `settled:<how>`, `held:<why>` (open, but not handed over now), `retry` (a failed turn to do again,
   * with no open row there). For `new_only`: `read_elsewhere` (the agent read it, and was not given it), `delivered`
   * (given, and not settled), `rule` (the old rules do not call on it).
   */
  readonly cls: string;
  readonly agentId: string;
  readonly conversationId: string;
  readonly causeId: string | null;
  /** The other side calls the agent to the conversation too, for another message: only the reason differs, not the turn. */
  readonly sameTurn: boolean;
}

const keyOf = (agentId: string, conversationId: string, causeId: string | null): string => `${agentId} ${conversationId} ${causeId ?? "retry"}`;

/** What one comparison finds, in one snapshot. Exported for tests. */
export async function compareInSnapshot(tx: DbTx, wakeDepthLimit: number): Promise<Diff[]> {
  const needs: Need[] = await findNeeds(tx as unknown as DbPool, wakeDepthLimit);
  const rows = await openAgentRows(tx);
  const handed = new Map<string, OpenRow>();
  const openWhere = new Set<string>();
  for (const row of rows) {
    if (heldBecause(row, wakeDepthLimit) !== undefined) continue;
    handed.set(keyOf(row.debtorId, row.conversationId, row.causeId), row);
    openWhere.add(`${row.debtorId} ${row.conversationId}`);
  }
  const oldKeys = new Map<string, { agentId: string; conversationId: string; causeId: string | null; causeSeq: number }>();
  const oldWhere = new Set<string>();
  for (const need of needs) {
    oldWhere.add(`${need.agentId} ${need.conversationId}`);
    for (const cause of need.causes) {
      oldKeys.set(keyOf(need.agentId, need.conversationId, cause.id), { agentId: need.agentId, conversationId: need.conversationId, causeId: cause.id, causeSeq: cause.convSeq });
    }
    if (need.causes.length === 0 && need.retry !== undefined) {
      oldKeys.set(keyOf(need.agentId, need.conversationId, null), { agentId: need.agentId, conversationId: need.conversationId, causeId: null, causeSeq: 0 });
    }
  }

  const oldOnly = [...oldKeys].filter(([key, { agentId, conversationId, causeId }]) =>
    causeId === null ? !openWhere.has(`${agentId} ${conversationId}`) : !handed.has(key),
  );
  const newOnly = [...handed].filter(([key]) => !oldKeys.has(key));
  if (oldOnly.length === 0 && newOnly.length === 0) return [];

  const diffs: Diff[] = [];
  // Old only: what is on record of the message for the agent, if anything. A message from before the record began with
  // nothing on record is left out: only a question was recorded then.
  const asked = oldOnly.flatMap(([, value]) => (value.causeId === null ? [] : [value.causeId]));
  const [began] = await tx.select({ at: sql<Date | null>`min(${obligations.createdAt})` }).from(obligations);
  const recorded = asked.length === 0 ? [] : await tx
    .select({
      debtorId: obligations.debtorId,
      causeId: obligations.causeId,
      settledHow: obligations.settledHow,
      kind: obligations.kind,
      reason: obligations.reason,
      depth: obligations.depth,
      given: sql<boolean>`${obligations.givenAt} IS NOT NULL`,
    })
    .from(obligations)
    .where(inArray(obligations.causeId, asked));
  const before = began?.at == null || asked.length === 0 ? new Set<string>() : new Set(
    (await tx.select({ id: messages.id }).from(messages).where(and(inArray(messages.id, asked), lt(messages.createdAt, new Date(began.at))))).map((row) => row.id),
  );
  for (const [, { agentId, conversationId, causeId, causeSeq }] of oldOnly) {
    const sameTurn = openWhere.has(`${agentId} ${conversationId}`);
    if (causeId === null) {
      diffs.push({ side: "old_only", cls: "retry", agentId, conversationId, causeId, sameTurn });
      continue;
    }
    const row = recorded.find((each) => each.debtorId === agentId && each.causeId === causeId);
    if (row === undefined && before.has(causeId)) continue;
    const open = rows.find((each) => each.debtorId === agentId && each.causeId === causeId);
    const askedLater = rows.some((each) => each.debtorId === agentId && each.conversationId === conversationId && each.reason === "question" && each.causeSeq > causeSeq);
    const cls =
      row === undefined
        ? askedLater
          ? "before_question"
          : "no_row"
        : row.settledHow !== null
          ? `settled:${row.settledHow as ObligationSettlement}`
          : `held:${open === undefined ? "unseen" : (heldBecause(open, wakeDepthLimit) ?? "unknown")}`;
    diffs.push({ side: "old_only", cls, agentId, conversationId, causeId, sameTurn });
  }

  // New only: how far the old rules think the agent is done there.
  const positions = newOnly.length === 0 ? [] : await tx
    .select({ actorId: readStates.actorId, targetId: readStates.targetId, read: readStates.lastReadSeq, delivered: readStates.lastDeliveredSeq })
    .from(readStates)
    .where(
      and(
        eq(readStates.targetKind, "conv"),
        inArray(readStates.actorId, [...new Set(newOnly.map(([, row]) => row.debtorId))]),
        inArray(readStates.targetId, [...new Set(newOnly.map(([, row]) => row.conversationId))]),
      ),
    );
  for (const [, row] of newOnly) {
    const at = positions.find((each) => each.actorId === row.debtorId && each.targetId === row.conversationId);
    const cls = at !== undefined && row.causeSeq <= at.delivered ? "delivered" : at !== undefined && row.causeSeq <= at.read ? "read_elsewhere" : "rule";
    diffs.push({ side: "new_only", cls, agentId: row.debtorId, conversationId: row.conversationId, causeId: row.causeId, sameTurn: oldWhere.has(`${row.debtorId} ${row.conversationId}`) });
  }
  return diffs;
}

interface Seen {
  readonly diff: Diff;
  readonly firstAt: Date;
  comparisons: number;
}

export interface ObligationShadow {
  /** Compares now, unless one is under way or the last began less than two seconds ago. Never throws. */
  compareInBackground(): void;
  /** For tests: one comparison, awaited. */
  compareNow(): Promise<readonly Diff[]>;
}

export function createObligationShadow({
  db,
  wakeDepthLimit,
  now = () => new Date(),
  write = (line: Record<string, unknown>) => console.log(JSON.stringify(line)),
}: {
  readonly db: DbPool;
  readonly wakeDepthLimit: number;
  readonly now?: () => Date;
  readonly write?: (line: Record<string, unknown>) => void;
}): ObligationShadow {
  const current = new Map<string, Seen>();
  let running = false;
  let lastAt = 0;
  let forgottenAt = 0;

  const line = (event: string, diff: Diff, extra: Record<string, unknown>): void =>
    write({
      event,
      commit: deployedCommitShort(),
      side: diff.side,
      class: diff.cls,
      agent_id: diff.agentId,
      conversation_id: diff.conversationId,
      cause_id: diff.causeId,
      same_turn: diff.sameTurn,
      ...extra,
    });

  async function compareNow(): Promise<readonly Diff[]> {
    const at = now();
    const diffs = await db.transaction((tx) => compareInSnapshot(tx, wakeDepthLimit), { isolationLevel: "repeatable read", accessMode: "read only" });
    const found = new Map(diffs.map((diff) => [`${diff.side} ${keyOf(diff.agentId, diff.conversationId, diff.causeId)}`, diff]));
    for (const [key, diff] of found) {
      const seen = current.get(key);
      if (seen !== undefined) {
        seen.comparisons += 1;
        continue;
      }
      current.set(key, { diff, firstAt: at, comparisons: 1 });
      line("obligation_diff", diff, { at: at.toISOString() });
    }
    for (const [key, seen] of current) {
      if (found.has(key)) continue;
      current.delete(key);
      line("obligation_diff_gone", seen.diff, {
        first_at: seen.firstAt.toISOString(),
        at: at.toISOString(),
        comparisons: seen.comparisons,
        duration_ms: at.getTime() - seen.firstAt.getTime(),
      });
    }
    if (at.getTime() - forgottenAt >= 60 * 60_000) {
      forgottenAt = at.getTime();
      await db.delete(obligations).where(lt(obligations.settledAt, new Date(at.getTime() - SETTLED_RETENTION_MS)));
    }
    return diffs;
  }

  return {
    compareInBackground(): void {
      const at = now().getTime();
      if (running || at - lastAt < COMPARE_EVERY_MS) return;
      running = true;
      lastAt = at;
      compareNow()
        .catch((error: unknown) => console.error("Comparing who owes a response with the wake rules failed:", error))
        .finally(() => {
          running = false;
        });
    },
    compareNow,
  };
}
