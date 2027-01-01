/**
 * Open Tasks never go silent (T-1012): when nothing is left that would bring whoever has a Task back to it, Pier
 * checks in. Everything else that wakes an agent is said once, when something happens (a wake comes due, an answer,
 * a pull request's checks); miss one, and a Task that is still being worked on stops with nobody coming back to it.
 *
 * Quiet: a Task to do or in progress, of an agent that is not archived, in a workroom that is not, held up by no
 * other Task, whose agent has had a Run there that is not at work now, and since whose last turn there ended
 * (`last_turn_ended_at`; a Run ended between turns keeps its turn's end, so ending an idle Run does not put the quiet
 * off) `CHECK_IN_AFTER_MS` have passed with nothing that would bring the agent back:
 * - no wake of its still to come there, once or by a rule, however far ahead (it chose when to come back);
 * - no command it started there with `pier bg --wake` still running (background/backgroundWakes.ts). Which run is
 *   known from the daemons only, so the first look waits `LOOK_EVERY_MS` for them to report to a server just started;
 * - nothing there that it owes a response to and that may be handed over now (`firstOwedIn`), as when its machine is
 *   away, every slot is taken or it waits out failures: that is served when it can be, and nothing is added to it;
 * - no turn there to be done again (`retry_through` past what it was given, as `findRetries` reads it).
 * A Task that waits, for anyone or anything, is not to do or in progress, so it is never quiet. Nor is one whose
 * agent's last Run there was stopped in the middle of a turn, as an owner's Stop does, or failed with a turn in flight
 * that Pier then gave up on: what a person or Pier ended stays ended until something happens there.
 *
 * Checking in: an event in the workroom, as what became of a Task's pull request is (tasks/prWatch.ts): shown as Pier
 * server's, stored under the agent's name, not unread, and it wakes whoever has the Task (`wakes_assignee`), one hop
 * further than the Run whose turn ended. Each quiet spell is checked in on once: its event keeps the turn's end
 * (`check_in.quiet_since`), looked for under the workroom's lock before one is written.
 *
 * Not again and again: check-ins count from the last thing there that would wake the agent and that is no check-in
 * (a person's or another agent's message, a change to the Task by someone else, what became of its pull request, a
 * wake of its own coming due), by `conv_seq`, and only those for the agent that has the Task now. What the agent
 * says itself, a line that wakes nobody, or a record of a label does not count. After `CHECK_INS` in a row the next
 * quiet spell gets one notice instead, which wakes no agent and tells the owner who sees the workroom (`ownerWhoSees`),
 * by a mention that makes them follow it, so it needs them in their inbox; with no owner who sees it, the notice is
 * only there. The notice is also what a check-in becomes when it would wake nobody, its hop at the limit for changes
 * to Tasks. Nothing comes after a notice until something there counts. The Task stays as it was: what comes later,
 * a pull request's checks among them, wakes the agent as before.
 *
 * Every minute at most, from the orchestrator's pass, each quiet Task in a transaction of its own that locks, in the
 * order every change to a Task does, the Task's row, the Run's, then the workroom, and asks again: a wake being set,
 * the Task starting to wait, or a message arriving at the same moment either comes first and is seen, or waits for
 * the check-in. One that fails is logged and skipped, and the pass goes on.
 */

