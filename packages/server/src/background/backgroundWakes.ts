/**
 * Waking an agent when the command it started with `pier bg --wake` ends by itself (T-1712; docs/DESIGN.md §4.5,
 * item 4). It goes by the rules of `pier wake` (wakes/wakes.ts), whose return comes at a time and this one with an
 * event, and keeps nothing in the database of its own.
 *
 * Granted before the process is started (`grantWake`), as `pier wake` is set or refused: the daemon is given the hop
 * the wake will be and the conversation's `last_seq`, and hands both back with the end. So two commands started in one
 * turn wake at the same hop, whatever the first wake led to; a person who spoke since starts the hops over; and a Task
 * closed since called the wake off, also when it is open again by the time the command ends.
 *
 * The end (`settleEnd`) is an event in the agent's name where its Run worked, which wakes that agent only, also when
 * the Task went to another since. The daemon sends each until it is taken, so the event names the process and is
 * looked for under the conversation's lock before one is written. Where nobody is to come back, the Task closed or
 * the hops used up, a line says so and wakes nobody; in an archived conversation, or one the agent no longer sees,
 * nothing is said.
 *
 * While the command runs, whoever has the Task is expected back: Pier does not check in on that Task
 * (tasks/checkIn.ts), and the Board is told the same (`ConversationBackgroundDto.awaited`), both from `awaitedEnds`.
 */

import { and, eq, gt, inArray, isNull, max, sql } from "drizzle-orm";

import { formatDuration, formatMinute, OPEN_TASK_STATUSES, type BackgroundWakeDto, type BackgroundWakeGrant } from "@pier/shared/protocol";

import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, messages, runs, tasks } from "../db/schema.ts";
import { WakeRefusedError } from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BACKGROUND_END_KEY, SELF_WAKE, taskWakeDepthLimit } from "../runs/wake.ts";
import { CLOSES_TASK, depthOfReturn, holdReturningRun, lockPlaceToReturnTo, lockUnlessArchived, placeToReturnTo } from "../wakes/wakes.ts";

/** Where things stand for a Run that is about to start a process whose end is to wake its agent. Refused as `pier wake` is. */
export async function grantWake(tx: DbTx, runnerId: string, runId: string, wakeDepthLimit: number): Promise<BackgroundWakeGrant> {
  const { run } = await holdReturningRun(tx, runId, wakeDepthLimit);
  const [of] = await tx.select({ agentId: runs.agentId, runnerId: runs.runnerId }).from(runs).where(eq(runs.id, runId));
  // A machine speaks only for its own Runs.
  if (of === undefined || of.runnerId !== runnerId) throw new WakeRefusedError("No wake was set. This Run is not one of this machine's.");
  const place = await lockPlaceToReturnTo(tx, of.agentId, run.targetConversationId);
  return { wake_depth: run.wakeDepth + 1, set_seq: place.lastSeq };
}

const closesTask = sql`${messages.metadata} @> ${JSON.stringify(CLOSES_TASK)}::jsonb`;

/** `its background process check exited with code 1 after 12 min (log: /…/check.<id>.log)`. */
function howItEnded({ name, outcome, exit_code, signal, started_at, ended_at, log_path }: BackgroundWakeDto): string {
  const how = outcome === "exited" ? (signal === null ? `exited with code ${exit_code ?? "unknown"}` : `was ended by ${signal}`) : "ended";
  // Not said when nobody saw it end: until the next daemon looked is not how long it took.
  const took = ended_at === null ? "" : ` after ${formatDuration(Math.max(0, Date.parse(ended_at) - Date.parse(started_at)) / 1_000)}`;
  const unseen =
    outcome === "exited"
      ? ""
      : ended_at === null
        ? `, started at ${formatMinute(started_at)}; its exit code and when it ended are not known, as Pier's daemon was away`
        : "; its exit code is not known, as Pier's daemon restarted while it ran";
  return `its background process ${name} ${how}${took}${unseen} (log: ${log_path})`;
}

/** What came of one end: where it was said, and whether that wakes the agent. Nothing when there was nobody to tell, or it had been said. */
export interface SettledEnd {
  readonly conversationId: string;
  readonly wakes: boolean;
}

