/**
 * The record of what messages led to, for the owner to look at (T-18), and for agents as far as they may see
 * (T-408, wakeTracesForAgents.ts): who they would wake, why nobody was woken
 * yet, which Run they were handed to, and what that Run did with them. `@pier/shared/protocol`'s traces.ts says
 * what each step means.
 *
 * Written after what it tells of took effect, and read by no decision: what needs an agent is still worked out
 * anew from the messages and read states each pass. Writing it never stands in the way of that work: a write that
 * fails is logged and forgotten.
 *
 * It holds waits with their reason (`no_slot`, `backoff`, `busy`, `turn_in_flight` and others; one record per agent
 * and message, only when the reason changes, the last reason read back from the table after a restart), Runs made,
 * deliveries into a Run, idle Runs stopped for another conversation, inbox notices, wakes held back by the hop limit,
 * channel broadcasts that only counted as unread, the turn starts and ends a Run reports (numbered by the daemon's
 * per-Run increasing `turn_seq`; a resent turn number is recorded once), and failures, saying whether the server or
 * the runtime decided. One delivery is one row, linked through `wake_trace_sources` to every message it answers.
 * Rows are kept 7 days. All that outlives them is when each numbered turn started, which moves to the turn's own row
 * (`run_turn_usage.started_at`) as its record is deleted. The owner reads every record as written: `GET /api/debug/messages/:id/trace`,
 * `GET /api/debug/traces`, and `trace:new` on `/ws/web` (owners only). Agents read the same two endpoints with
 * `pier debug trace [<target>:<seq>] [--agent] [--run]`; anyone else gets `FORBIDDEN`. Looking marks nothing read:
 * the CLI finds the message through `GET /api/refs`.
 */

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";

import type { WakeTraceDto, WakeTraceStep } from "@pier/shared/protocol";

import { isOwner, requireOwnerOrAgent } from "../auth/permissions.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { AgentNotFoundError } from "../errors.ts";
import type { Actor } from "../auth/tokens.ts";
import { actors, conversations, messages, runTurnUsage, wakeTraces, wakeTraceSources } from "../db/schema.ts";
import { agentSight, forAgent } from "./wakeTracesForAgents.ts";
import { actorNamed } from "../actors/handles.ts";

/** How many ids one statement takes: however many messages wait, each keeps its record, in statements of this size. */
const CHUNK = 500;
const inChunks = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, index) => items.slice(index * CHUNK, (index + 1) * CHUNK));

/** How long records are kept. */
export const TRACE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export interface TraceEntry {
  readonly step: WakeTraceStep;
  readonly reason?: string | null | undefined;
  readonly agentId?: string | null | undefined;
  readonly conversationId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly deliverySeq?: number | null | undefined;
  readonly turnSeq?: number | null | undefined;
  readonly detail?: Readonly<Record<string, unknown>> | undefined;
  /** What the record answers: the messages that needed the agent. */
  readonly sources?: readonly string[] | undefined;
  /** Set for what may be reported twice: a second entry with the same key is not recorded. */
  readonly dedupeKey?: string | undefined;
}

/**
 * Records the entries. Resolves to how many were new. Inside a transaction of the caller's, the records stand or
 * fall with it; a failure of their own is kept to a savepoint and does not undo the caller's work.
 */