import { and, asc, desc, eq, gt, inArray, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { ACTIVE_RUN_STATUSES, CHECK_IN_AFTER_MS, CHECK_IN_LOOK_EVERY_MS, CHECK_IN_STATUSES, formatMinute, taskRef } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, panels, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { follow } from "../conversations/readState.ts";
import { enqueueMessagePush } from "../push/queue.ts";
import { firstOwedIn } from "../obligations/owed.ts";
import { SELF_WAKE, taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";
import { heldUpByNothing } from "./dependencies.ts";
import { quietSinceOf } from "./quietSince.ts";
import { handleOf, ownerWhoSees } from "./taskActors.ts";

/** How long a Task stays quiet before Pier checks in; in the protocol, as the Board waits as long (T-1021). */
export { CHECK_IN_AFTER_MS };
/** How many check-ins in a row before the owner is told instead. */
export const CHECK_INS = 2;
/** How often the quiet Tasks are looked for. */
const LOOK_EVERY_MS = CHECK_IN_LOOK_EVERY_MS;

/** In a check-in's or notice's metadata. */
export const CHECK_IN_KEY = "check_in";

export interface CheckInMark {
  readonly agent: string;
  /** 1 to `CHECK_INS` for a check-in; the notice is `CHECK_INS + 1`. */
  readonly n: number;
  /** The end of the turn the quiet spell began with, as stored. */
  readonly quiet_since: string;
  readonly run: string;
  /** Set on the notice: why the agent is not woken. */
  readonly notice?: "check_ins" | "hop_limit";
}

interface Quiet {
  readonly taskId: string;
  readonly taskNumber: number;
  readonly workroomId: string;
  readonly createdBy: string;
  readonly agentId: string;
  readonly runId: string;
  readonly runDepth: number;
  readonly quietSince: Date;
}

const lastRun = alias(runs, "last_run");
const laterRun = alias(runs, "later_run");
const retried = alias(runs, "retried_run");
const retriedRead = alias(readStates, "retried_read");
const checkIn = alias(messages, "check_in");

const quietSinceSql = quietSinceOf(lastRun);

/** The quiet Tasks, all of them or the one named, as of `now`: everything but what needs the agent (`nothingNeeds`). */
async function quietTasks(db: DbPool | DbTx, now: Date, taskId?: string): Promise<Quiet[]> {
  const cutoff = new Date(now.getTime() - CHECK_IN_AFTER_MS).toISOString();
  const rows = await db
    .select({
      taskId: tasks.id,
      taskNumber: tasks.taskNumber,
      workroomId: tasks.workroomConversationId,
      createdBy: tasks.createdBy,
      agentId: lastRun.agentId,
      runId: lastRun.id,
      runDepth: lastRun.wakeDepth,
      quietSince: quietSinceSql.mapWith(lastRun.endedAt),
    })
    .from(tasks)
    .innerJoin(actors, eq(actors.id, tasks.assigneeId))
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(lastRun, and(eq(lastRun.taskId, tasks.id), eq(lastRun.agentId, tasks.assigneeId)))
    .where(
      and(
        taskId === undefined ? undefined : eq(tasks.id, taskId),
        // The statuses and wait every page reads too (`ballPlace`, T-1028).
        inArray(tasks.status, [...CHECK_IN_STATUSES]),
        eq(actors.kind, "agent"),
        isNull(actors.archivedAt),
        isNull(conversations.archivedAt),
        heldUpByNothing,
        // Its last Run on the Task, and not at work.
        notExists(
          db
            .select({ one: sql`1` })
            .from(laterRun)
            .where(and(eq(laterRun.taskId, tasks.id), eq(laterRun.agentId, tasks.assigneeId), gt(laterRun.startedAt, lastRun.startedAt))),
        ),
        // Not at work, nor stopped or failed in a turn (`quietSinceOf` is null then).
        sql`${quietSinceSql} <= ${cutoff}::timestamptz`,
        notExists(
          db
            .select({ one: sql`1` })
            .from(wakes)
            .where(
              and(
                eq(wakes.agentId, tasks.assigneeId),
                eq(wakes.conversationId, tasks.workroomConversationId),
                isNull(wakes.firedAt),
                isNull(wakes.canceledAt),
              ),
            ),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(retried)
            .leftJoin(
              retriedRead,
              and(eq(retriedRead.actorId, retried.agentId), eq(retriedRead.targetKind, "conv"), eq(retriedRead.targetId, retried.targetConversationId)),
            )
            .where(
              and(
                eq(retried.agentId, tasks.assigneeId),
                eq(retried.targetConversationId, tasks.workroomConversationId),
                sql`${retried.retryThrough} > coalesce(${retriedRead.lastDeliveredSeq}, 0)`,
              ),
            ),
        ),
        // An in-flight headless review panel will post its card (or time out at deadline_at) and wake the assignee. So will
        // a call of `pier exec` that the assignee made here.
        notExists(
          db
            .select({ one: sql`1` })
            .from(panels)
            .where(
              and(
                eq(panels.status, "running"),
                or(
                  eq(panels.taskId, tasks.id),
                  and(eq(panels.kind, "exec"), eq(panels.conversationId, tasks.workroomConversationId), eq(panels.requestedBy, tasks.assigneeId)),
                ),
              ),
            ),
        ),
        // This quiet spell was not checked in on yet.
        notExists(
          db
            .select({ one: sql`1` })
            .from(checkIn)
            .where(
              and(
                eq(checkIn.conversationId, tasks.workroomConversationId),
                sql`${checkIn.metadata} -> ${CHECK_IN_KEY} ->> 'agent' = ${tasks.assigneeId}::text`,
                sql`(${checkIn.metadata} -> ${CHECK_IN_KEY} ->> 'quiet_since')::timestamptz >= date_trunc('milliseconds', ${quietSinceSql})`,
              ),
            ),
        ),
      ),
    );
  return rows.flatMap(({ quietSince, ...row }) => {
    return row.agentId === null || quietSince === null ? [] : [{ ...row, agentId: row.agentId, quietSince }];
  });
}

/**
 * True when the agent owes nothing in the workroom that may be handed over now (obligations/owed.ts). A row held back
 * by the limit on hops is no reason to stay away: nothing will hand it over.
 */
async function nothingNeeds(db: DbPool | DbTx, quiet: Quiet, wakeDepthLimit: number): Promise<boolean> {
  const owed = (await db.execute(sql`SELECT ${firstOwedIn(quiet.agentId, quiet.workroomId, wakeDepthLimit)} AS "seq"`)) as {
    readonly rows: readonly { readonly seq: number | string | null }[];
  };
  return (owed.rows[0]?.seq ?? null) === null;
}

/** What wakes the agent there and is no check-in: from here on, check-ins count again. */
const countsAsSomethingHappening = (agentId: string): SQL =>
  sql`((${messages.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb
      OR (${messages.metadata} @> ${JSON.stringify(SELF_WAKE)}::jsonb AND ${messages.senderId} = ${agentId})
      OR (${messages.kind} = 'chat' AND ${messages.senderId} <> ${agentId}))
    AND NOT (${messages.metadata} ? ${CHECK_IN_KEY}))`;

/** The agent's check-ins and notice there since something last happened, oldest first. */
async function checkInsInARow(tx: DbTx, quiet: Quiet): Promise<{ readonly seq: number; readonly mark: CheckInMark }[]> {
  const [happened] = await tx
    .select({ seq: messages.convSeq })
    .from(messages)
    .where(and(eq(messages.conversationId, quiet.workroomId), countsAsSomethingHappening(quiet.agentId)))
    .orderBy(desc(messages.convSeq))
    .limit(1);
  const rows = await tx
    .select({ seq: messages.convSeq, metadata: messages.metadata })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, quiet.workroomId),
        gt(messages.convSeq, happened?.seq ?? 0),
        sql`${messages.metadata} -> ${CHECK_IN_KEY} ->> 'agent' = ${quiet.agentId}`,
      ),
    )
    .orderBy(asc(messages.convSeq));
  return rows.map((row) => ({ seq: row.seq, mark: row.metadata[CHECK_IN_KEY] as CheckInMark }));
}

