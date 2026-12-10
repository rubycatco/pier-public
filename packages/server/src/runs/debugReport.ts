/**
 * The server's part of `pier debug report` (T-62; `@pier/shared/protocol`'s debugReport.ts says what a report
 * is for and what it may hold).
 *
 * Only what belongs to the agent asking, and only what it may see: its Runs, its wakes, what happened to what
 * needed it, and, when it asks about a message or a Task it can see, how that one stands for it. Each field is
 * picked by name; text written by anyone (messages, titles, notes, the reason a Run failed in words, a trace's
 * detail) is never read. A conversation, Run or wake is named only when everyone may see its conversation, so
 * that the report stays harmless wherever the agent posts it.
 */

import { and, asc, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  AGENT_RUNTIMES,
  PRIVATE,
  TASK_REF_PATTERN,
  debugReportCode,
  type DebugAboutMessage,
  type DebugAboutTask,
  type DebugReportBody,
  type DebugRunEntry,
  type DebugTraceEntry,
  type DebugWakeEntry,
  type ServerDebugReport,
  type TaskStatus,
  type TaskWaitingOn,
  type WakeTraceStep,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { everyoneSees, findConversation, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messageReceipts, messages, readStates, runs, taskDecisions, tasks, wakes, wakeTraces, wakeTraceSources } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError, TaskNotFoundError } from "../errors.ts";
import { TRACE_RETENTION_MS } from "./wakeTraces.ts";

/** How many of each list a report holds. */
export const DEBUG_REPORT_LIMITS = { runs: 10, wakes: 20, traces: 40, aboutTraces: 40, decisions: 10 } as const;

const DAY_MS = 24 * 60 * 60_000;

/** A model's name, as runtimes write them; anything else is not shown. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,79}$/;
const SESSION_STARTS: ReadonlySet<string> = new Set(["resumed", "fresh", "fresh_cold"]);
const RUNTIMES: ReadonlySet<string> = new Set(AGENT_RUNTIMES);

/** How the conversation joined as `conversations` is written in a report: its target, or `private`. */
function refFor(actorId: string): SQL<string> {
  return sql<string>`CASE WHEN ${everyoneSees} THEN ${targetFor(actorId)} ELSE ${PRIVATE} END`;
}

/** The conversation joined as `conversations` is one everyone may see. */
const isPublic = sql<boolean>`coalesce(${everyoneSees}, false)`;

export async function debugReport(db: DbPool, actor: Actor, body: DebugReportBody, now: Date): Promise<ServerDebugReport> {
  const about = body.about === undefined ? null : await aboutOf(db, actor, body.about.trim(), now);
  const latest = await runsOf(db, actor.id, undefined);
  const current = actor.run === undefined ? undefined : (await runsOf(db, actor.id, actor.run.id))[0];
  return {
    agent: `@${actor.handle}`,
    at: now.toISOString(),
    current_run: current ?? null,
    runs: latest,
    wakes: await wakesOf(db, actor.id, now),
    traces: await tracesOf(db, actor.id, eq(wakeTraces.agentId, actor.id), now, "latest"),
    about,
  };
}

/** The agent's latest Runs, newest first; or the one Run `runId`, if it is the agent's. */
async function runsOf(db: DbPool, agentId: string, runId: string | undefined): Promise<DebugRunEntry[]> {
  const rows = await db
    .select({
      id: runs.id,
      isPublic,
      ref: refFor(agentId),
      status: runs.status,
      runtime: runs.runtime,
      model: runs.model,
      sessionStart: runs.sessionStart,
      wakeDepth: runs.wakeDepth,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      failure: sql<string | null>`(SELECT ${wakeTraces.reason} FROM ${wakeTraces}
        WHERE ${wakeTraces.runId} = ${runs.id} AND ${wakeTraces.step} = 'failed'
        ORDER BY ${wakeTraces.at} DESC, ${wakeTraces.seq} DESC LIMIT 1)`,
    })
    .from(runs)
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(runs.agentId, agentId), runId === undefined ? undefined : eq(runs.id, runId)))
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(DEBUG_REPORT_LIMITS.runs);
  return rows.map((row) => ({
    id: row.isPublic ? row.id : null,
    conversation: row.ref,
    status: row.status,
    runtime: row.runtime === null ? null : RUNTIMES.has(row.runtime) ? row.runtime : "other",
    model: row.model === null ? null : MODEL_NAME.test(row.model) ? row.model : "other",
    session_start: row.sessionStart !== null && SESSION_STARTS.has(row.sessionStart) ? row.sessionStart : null,
    wake_depth: row.wakeDepth,
    started_at: row.startedAt.toISOString(),
    ended_at: row.endedAt?.toISOString() ?? null,
    failure: debugReportCode(row.failure),
  }));
}