export async function writeTraces(executor: DbPool | DbTx, entries: readonly TraceEntry[], at: Date): Promise<number> {
  if (entries.length === 0) return 0;
  try {
    return await executor.transaction(async (tx) => {
      // A thread the owner deleted takes its records with it (conversations/threadDelete.ts): what is about it, or
      // came of a message that went with it, is left out here rather than fail the rest. What is kept is held (KEY
      // SHARE, in id order) until written, so a deletion under way is waited for rather than met by the insert.
      const named = [...new Set(entries.flatMap((entry) => (entry.conversationId == null ? [] : [entry.conversationId])))];
      const there =
        named.length === 0
          ? new Set<string>()
          : new Set(
              (await tx.select({ id: conversations.id }).from(conversations).where(inArray(conversations.id, named)).orderBy(asc(conversations.id)).for("key share")).map(
                (row) => row.id,
              ),
            );
      let written = 0;
      for (const entry of entries) {
        if (entry.conversationId != null && !there.has(entry.conversationId)) continue;
        const [row] = await tx
          .insert(wakeTraces)
          .values({
            at,
            step: entry.step,
            reason: entry.reason ?? null,
            agentId: entry.agentId ?? null,
            conversationId: entry.conversationId ?? null,
            runId: entry.runId ?? null,
            deliverySeq: entry.deliverySeq ?? null,
            turnSeq: entry.turnSeq ?? null,
            detail: { ...entry.detail },
            dedupeKey: entry.dedupeKey ?? null,
          })
          .onConflictDoNothing({ target: wakeTraces.dedupeKey })
          .returning({ id: wakeTraces.id });
        if (row === undefined) continue;
        written += 1;
        for (const sources of inChunks([...new Set(entry.sources ?? [])])) {
          // Held until written: one a deletion holds is waited for, and left out once gone.
          const kept = await tx.select({ id: messages.id }).from(messages).where(inArray(messages.id, sources)).orderBy(asc(messages.id)).for("key share");
          if (kept.length === 0) continue;
          await tx
            .insert(wakeTraceSources)
            .values(kept.map((message) => ({ traceId: row.id, messageId: message.id })))
            .onConflictDoNothing();
        }
      }
      return written;
    });
  } catch (error) {
    console.error("Recording what a message led to failed:", error);
    return 0;
  }
}

/** A turn that failed and is done again: the Run it failed in, and what of its conversation it had been given. */
export interface FailedTurn {
  readonly runId: string;
  /** What it was given came after this message of the Run's conversation… */
  readonly from: number;
  /** …up to this one. */
  readonly through: number;
}

/**
 * The messages each failed turn was handed, by the records of its Run's start and deliveries: what the turn done
 * again still answers, though the agent may have read them since. Only what that turn was given: what an earlier
 * turn of the same Run was given and ended well with is not done again.
 */
export async function sourcesHandedTo(db: DbPool, turns: readonly FailedTurn[]): Promise<Map<string, string[]>> {
  const handed = new Map<string, string[]>();
  if (turns.length === 0) return handed;
  const rows = await db
    .selectDistinct({ runId: wakeTraces.runId, messageId: wakeTraceSources.messageId, convSeq: messages.convSeq })
    .from(wakeTraceSources)
    .innerJoin(wakeTraces, eq(wakeTraces.id, wakeTraceSources.traceId))
    // In the conversation the delivery was for: each conversation numbers its own messages.
    .innerJoin(messages, and(eq(messages.id, wakeTraceSources.messageId), eq(messages.conversationId, wakeTraces.conversationId)))
    .where(and(inArray(wakeTraces.runId, [...new Set(turns.map((turn) => turn.runId))]), inArray(wakeTraces.step, ["run_started", "delivered"])))
    .orderBy(asc(messages.convSeq));
  for (const turn of turns) {
    const given = rows.filter((row) => row.runId === turn.runId && row.convSeq > turn.from && row.convSeq <= turn.through);
    if (given.length > 0) handed.set(turn.runId, [...new Set(given.map((row) => row.messageId))]);
  }
  return handed;
}

/**
 * Forgets records older than a week, and keeps when each turn started with the turn (`run_turn_usage.started_at`). One
 * statement does both, so one that fails forgets nothing and the next hour's makes up for it. The start is when the
 * server heard of it and the end is by the daemon's clock: a start after its end is kept as the end, a turn of no
 * length. A start kept before stays: a daemon may report the turn again once the first record of it is gone.
 */