/**
 * Checks in on one quiet Task, or tells its owner, after asking again under its locks. Resolves to the workroom
 * when something was written there.
 */
async function checkInOn(tx: DbTx, candidate: Quiet, now: Date, wakeDepthLimit: number): Promise<string | undefined> {
  // In the order every change to a Task locks: the Task's row, Runs' rows, then conversations.
  const [task] = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, candidate.taskId)).for("no key update");
  if (task === undefined) return undefined;
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.taskId, candidate.taskId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .for("share");
  await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, candidate.runId)).for("share");
  // appendMessage takes the same lock again; taking it first makes what is asked below what the event follows.
  await lockConversationsInOrder(tx, [candidate.workroomId]);
  const [quiet] = await quietTasks(tx, now, candidate.taskId);
  if (quiet === undefined || quiet.runId !== candidate.runId || !(await nothingNeeds(tx, quiet, wakeDepthLimit))) return undefined;

  const inARow = await checkInsInARow(tx, quiet);
  if (inARow.some(({ mark }) => mark.notice !== undefined)) return undefined;
  const n = inARow.length + 1;
  const depth = quiet.runDepth + 1;
  const atHopLimit = depth >= Math.max(wakeDepthLimit, taskWakeDepthLimit(wakeDepthLimit));
  const ref = taskRef(quiet.taskNumber);
  const agent = (await handleOf(tx, quiet.agentId)) ?? "the agent";
  const since = formatMinute(quiet.quietSince.toISOString());
  const base = { agent: quiet.agentId, quiet_since: quiet.quietSince.toISOString(), run: quiet.runId };

  if (n <= CHECK_INS && !atHopLimit) {
    const mark: CheckInMark = { ...base, n };
    await appendMessage(tx, {
      conversationId: quiet.workroomId,
      senderId: quiet.agentId,
      kind: "event",
      content: `@${agent}'s last turn here ended at ${since}, with no wake set, ${ref} waiting for nobody and nothing pending. Pier wakes @${agent} to look at how the work stands and carry it on (check-in ${n} of ${CHECK_INS}).`,
      metadata: { ...BY_SERVER, ...WAKES_ASSIGNEE, [CHECK_IN_KEY]: mark },
      wakeDepth: depth,
      countsUnread: false,
      breaksFreshness: false,
    });
    return quiet.workroomId;
  }

  const owner = await ownerWhoSees(tx, { createdBy: quiet.createdBy, workroomConversationId: quiet.workroomId });
  const ownerHandle = owner === undefined ? undefined : await handleOf(tx, owner);
  const earlier = inARow.map(({ seq }) => `${ref}:${seq}`).join(", ");
  const why = atHopLimit
    ? `and a check-in would wake nobody: its Run here was ${quiet.runDepth} hops from a person's message, and changes to Tasks wake agents only below ${taskWakeDepthLimit(wakeDepthLimit)}`
    : `after ${CHECK_INS} check-ins (${earlier})`;
  const mark: CheckInMark = { ...base, n, notice: atHopLimit ? "hop_limit" : "check_ins" };
  if (owner !== undefined) await follow(tx, [owner], quiet.workroomId);
  const stored = await appendMessage(tx, {
    conversationId: quiet.workroomId,
    senderId: quiet.agentId,
    kind: "event",
    content: `${ownerHandle === undefined ? "" : `@${ownerHandle}: `}@${agent}'s last turn on ${ref} ended at ${since}, with no wake set, ${ref} waiting for nobody and nothing pending, ${why}. Pier stops checking in until something happens here.`,
    metadata: { ...BY_SERVER, [CHECK_IN_KEY]: mark },
    mentions: owner === undefined ? [] : [owner],
    wakeDepth: depth,
    countsUnread: true,
    breaksFreshness: false,
  });
  if (owner !== undefined) await enqueueMessagePush(tx, stored);
  return quiet.workroomId;
}