/** The agent's wakes still to come, and those that came or were called off in the last day. */
async function wakesOf(db: DbPool, agentId: string, now: Date): Promise<DebugWakeEntry[]> {
  const since = new Date(now.getTime() - DAY_MS);
  const rows = await db
    .select({
      number: wakes.wakeNumber,
      isPublic,
      ref: refFor(agentId),
      dueAt: wakes.dueAt,
      firedAt: wakes.firedAt,
      canceledAt: wakes.canceledAt,
    })
    .from(wakes)
    .innerJoin(conversations, eq(conversations.id, wakes.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        eq(wakes.agentId, agentId),
        or(and(isNull(wakes.firedAt), isNull(wakes.canceledAt)), gt(wakes.firedAt, since), gt(wakes.canceledAt, since)),
      ),
    )
    .orderBy(desc(wakes.dueAt), desc(wakes.wakeNumber))
    .limit(DEBUG_REPORT_LIMITS.wakes);
  return rows.map((row) => ({
    number: row.isPublic ? row.number : null,
    conversation: row.ref,
    due_at: row.dueAt.toISOString(),
    fired_at: row.firedAt?.toISOString() ?? null,
    canceled_at: row.canceledAt?.toISOString() ?? null,
  }));
}

/**
 * Records of the agent's of the last week that `where` picks, of no conversation or one the agent may see:
 * the latest first, or the oldest first.
 */
async function tracesOf(db: DbPool, agentId: string, where: SQL, now: Date, order: "latest" | "oldest"): Promise<DebugTraceEntry[]> {
  const rows = await db
    .select({
      at: wakeTraces.at,
      step: wakeTraces.step,
      reason: wakeTraces.reason,
      ref: sql<string | null>`CASE WHEN ${conversations.id} IS NULL THEN NULL ELSE ${refFor(agentId)} END`,
      runId: wakeTraces.runId,
      deliverySeq: wakeTraces.deliverySeq,
      turnSeq: wakeTraces.turnSeq,
    })
    .from(wakeTraces)
    .leftJoin(conversations, eq(conversations.id, wakeTraces.conversationId))
    .leftJoin(root, isRootOfConversation)
    .where(
      and(
        where,
        eq(wakeTraces.agentId, agentId),
        gt(wakeTraces.at, new Date(now.getTime() - TRACE_RETENTION_MS)),
        or(isNull(wakeTraces.conversationId), visibleTo(agentId)),
      ),
    )
    .orderBy(...(order === "latest" ? [desc(wakeTraces.at), desc(wakeTraces.seq)] : [asc(wakeTraces.at), asc(wakeTraces.seq)]))
    .limit(order === "latest" ? DEBUG_REPORT_LIMITS.traces : DEBUG_REPORT_LIMITS.aboutTraces);
  // A record names a Run, and that Run's own numbers, only when the Run's conversation is public too: a record of
  // a public channel may name the Run in a direct conversation that kept the agent busy.
  const shownRuns = await publicRuns(db, rows.flatMap((row) => (row.runId === null ? [] : [row.runId])));
  return rows.map((row) => {
    const shown = row.runId !== null && shownRuns.has(row.runId);
    return {
      at: row.at.toISOString(),
      step: row.step as WakeTraceStep,
      reason: debugReportCode(row.reason),
      conversation: row.ref,
      run: shown ? row.runId : null,
      delivery_seq: shown ? row.deliverySeq : null,
      turn_seq: shown ? row.turnSeq : null,
    };
  });
}

/** Those of the Runs whose conversation everyone may see. */
async function publicRuns(db: DbPool, runIds: readonly string[]): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .innerJoin(conversations, eq(conversations.id, runs.targetConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(runs.id, [...new Set(runIds)]), everyoneSees));
  return new Set(rows.map((row) => row.id));
}