export async function forgetOldTraces(db: DbPool, now: Date): Promise<void> {
  const gone = db.$with("gone").as(
    db
      .delete(wakeTraces)
      .where(lt(wakeTraces.at, new Date(now.getTime() - TRACE_RETENTION_MS)))
      .returning({ step: wakeTraces.step, runId: wakeTraces.runId, turnSeq: wakeTraces.turnSeq, at: wakeTraces.at }),
  );
  await db
    .with(gone)
    .update(runTurnUsage)
    .set({ startedAt: sql`least(${gone.at}, ${runTurnUsage.endedAt})` })
    .from(gone)
    .where(and(eq(gone.step, "turn_start"), eq(runTurnUsage.runId, gone.runId), eq(runTurnUsage.turnSeq, gone.turnSeq), isNull(runTurnUsage.startedAt)));
}

/** A step and why, as compared from one record of an agent and a message to the next. */
const stateOf = (step: string, reason: string | null | undefined): string => `${step} ${reason ?? ""}`;
const MAX_REMEMBERED = 20_000;

/** What needs an agent and waits, as a pass found it. */
export interface Wait {
  readonly agentId: string;
  readonly conversationId: string;
  readonly reason: string;
  readonly runId?: string | undefined;
  readonly detail?: Readonly<Record<string, unknown>> | undefined;
  /** The messages that need the agent there. None for a turn to be done again with nothing new. */
  readonly sources: readonly string[];
}

/**
 * Records what waits only when it changed: for each agent and message, a wait is recorded when the last record
 * of the two says something else. Twenty passes waiting for a slot leave one record; waiting for a slot, then
 * for a backoff, then for a slot again leaves three. What was last recorded is remembered, and after a restart
 * read back from the records, so a restart records nothing anew.
 */
export interface TraceRecorder {
  /** Records the entries; for those with sources, remembers what they say of each agent and message. */
  record(entries: readonly TraceEntry[]): Promise<void>;
  /** Records what waits and has changed since it was last recorded. */
  recordWaits(waits: readonly Wait[]): Promise<void>;
}

/** What the recorder remembers a record under: each agent and message, or the agent and conversation when there is no message. */
const keysOf = (agentId: string | null | undefined, conversationId: string | null | undefined, sources: readonly string[]): string[] =>
  agentId === null || agentId === undefined
    ? []
    : sources.length > 0
      ? sources.map((id) => `${agentId} ${id}`)
      : conversationId === null || conversationId === undefined
        ? []
        : [`${agentId} conv:${conversationId}`];