/**
 * Looks for the quiet Tasks at most once every `LOOK_EVERY_MS` and checks in on each. Resolves to the workrooms
 * written to; never rejects, so the rest of the pass goes on whatever happens here.
 */
export function quietTaskCheck(db: DbPool, wakeDepthLimit: number, bringsBack?: BringsBack): (now: Date) => Promise<string[]> {
  let lookedAt: number | undefined;
  return async (now) => {
    lookedAt ??= now.getTime();
    if (now.getTime() - lookedAt < LOOK_EVERY_MS) return [];
    lookedAt = now.getTime();
    return checkInOnQuietTasks(db, now, wakeDepthLimit, bringsBack);
  };
}

/** Answers whether a background process the agent started in the workroom will bring it back there. */
export type BringsBack = () => Promise<(agentId: string, workroomId: string) => boolean>;

/** Checks in on every quiet Task now. Resolves to the workrooms written to; one that fails is logged and skipped. */
export async function checkInOnQuietTasks(db: DbPool, now: Date, wakeDepthLimit: number, bringsBack?: BringsBack): Promise<string[]> {
  let candidates: Quiet[];
  try {
    candidates = await quietTasks(db, now);
    if (candidates.length > 0 && bringsBack !== undefined) {
      const awaits = await bringsBack();
      candidates = candidates.filter(({ agentId, workroomId }) => !awaits(agentId, workroomId));
    }
  } catch (error) {
    console.error("Looking for quiet Tasks failed:", error);
    return [];
  }
  const written: string[] = [];
  for (const candidate of candidates) {
    try {
      if (!(await nothingNeeds(db, candidate, wakeDepthLimit))) continue;
      const workroom = await db.transaction((tx) => checkInOn(tx, candidate, now, wakeDepthLimit));
      if (workroom !== undefined) written.push(workroom);
    } catch (error) {
      console.error(`Checking in on ${taskRef(candidate.taskNumber)} failed:`, error);
    }
  }
  return written;
}