export async function settleEnd(tx: DbTx, runnerId: string, end: BackgroundWakeDto, wakeDepthLimit: number): Promise<SettledEnd | undefined> {
  const [run] = await tx
    .select({ agentId: runs.agentId, conversationId: runs.targetConversationId, runnerId: runs.runnerId, archivedAt: actors.archivedAt })
    .from(runs)
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(eq(runs.id, end.run_id));
  if (run?.conversationId == null || run.runnerId !== runnerId || run.archivedAt !== null) return undefined;
  const { agentId, conversationId } = run;
  // The Task before its workroom, as every change to a Task locks them: closing it comes before this, or after.
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.workroomConversationId, conversationId)).for("share");
  const place = await placeToReturnTo(tx, agentId, conversationId);
  if (place === undefined || !(await lockUnlessArchived(tx, place.lockIds))) return undefined;

  const since = and(eq(messages.conversationId, conversationId), gt(messages.convSeq, end.set_seq));
  const mark = { [BACKGROUND_END_KEY]: end.id };
  const [said] = await tx.select({ id: messages.id }).from(messages).where(and(since, sql`${messages.metadata} @> ${JSON.stringify(mark)}::jsonb`)).limit(1);
  if (said !== undefined) return undefined;
  const [closed] = await tx.select({ id: messages.id }).from(messages).where(and(since, closesTask)).limit(1);
  const wakeDepth = await depthOfReturn(tx, { conversationId, setSeq: end.set_seq, wakeDepth: end.wake_depth });
  const atLimit = wakeDepth >= taskWakeDepthLimit(wakeDepthLimit);
  const why = place.closedTask ? "the Task is closed" : closed !== undefined ? "the Task was closed since it started" : atLimit ? "no person has spoken here for too many hops" : undefined;
  await appendMessage(tx, {
    conversationId,
    senderId: agentId,
    kind: "event",
    content: why === undefined ? `is back, as it said, now that ${howItEnded(end)}: ${end.reason}` : `does not come back as it said, now that ${howItEnded(end)}: ${why}`,
    // An own wake is not weighed by its hops where it is handed over, so whether it is one is decided here.
    metadata: { ...mark, ...(why === undefined ? SELF_WAKE : {}) },
    wakeDepth,
    countsUnread: false,
    breaksFreshness: false,
  });
  return { conversationId, wakes: why === undefined };
}

/** A process that runs with its wake, as its machine reported it. */
export interface WakingProcess {
  readonly id: string;
  readonly runId: string;
  readonly runnerId: string;
  readonly setSeq: number;
}

/**
 * Of those, the ones whose end will bring back the agent whose turn it is where they were started: in a Task's
 * workroom the Task is open, was not closed since, and still that agent's.
 */
export async function awaitedEnds(
  db: DbPool | DbTx,
  processes: readonly WakingProcess[],
): Promise<ReadonlyMap<string, { readonly agentId: string; readonly conversationId: string }>> {
  const awaited = new Map<string, { readonly agentId: string; readonly conversationId: string }>();
  if (processes.length === 0) return awaited;
  const rows = await db
    .select({ runId: runs.id, runnerId: runs.runnerId, agentId: runs.agentId, conversationId: conversations.id, assigneeId: tasks.assigneeId, status: tasks.status })
    .from(runs)
    .innerJoin(actors, and(eq(actors.id, runs.agentId), isNull(actors.archivedAt)))
    .innerJoin(conversations, and(eq(conversations.id, runs.targetConversationId), isNull(conversations.archivedAt)))
    .innerJoin(root, and(isRootOfConversation, isNull(root.archivedAt)))
    .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .where(and(inArray(runs.id, [...new Set(processes.map(({ runId }) => runId))]), visibleTo(runs.agentId)));
  const byRun = new Map(rows.map((row) => [row.runId, row]));
  const workrooms = [...new Set(rows.flatMap((row) => (row.status === null ? [] : [row.conversationId])))];
  const closings =
    workrooms.length === 0
      ? []
      : await db
          .select({ conversationId: messages.conversationId, seq: max(messages.convSeq) })
          .from(messages)
          .where(and(inArray(messages.conversationId, workrooms), closesTask))
          .groupBy(messages.conversationId);
  const closedAt = new Map(closings.map((row) => [row.conversationId, row.seq ?? 0]));
  for (const { id, runId, runnerId, setSeq } of processes) {
    const run = byRun.get(runId);
    if (run?.runnerId !== runnerId) continue;
    if (run.status !== null && (!(OPEN_TASK_STATUSES as readonly string[]).includes(run.status) || run.assigneeId !== run.agentId)) continue;
    if ((closedAt.get(run.conversationId) ?? 0) > setSeq) continue;
    awaited.set(id, { agentId: run.agentId, conversationId: run.conversationId });
  }
  return awaited;
}