export function createTraceRecorder({
  db,
  now,
  onRecorded,
}: {
  readonly db: DbPool;
  readonly now: () => Date;
  readonly onRecorded?: (() => void) | undefined;
}): TraceRecorder {
  /** `<agent> <message>` (or `<agent> conv:<conversation>` for a wait with no message) → its last state. */
  const last = new Map<string, string>();
  const remember = (key: string, state: string): void => {
    if (last.size >= MAX_REMEMBERED && !last.has(key)) last.clear();
    last.set(key, state);
  };

  /** Fills in what was last recorded for pairs not remembered, from the records. */
  async function recall(pairs: readonly { readonly agentId: string; readonly messageId: string }[]): Promise<void> {
    const unknown = pairs.filter(({ agentId, messageId }) => !last.has(`${agentId} ${messageId}`));
    if (unknown.length === 0) return;
    const agentIds = [...new Set(unknown.map((pair) => pair.agentId))];
    for (const messageIds of inChunks([...new Set(unknown.map((pair) => pair.messageId))])) {
      const rows = await db
        .selectDistinctOn([wakeTraces.agentId, wakeTraceSources.messageId], {
          agentId: wakeTraces.agentId,
          messageId: wakeTraceSources.messageId,
          step: wakeTraces.step,
          reason: wakeTraces.reason,
        })
        .from(wakeTraceSources)
        .innerJoin(wakeTraces, eq(wakeTraces.id, wakeTraceSources.traceId))
        .where(and(inArray(wakeTraces.agentId, agentIds), inArray(wakeTraceSources.messageId, messageIds)))
        .orderBy(wakeTraces.agentId, wakeTraceSources.messageId, desc(wakeTraces.at), desc(wakeTraces.seq));
      for (const row of rows) {
        if (row.agentId !== null) remember(`${row.agentId} ${row.messageId}`, stateOf(row.step, row.reason));
      }
    }
    // Nothing recorded: remembered as such, so the question is not asked again each pass.
    for (const { agentId, messageId } of unknown) {
      const key = `${agentId} ${messageId}`;
      if (!last.has(key)) remember(key, "");
    }
  }

  async function record(entries: readonly TraceEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const written = await writeTraces(db, entries, now());
    for (const entry of entries) {
      for (const key of keysOf(entry.agentId, entry.conversationId, entry.sources ?? [])) remember(key, stateOf(entry.step, entry.reason));
    }
    if (written > 0) onRecorded?.();
  }

  async function recordWaits(waits: readonly Wait[]): Promise<void> {
    if (waits.length === 0) return;
    try {
      await recall(waits.flatMap((wait) => wait.sources.map((messageId) => ({ agentId: wait.agentId, messageId }))));
    } catch (error) {
      console.error("Reading what was last recorded of a wait failed:", error);
      return;
    }
    const changed: TraceEntry[] = [];
    for (const wait of waits) {
      const state = stateOf("waiting", wait.reason);
      if (wait.sources.length === 0) {
        if (last.get(`${wait.agentId} conv:${wait.conversationId}`) === state) continue;
        changed.push(toEntry(wait, []));
        continue;
      }
      const fresh = wait.sources.filter((id) => last.get(`${wait.agentId} ${id}`) !== state);
      if (fresh.length > 0) changed.push(toEntry(wait, fresh));
    }
    await record(changed);
  }

  return { record, recordWaits };
}

const toEntry = (wait: Wait, sources: readonly string[]): TraceEntry => ({
  step: "waiting",
  reason: wait.reason,
  agentId: wait.agentId,
  conversationId: wait.conversationId,
  runId: wait.runId,
  detail: wait.detail,
  sources,
});

// --- Reading ---

/** Who may read the records: the owner, and every agent as far as it may see (wakeTracesForAgents.ts). */
const READERS = "Only the owner, or an agent, may read wake records.";
export const requireTraceReader = (actor: Pick<Actor, "kind" | "role">): void => requireOwnerOrAgent(actor, READERS);

const MAX_TRACES = 500;

/** The trace columns as the API shows them, for a query with `conversations` left-joined on the trace's. */
function traceColumns(viewerId: string) {
  return {
    id: wakeTraces.id,
    seq: wakeTraces.seq,
    at: wakeTraces.at,
    step: wakeTraces.step,
    reason: wakeTraces.reason,
    agentHandle: actors.handle,
    conversationId: wakeTraces.conversationId,
    conversationTarget: sql<string | null>`CASE WHEN "conversations"."id" IS NULL THEN NULL ELSE ${targetFor(viewerId)} END`,
    runId: wakeTraces.runId,
    deliverySeq: wakeTraces.deliverySeq,
    turnSeq: wakeTraces.turnSeq,
    detail: wakeTraces.detail,
    sources: sql<string[]>`coalesce((SELECT array_agg(${wakeTraceSources.messageId} ORDER BY ${messages.convSeq})
      FROM ${wakeTraceSources} JOIN ${messages} ON ${messages.id} = ${wakeTraceSources.messageId}
      WHERE ${wakeTraceSources.traceId} = ${wakeTraces.id}), '{}')`,
  };
}

type TraceRow = Awaited<ReturnType<ReturnType<typeof selectTraces>["execute"]>>[number];