/**
 * What `--about` names: a Task as `T-n`, or a message as `<target>:<seq>`. One the agent may not see is
 * answered exactly as one that does not exist, with words made of what it asked alone.
 */
async function aboutOf(db: DbPool, actor: Actor, about: string, now: Date): Promise<DebugAboutMessage | DebugAboutTask> {
  if (TASK_REF_PATTERN.test(about)) return taskAbout(db, actor, about.toUpperCase());
  const at = about.lastIndexOf(":");
  const seq = Number(about.slice(at + 1));
  if (at < 1 || !/^[1-9]\d{0,14}$/.test(about.slice(at + 1))) {
    throw new InvalidRequestError("Name what the report is about as T-<number>, or a message as <target>:<number>, such as #general:12.");
  }
  const target = about.slice(0, at);
  const missing = new ConversationNotFoundError(about);
  const conversation = await findConversation(db, actor.id, parseTarget(target));
  if (conversation === undefined) throw missing;

  const [message] = await db
    .select({
      id: messages.id,
      createdAt: messages.createdAt,
      senderKind: actors.kind,
      isPublic,
      lastReadSeq: readStates.lastReadSeq,
      lastDeliveredSeq: readStates.lastDeliveredSeq,
      receivedAt: messageReceipts.receivedAt,
      readAt: messageReceipts.readAt,
      hasReceipt: sql<boolean>`${messageReceipts.messageId} IS NOT NULL`,
    })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(
      readStates,
      and(eq(readStates.actorId, actor.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, messages.conversationId)),
    )
    .leftJoin(messageReceipts, and(eq(messageReceipts.messageId, messages.id), eq(messageReceipts.actorId, actor.id)))
    .where(and(eq(messages.conversationId, conversation.id), eq(messages.convSeq, seq)))
    .limit(1);
  if (message === undefined) throw missing;

  const sources = db.select({ id: wakeTraceSources.traceId }).from(wakeTraceSources).where(eq(wakeTraceSources.messageId, message.id));
  return {
    kind: "message",
    ref: message.isPublic ? `${conversation.target}:${seq}` : PRIVATE,
    sent_at: message.createdAt.toISOString(),
    sent_by: message.senderKind,
    read: (message.lastReadSeq ?? 0) >= seq,
    delivered: (message.lastDeliveredSeq ?? 0) >= seq,
    receipt: message.hasReceipt
      ? { received_at: message.receivedAt?.toISOString() ?? null, read_at: message.readAt?.toISOString() ?? null }
      : null,
    traces: await tracesOf(db, actor.id, inArray(wakeTraces.id, sources), now, "oldest"),
  };
}

async function taskAbout(db: DbPool, actor: Actor, ref: string): Promise<DebugAboutTask> {
  const conversation = await findConversation(db, actor.id, parseTarget(ref));
  const [task] =
    conversation === undefined
      ? []
      : await db
          .select({
            id: tasks.id,
            status: tasks.status,
            waitingOn: tasks.waitingOn,
            assigneeId: tasks.assigneeId,
            isPublic,
            liveRun: sql<string | null>`(SELECT ${runs.status} FROM ${runs}
              WHERE ${runs.taskId} = ${tasks.id} AND ${inArray(runs.status, [...ACTIVE_RUN_STATUSES])} LIMIT 1)`,
          })
          .from(tasks)
          .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
          .innerJoin(root, isRootOfConversation)
          .where(eq(tasks.workroomConversationId, conversation.id))
          .limit(1);
  if (task === undefined) throw new TaskNotFoundError(ref);
  const decisions = await db
    .select({ decision: taskDecisions.decision, decidedAt: taskDecisions.decidedAt })
    .from(taskDecisions)
    .where(eq(taskDecisions.taskId, task.id))
    .orderBy(desc(taskDecisions.decidedAt))
    .limit(DEBUG_REPORT_LIMITS.decisions);
  return {
    kind: "task",
    ref: task.isPublic ? ref : PRIVATE,
    status: task.status as TaskStatus,
    waiting_on: task.waitingOn as TaskWaitingOn | null,
    yours: task.assigneeId === actor.id,
    live_run: task.liveRun,
    decisions: decisions.toReversed().map((row) => ({ decision: row.decision, at: row.decidedAt.toISOString() })),
  };
}