/** Records the viewer may see: of a conversation the viewer may see, or, for the owner, of none. */
function selectTraces(db: DbPool, viewer: Actor, where: SQL | undefined) {
  const owner = isOwner(viewer);
  return db
    .select(traceColumns(viewer.id))
    .from(wakeTraces)
    .leftJoin(actors, eq(actors.id, wakeTraces.agentId))
    .leftJoin(conversations, eq(conversations.id, wakeTraces.conversationId))
    .leftJoin(root, isRootOfConversation)
    .where(and(where, owner ? or(isNull(wakeTraces.conversationId), visibleTo(viewer.id)) : visibleTo(viewer.id)));
}

/** The records as the viewer is shown them: as written to the owner, what it may see of them to an agent. */
async function shownTo(db: DbPool, viewer: Actor, rows: readonly TraceRow[], givenTo?: Map<string, string | null>): Promise<WakeTraceDto[]> {
  const records = rows.map((row) => toDto(row, givenTo));
  if (isOwner(viewer)) return records;
  const sight = await agentSight(db, viewer.id, rows);
  return records.map((record) => forAgent(record, sight));
}

function toDto(row: TraceRow, givenTo?: Map<string, string | null>): WakeTraceDto {
  return {
    id: row.id,
    at: row.at.toISOString(),
    step: row.step as WakeTraceStep,
    reason: row.reason,
    agent_handle: row.agentHandle,
    conversation_id: row.conversationId,
    conversation_target: row.conversationTarget,
    run_id: row.runId,
    delivery_seq: row.deliverySeq,
    turn_seq: row.turnSeq,
    source_message_ids: row.sources,
    ...(givenTo?.has(row.id) === true ? { given_to_turn_end_id: givenTo.get(row.id) ?? null } : {}),
    detail: row.detail,
  };
}

/**
 * For each delivery among the records, the `turn_end` of the turn that was given it: the first of its Run's
 * after it whose `delivery_seq` (the `delivered_through` it reported) reached the delivery's. Null while none has.
 */
/** The order records happened in: by time, and by the order they were recorded within the same instant. */
const inOrder = (a: Pick<TraceRow, "at" | "seq">, b: Pick<TraceRow, "at" | "seq">): number => a.at.getTime() - b.at.getTime() || a.seq - b.seq;

function turnsGiven(rows: readonly TraceRow[]): Map<string, string | null> {
  const ends = rows.filter((row) => row.step === "turn_end" && row.runId !== null && row.deliverySeq !== null);
  const given = new Map<string, string | null>();
  for (const row of rows) {
    if ((row.step !== "run_started" && row.step !== "delivered") || row.runId === null || row.deliverySeq === null) continue;
    const seq = row.deliverySeq;
    const end = ends.find((candidate) => candidate.runId === row.runId && inOrder(row, candidate) < 0 && (candidate.deliverySeq ?? 0) >= seq);
    given.set(row.id, end?.id ?? null);
  }
  return given;
}

/**
 * What the message led to, oldest first: the records that answer it, and what the Runs among them recorded from
 * the first of those on, until each ended. Undefined when the viewer may not see the message.
 */
export async function traceOfMessage(db: DbPool, viewer: Actor, messageId: string) {
  requireTraceReader(viewer);
  const viewerId = viewer.id;
  if (!UUID.test(messageId)) return undefined;
  const [message] = await db
    .select({ id: messages.id, conversationId: messages.conversationId, convSeq: messages.convSeq })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(messages.id, messageId), visibleTo(viewerId)));
  if (message === undefined) return undefined;

  const linked = await selectTraces(
    db,
    viewer,
    sql`EXISTS (SELECT 1 FROM ${wakeTraceSources} WHERE ${wakeTraceSources.traceId} = ${wakeTraces.id} AND ${wakeTraceSources.messageId} = ${messageId})`,
  )
    .orderBy(asc(wakeTraces.at), asc(wakeTraces.seq))
    .limit(MAX_TRACES);
  // What each Run reported once it was handed the message: from its first record that answers it on.
  const reached = new Map<string, number>();
  for (const row of linked) {
    if (row.runId === null || (row.step !== "run_started" && row.step !== "delivered")) continue;
    if (!reached.has(row.runId)) reached.set(row.runId, row.seq);
  }
  const ofRuns =
    reached.size === 0
      ? []
      : await selectTraces(
          db,
          viewer,
          and(
            or(...[...reached].map(([runId, from]) => and(eq(wakeTraces.runId, runId), gt(wakeTraces.seq, from)))),
            inArray(wakeTraces.step, ["turn_start", "turn_end", "failed", "run_stopped"]),
          ),
        )
          .orderBy(asc(wakeTraces.at), asc(wakeTraces.seq))
          .limit(MAX_TRACES);
  const byId = new Map([...linked, ...ofRuns].map((row) => [row.id, row]));
  const all = [...byId.values()].toSorted(inOrder);
  const givenTo = turnsGiven(all);
  // What a Run did after the last turn that was given the message and ended well is no longer about it. While a
  // delivery of it has not ended its turn, or that turn failed, the Run's records go on to its end.
  const until = new Map<string, number>();
  for (const row of linked) {
    if (row.runId === null || !givenTo.has(row.id)) continue;
    const end = byId.get(givenTo.get(row.id) ?? "");
    const endSeq = end === undefined || end.reason !== "ok" ? Number.POSITIVE_INFINITY : end.seq;
    until.set(row.runId, Math.max(until.get(row.runId) ?? 0, endSeq));
  }
  const linkedIds = new Set(linked.map((row) => row.id));
  const rows = all.filter((row) => linkedIds.has(row.id) || row.runId === null || row.seq <= (until.get(row.runId) ?? Number.POSITIVE_INFINITY));
  return {
    message: { id: message.id, conversation_id: message.conversationId, conv_seq: message.convSeq },
    traces: await shownTo(db, viewer, rows, givenTo),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface TraceFilter {
  /** An agent's handle, with or without its `@`. */
  readonly agentHandle?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly runId?: string | undefined;
  /** From `next_before`: only records older than this one. */
  readonly before?: { readonly at: Date; readonly seq: number } | undefined;
  readonly limit: number;
}

/** The latest records, newest first. */
export async function listTraces(db: DbPool, viewer: Actor, filter: TraceFilter) {
  requireTraceReader(viewer);
  const limit = Math.max(1, Math.min(filter.limit, MAX_TRACES));
  let agentId: string | undefined;
  if (filter.agentHandle !== undefined) {
    const handle = filter.agentHandle.replace(/^@/u, "");
    const [agent] = await db.select({ id: actors.id }).from(actors).where(and(actorNamed(handle), eq(actors.kind, "agent")));
    if (agent === undefined) throw new AgentNotFoundError(handle);
    agentId = agent.id;
  }
  const rows = await selectTraces(
    db,
    viewer,
    and(
      agentId === undefined ? undefined : eq(wakeTraces.agentId, agentId),
      filter.conversationId === undefined ? undefined : eq(wakeTraces.conversationId, filter.conversationId),
      filter.runId === undefined ? undefined : eq(wakeTraces.runId, filter.runId),
      filter.before === undefined
        ? undefined
        : or(lt(wakeTraces.at, filter.before.at), and(eq(wakeTraces.at, filter.before.at), lt(wakeTraces.seq, filter.before.seq))),
    ),
  )
    .orderBy(desc(wakeTraces.at), desc(wakeTraces.seq))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const lastRow = page.at(-1);
  return {
    traces: await shownTo(db, viewer, page),
    next_before: rows.length > limit && lastRow !== undefined ? `${lastRow.at.toISOString()}_${lastRow.seq}` : null,
  };
}

/** Reads a `next_before` cursor; undefined when it is not one. */
export function parseTraceCursor(text: string): { readonly at: Date; readonly seq: number } | undefined {
  const at = text.lastIndexOf("_");
  if (at <= 0) return undefined;
  const when = new Date(text.slice(0, at));
  const seq = Number(text.slice(at + 1));
  if (Number.isNaN(when.getTime()) || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  return { at: when, seq };
}
