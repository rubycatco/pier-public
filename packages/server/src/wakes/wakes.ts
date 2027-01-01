/**
 * An agent's own wake at a later time: `pier wake --in 10m "look at the review"` (docs/DESIGN.md §4.5, item 4). It
 * is set only inside a Run, and brings the agent back to the conversation that Run is in (for a Task's Run, the
 * workroom). Setting another agent's wake is not offered.
 *
 * Setting one writes a row and a line in the conversation that people can read: who comes back, when, and what for
 * ("will come back here at <time>, in <duration> (wake N): <reason>"). When the time has come, a reconcile pass
 * posts an event there in the agent's name and marks the row ("is back, as it said at <time it was set> (wake N):
 * <reason>", the reason given back verbatim); that event wakes only the agent that set it. None of these lines counts
 * as unread or triggers the Freshness Gate. That event is a message like any other: the same query that finds a
 * mention finds it, so a time that came while the server was down, the daemon offline or every slot taken is served
 * by whichever pass comes next, and nothing is kept about a wake beyond the time itself.
 *
 * None is lost and none doubled: each pass first takes the rows with `due_at <= now` that have neither fired nor
 * been called off, each in its own transaction: lock the row, check it again, write the event, record `fired_at`.
 * Wakes that came due while the server was down fire once after it is back, and passes at the same time write one
 * event. Closing a Task calls off the wakes still to come in its workroom (`callOffWakesOfClosedTask`), and a closed
 * Task's workroom takes no new one; should a wake from before that still find its Task closed, the agent is not woken
 * and the workroom gets "does not come back as it said (wake N): the Task is closed". If the conversation is archived or the agent no longer sees it, the
 * wake is void without a word. A Task handed over since still brings back the agent that set the wake.
 *
 * Limits, from the server's configuration: a one-off wake (`--in`, or `--at` a time with its offset from UTC, read by
 * `parseWakeAt`) at most 24 hours ahead, or 90 days in an open Task's workroom, where the Board shows when it comes
 * back and closing the Task calls it off (T-894); `PIER_WAKE_MAX_DELAY_HOURS`, when set, is the limit in both. At most 5
 * wakes still to come per agent (`PIER_WAKE_MAX_PENDING`), those with a rule included, outside open Tasks' workrooms,
 * and as many again in each open Task's workroom, which do not count toward the others (T-1037); a reason of at most
 * 500 characters. The 5 bound how many an agent has at once; the hops bound how many it sets one after another. The
 * answer to setting one carries the agent's other wakes still to come in that conversation (`others`), read in the
 * same transaction, each to be called off with `pier wake cancel <N>`: it informs and never refuses.
 *
 * Calling one off (`pier wake cancel <N>`, or Call off above the conversation page's input box) is for the agent that
 * set it or any person who sees the conversation, never another agent, and leaves a line. `pier wake list [target]`
 * and `GET /api/wakes` list wakes still to come, with the rule of those that have one (`WakeDto.every`): an agent
 * sees its own, a person those of every agent in the conversations the person sees. The page shows a person all of
 * these on Scheduled, as a list and as a calendar, and an agent's wakes with a rule in its Details, each with Call off.
 *
 * A wake counts as a hop of agents waking agents, and goes by the limit for changes to Tasks rather than that for
 * chat: it wakes only the agent that set it, so a Run may set one while the wake would be below that limit (four
 * times `depthLimit`), and a chain of returns still ends without a person. The due event is one hop more than the
 * Run that set it; a Run at hop 15 by default is refused (`409 WAKE_REFUSED`, saying why and that a person's message
 * starts the count over; T-468), so after one message from a person a chain of `--in` wakes, each return setting the
 * next, comes back at most 15 times. One that was allowed to set a wake is woken by it whatever the limit is by
 * then. Returning on its own and being woken by agents spend the same hops: from hop L on, what a returning Run says
 * wakes no agent, and its changes to Tasks wake others only below 4L.
 *
 * Only people start the hops over: when, after the wake was set (or last came due) and before it comes due, a person
 * spoke in that conversation or changed the workroom's Task (an approval, a reassignment, a status change, or another
 * record that wakes the assignee), the due event is hop 1. What counts is that a person sent it, not a depth of 0,
 * since the notices Pier writes itself are stored with 0 too; the line a person leaves by calling off a wake does
 * not count.
 *
 * `pier wake --every day@00:20 "..."` sets one that comes back by a rule in UTC, stored in `wakes.every`: `6h`
 * (every so long, from 1 hour to 7 days, counted from when it was last due), `day@00:20`, or `mon,fri@08:30`. When it
 * comes due, its row is not marked but, in the same transaction as the event, moved on to the first time after now
 * that the rule names; `fired_at` stays empty, so it keeps its number and stays listed until called off. Times missed
 * while the server was down are skipped, not made up. While an earlier return is not yet given to the agent nor read
 * by it (past its `read_states` cursor), a time that comes due only moves `due_at` on, so an agent whose machine was
 * away three days comes back once. Every return is at the hop at which it was set, one more than the Run that set
 * it, and moving it on adds none, until a person speaks there: the rule decides how often, never what came of the
 * last return. So one set at hop 3 comes back at hop 4 every day, from which its chat wakes no agent, until a person
 * speaks, after which every return is hop 1.
 *
 * Not done: cron expressions, time zones, and wakes from webhooks or other events (a Task's pull request is read by
 * the daemons, tasks/prWatch.ts). They belong to the `triggers` of Phase 2.
 */

import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";

import {
  describeEvery,
  describeStoredEvery,
  everyText,
  formatDuration,
  formatMinute,
  nextEvery,
  OPEN_TASK_STATUSES,
  parseEvery,
  parseWakeAt,
  taskRef,
  type EveryRule,
  type MessageDto,
  type SetWakeBody,
  type WakeDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { assertNotArchived, findConversation, isNotArchived, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, obligations, runs, tasks, wakes } from "../db/schema.ts";
import {
  ConversationArchivedError,
  ConversationNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  WakeNotFoundError,
  WakeRefusedError,
} from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, SELF_WAKE, taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";

/**
 * Said with a message or a change (`onMessageSent`, web/webHub.ts `conversationUpdated`) that is certain to have set,
 * called off or moved on no wake, so that the pages do not read them again (T-2118). Left out wherever it is not
 * certain: only this file, archiving a channel or an agent, and deleting a thread change wakes.
 */
export const WAKES_UNCHANGED = { wakesChanged: false } as const;
export type WakesUnchanged = typeof WAKES_UNCHANGED;

export interface WakeLimits {
  /** How many hops agents may wake agents by what they say; a wake, like a change to a Task, may go four times as far. */
  readonly depthLimit: number;
  /** The furthest ahead a wake may be set, but in an open Task's workroom. */
  readonly maxDelayMs: number;
  /** The furthest ahead a wake may be set in an open Task's workroom, where the Task shows when it comes back and closing it calls it off. */
  readonly maxTaskDelayMs: number;
  /** How many wakes one agent may have still to come outside open Tasks' workrooms, and in each of them. */
  readonly maxPending: number;
}

export const DEFAULT_WAKE_LIMITS: WakeLimits = {
  depthLimit: DEFAULT_WAKE_DEPTH_LIMIT,
  maxDelayMs: 24 * 60 * 60_000,
  maxTaskDelayMs: 90 * 24 * 60 * 60_000,
  maxPending: 5,
};

/**
 * In the metadata of the record that closes a Task: what was to come back there and is no row of `wakes`, the end of
 * a process (background/backgroundWakes.ts), was called off by it, also once the Task is open again.
 */
export const CLOSES_TASK = { closes_task: true } as const;

const isOpen = (status: string): boolean => (OPEN_TASK_STATUSES as readonly string[]).includes(status);

/** Neither come due nor called off. */
const stillToCome: SQL = sql`${wakes.firedAt} IS NULL AND ${wakes.canceledAt} IS NULL`;

/** Not in the workroom of an open Task: the wakes that count toward an agent's limit outside its Tasks. */
const outsideOpenTasks: SQL = sql`NOT EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${wakes.conversationId} AND ${inArray(tasks.status, [...OPEN_TASK_STATUSES])})`;

/** In the order `pier wake list` shows them: soonest first. */
const soonestFirst = [asc(wakes.dueAt), asc(wakes.wakeNumber)] as const;

/** The agent's own wakes still to come in one conversation, soonest first: what a delivery there lists. */
export async function ownWakesStillToCome(
  db: DbPool | DbTx,
  agentId: string,
  conversationId: string,
): Promise<{ readonly number: number; readonly dueAt: Date; readonly reason: string; readonly every: string | null }[]> {
  return db
    .select({ number: wakes.wakeNumber, dueAt: wakes.dueAt, reason: wakes.reason, every: wakes.every })
    .from(wakes)
    .where(and(eq(wakes.agentId, agentId), eq(wakes.conversationId, conversationId), stillToCome))
    .orderBy(...soonestFirst);
}

/** What a line about a wake carries besides its words: the page finds the wake by it. */
const about = (wakeNumber: number): { readonly wake: number } => ({ wake: wakeNumber });

/** A line in the conversation that records what became of a wake. It is nobody's unread, and no reason to read on before speaking. */
async function record(
  tx: DbTx,
  line: { readonly conversationId: string; readonly senderId: string; readonly content: string; readonly metadata: Record<string, unknown>; readonly wakeDepth: number },
): Promise<typeof messages.$inferSelect> {
  return appendMessage(tx, { ...line, kind: "event", countsUnread: false, breaksFreshness: false });
}

/** Wakes with what a `WakeDto` needs, the conversation addressed as the viewer addresses it. */
function selectWakes(db: DbPool, viewerId: string) {
  return db
    .select({
      number: wakes.wakeNumber,
      agentHandle: actors.handle,
      dueAt: wakes.dueAt,
      reason: wakes.reason,
      every: wakes.every,
      createdAt: wakes.createdAt,
      conversationId: conversations.id,
      conversationKind: conversations.kind,
      conversationName: conversations.name,
      conversationTarget: targetFor(viewerId),
    })
    .from(wakes)
    .innerJoin(actors, eq(actors.id, wakes.agentId))
    .innerJoin(conversations, eq(conversations.id, wakes.conversationId))
    .innerJoin(root, isRootOfConversation);
}

type WakeRow = Awaited<ReturnType<typeof selectWakes>>[number];

const toWakeDto = (row: WakeRow): WakeDto => ({
  number: row.number,
  agent_handle: row.agentHandle,
  conversation: { id: row.conversationId, kind: row.conversationKind, name: row.conversationName, target: row.conversationTarget },
  due_at: row.dueAt.toISOString(),
  reason: row.reason,
  created_at: row.createdAt.toISOString(),
  every: row.every,
});

async function wakeAsSeenBy(tx: DbTx, viewerId: string, wakeId: string): Promise<WakeDto> {
  const [row] = await selectWakes(tx, viewerId).where(eq(wakes.id, wakeId));
  if (row === undefined) throw new Error("A wake just written is missing");
  return toWakeDto(row);
}

export interface WakeChange {
  readonly wake: WakeDto;
  /** The line this left in the conversation. */
  readonly event: MessageDto | undefined;
}

export interface WakeSet extends WakeChange {
  /** The agent's other wakes still to come in the same conversation, soonest first. */
  readonly others: WakeDto[];
}

/**
 * Holds a Run that asks to be brought back to where it works, at a time or by the end of a process it starts
 * (background/backgroundWakes.ts), and the Task whose workroom that is. Refused when that Task is closed, or when
 * the return, one hop more than the Run, would reach the limit. `nothingDone` opens the refusal.
 */
export async function holdReturningRun(
  tx: DbTx,
  runId: string,
  depthLimit: number,
  nothingDone = "No wake was set.",
): Promise<{ readonly run: Awaited<ReturnType<typeof holdRunLive>>; readonly task: { readonly number: number; readonly status: string } | undefined }> {
  // In a Task's workroom, whoever's Run it is, the Task's row is locked first, as every change to a Task takes it
  // (Task, Run, wake, conversation): setting a wake there and closing the Task, which calls its wakes off, happen
  // one after the other. Where a Run works never changes, so it is read before the Run is held.
  const [where] = await tx.select({ conversationId: runs.targetConversationId }).from(runs).where(eq(runs.id, runId));
  const [task] =
    where?.conversationId == null
      ? []
      : await tx
          .select({ number: tasks.taskNumber, status: tasks.status })
          .from(tasks)
          .where(eq(tasks.workroomConversationId, where.conversationId))
          .for("share");
  const run = await holdRunLive(tx, runId);
  if (task !== undefined && !isOpen(task.status)) {
    const ref = taskRef(task.number);
    throw new WakeRefusedError(
      `${nothingDone} ${ref} is ${task.status}, and a closed Task's wakes are called off. If there is more to do in it, reopen it: pier task reopen ${ref} "<what is asked now>".`,
    );
  }

  const taskLimit = taskWakeDepthLimit(depthLimit);
  if (run.wakeDepth + 1 >= taskLimit) {
    throw new WakeRefusedError(
      `${nothingDone} This Run is hop ${run.wakeDepth} since a person's message, and from hop ${taskLimit} on nothing agents do wakes an agent, its own wake included. ` +
        "A person's message starts the count over: say where things stand, and wait for one.",
    );
  }
  return { run, task };
}

/**
 * Locks the conversation a return is set for and reads its last message: what a person says from here on comes after
 * the return was set, and archiving the channel (or a thread's parent channel) serializes here too.
 */
export async function lockPlaceToReturnTo(tx: DbTx, agentId: string, conversationId: string) {
  const conversation = await findConversation(tx, agentId, { type: "id", id: conversationId });
  if (conversation === undefined) throw new ConversationNotFoundError(conversationId);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(conversation.target);
  await lockConversationsInOrder(tx, conversation.kind === "thread" ? [conversation.id, conversation.rootId] : [conversation.id]);
  await assertNotArchived(tx, conversation, conversation.target);
  const [place] = await tx.select({ lastSeq: conversations.lastSeq }).from(conversations).where(eq(conversations.id, conversation.id));
  return { ...conversation, lastSeq: place?.lastSeq ?? 0 };
}

/**
 * Sets a wake for the agent, in the conversation its Run is in: once `in_seconds` have passed, or at every time
 * the rule `every` names, the agent is woken there with its reason. Refused when the agent has come back as
 * often as it may without a person speaking, when it asks for longer than a wake may wait or for a rule that is
 * not one, and when it has as many still to come as it may. The hops are those of changes to Tasks: the wake is
 * one more than the Run, and is refused when that reaches four times `depthLimit`.
 */
export async function setWake(tx: DbTx, agent: Actor, body: SetWakeBody, limits: WakeLimits, now: Date): Promise<WakeSet> {
  if (agent.kind !== "agent") throw new ForbiddenError("Only an agent sets a wake, for itself.");
  if (agent.run === undefined) {
    throw new InvalidRequestError("A wake is set from inside a Run: it brings the agent back to the conversation that Run is in.");
  }
  const { run, task } = await holdReturningRun(tx, agent.run.id, limits.depthLimit);
  let rule: EveryRule | undefined;
  let once: Date | undefined;
  if (body.every !== undefined) {
    const parsed = parseEvery(body.every);
    if ("error" in parsed) throw new InvalidRequestError(`No wake was set. ${parsed.error}`);
    rule = parsed.rule;
  } else if (body.due_at !== undefined) {
    const parsed = parseWakeAt(body.due_at);
    if ("error" in parsed) throw new InvalidRequestError(`No wake was set. ${parsed.error}`);
    if (parsed.at.getTime() <= now.getTime()) {
      throw new InvalidRequestError(`No wake was set. ${formatMinute(parsed.at.toISOString())} has passed: it is ${formatMinute(now.toISOString())} now.`);
    }
    once = parsed.at;
  } else if (body.in_seconds === undefined) {
    throw new InvalidRequestError("Say in how long to come back (in_seconds), at what time (due_at), or by which rule (every).");
  } else {
    once = new Date(now.getTime() + body.in_seconds * 1_000);
  }
  // A Task's workroom lets a wake wait longer: the Board shows when it comes back, and closing the Task calls it off.
  const furthest = task === undefined ? limits.maxDelayMs : limits.maxTaskDelayMs;
  if (once !== undefined && once.getTime() - now.getTime() > furthest) {
    const elsewhere =
      task === undefined && limits.maxTaskDelayMs > limits.maxDelayMs
        ? ` In an open Task's workroom it may wait ${formatDuration(limits.maxTaskDelayMs / 1_000)}.`
        : "";
    throw new WakeRefusedError(`No wake was set. ${task === undefined ? "Here a" : "In a Task a"} wake waits ${formatDuration(furthest / 1_000)} at most.${elsewhere}`);
  }

  // One at a time per agent, so that two requests cannot both take the last place. In an open Task's workroom the
  // agent's wakes there are counted, elsewhere those outside every open Task's workroom (T-1037): a Task's wakes show
  // on the Board and end with it, so they take no place from the agent's others, and a place of their own in each Task.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`wakes:${agent.id}`}, 0))`);
  const [mine] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(wakes)
    .where(and(eq(wakes.agentId, agent.id), stillToCome, task === undefined ? outsideOpenTasks : eq(wakes.conversationId, run.targetConversationId)));
  if ((mine?.count ?? 0) >= limits.maxPending) {
    throw new WakeRefusedError(
      task === undefined
        ? `No wake was set. You have ${limits.maxPending} still to come outside open Tasks, the most an agent may have there: pier wake list shows them, pier wake cancel <number> calls one off. A wake set in an open Task's workroom does not count toward these.`
        : `No wake was set. You have ${limits.maxPending} still to come in ${taskRef(task.number)}, the most an agent may have in one Task: pier wake list ${taskRef(task.number)} shows them, pier wake cancel <number> calls one off.`,
    );
  }

  const conversation = await lockPlaceToReturnTo(tx, agent.id, run.targetConversationId);
  const dueAt = once ?? (rule === undefined ? now : nextEvery(rule, now, now));
  const [wake] = await tx
    .insert(wakes)
    .values({
      agentId: agent.id,
      conversationId: conversation.id,
      dueAt,
      reason: body.reason,
      every: rule === undefined ? null : everyText(rule),
      wakeDepth: run.wakeDepth + 1,
      setSeq: conversation.lastSeq,
      createdAt: now,
    })
    .returning({ id: wakes.id, number: wakes.wakeNumber });
  if (wake === undefined) throw new Error("INSERT ... RETURNING produced no row");

  const event = await record(tx, {
    conversationId: conversation.id,
    senderId: agent.id,
    content:
      rule === undefined
        ? `will come back here at ${formatMinute(dueAt.toISOString())}, in ${formatDuration((dueAt.getTime() - now.getTime()) / 1_000)} (wake ${wake.number}): ${body.reason}`
        : `will come back here ${describeEvery(rule)}, first at ${formatMinute(dueAt.toISOString())} (wake ${wake.number}): ${body.reason}`,
    metadata: about(wake.number),
    wakeDepth: run.wakeDepth + 1,
  });
  // Read in the same transaction: a wake that was set is never answered with an error about the others.
  const others = await selectWakes(tx, agent.id)
    .where(and(eq(wakes.agentId, agent.id), eq(wakes.conversationId, conversation.id), stillToCome, ne(wakes.id, wake.id)))
    .orderBy(...soonestFirst);
  return {
    wake: await wakeAsSeenBy(tx, agent.id, wake.id),
    event: toMessageDto({ ...event, senderHandle: agent.handle }),
    others: others.map(toWakeDto),
  };
}

/**
 * Calls off every wake still to come in a Task's workroom, those with a rule included, as the Task is closed: in the
 * transaction that closes it, after the Task's and the Runs' rows and before the workroom is locked, the order in
 * which `setWake` takes them too. Reopening the Task brings none back. Answers with what the record of the closing
 * says of them, or undefined when there were none.
 */
export async function callOffWakesOfClosedTask(tx: DbTx, workroomConversationId: string, by: string, now: Date): Promise<string | undefined> {
  const pending = await tx
    .select({ id: wakes.id, number: wakes.wakeNumber, agentHandle: actors.handle })
    .from(wakes)
    .innerJoin(actors, eq(actors.id, wakes.agentId))
    .where(and(eq(wakes.conversationId, workroomConversationId), stillToCome))
    .orderBy(asc(wakes.id))
    .for("update", { of: wakes });
  if (pending.length === 0) return undefined;
  await tx
    .update(wakes)
    .set({ canceledAt: now, canceledBy: by })
    .where(inArray(wakes.id, pending.map((wake) => wake.id)));
  const named = pending.toSorted((a, b) => a.number - b.number).map((wake) => `@${wake.agentHandle}'s wake ${wake.number}`);
  return `called off ${named.join(", ")}`;
}

/**
 * Calls a wake off before its time: the agent whose wake it is, or a person who sees the conversation it is
 * set in. It is recorded there. The agent is not woken to hear of it.
 */
export async function cancelWake(tx: DbTx, actor: Actor, wakeNumber: number, now: Date): Promise<WakeChange> {
  if (actor.run !== undefined) await holdRunLive(tx, actor.run.id);
  if (!Number.isSafeInteger(wakeNumber) || wakeNumber < 1) throw new WakeNotFoundError(wakeNumber);

  // The row first, then the conversation: the order in which a wake that comes due takes them.
  const [wake] = await tx
    .select({
      id: wakes.id,
      agentId: wakes.agentId,
      agentHandle: actors.handle,
      conversationId: wakes.conversationId,
      dueAt: wakes.dueAt,
      every: wakes.every,
      wakeDepth: wakes.wakeDepth,
      firedAt: wakes.firedAt,
      canceledAt: wakes.canceledAt,
    })
    .from(wakes)
    .innerJoin(actors, eq(actors.id, wakes.agentId))
    .where(eq(wakes.wakeNumber, wakeNumber))
    .for("update", { of: wakes });
  if (wake === undefined) throw new WakeNotFoundError(wakeNumber);
  const own = wake.agentId === actor.id;
  const conversation = await findConversation(tx, actor.id, { type: "id", id: wake.conversationId });
  // A wake in a conversation the caller cannot see is, to the caller, not there.
  if (!own && conversation === undefined) throw new WakeNotFoundError(wakeNumber);
  if (!own && actor.kind !== "human") {
    throw new ForbiddenError(`Wake ${wakeNumber} is @${wake.agentHandle}'s. Only @${wake.agentHandle} or a person calls it off.`);
  }
  if (wake.firedAt !== null) throw new WakeRefusedError(`Wake ${wakeNumber} has come due already: @${wake.agentHandle} was woken by it.`);
  if (wake.canceledAt !== null) throw new WakeRefusedError(`Wake ${wakeNumber} was called off already.`);

  const dto = await wakeAsSeenBy(tx, actor.id, wake.id);
  await tx.update(wakes).set({ canceledAt: now, canceledBy: actor.id }).where(eq(wakes.id, wake.id));
  // An archived conversation takes no new line; the wake is called off all the same.
  if (conversation === undefined || conversation.archivedAt !== null) return { wake: dto, event: undefined };
  const event = await record(tx, {
    conversationId: wake.conversationId,
    senderId: actor.id,
    content:
      wake.every === null
        ? `called off ${own ? "its" : `@${wake.agentHandle}'s`} return at ${formatMinute(wake.dueAt.toISOString())} (wake ${wakeNumber})`
        : `called off ${own ? "its" : `@${wake.agentHandle}'s`} return ${describeStoredEvery(wake.every)} (wake ${wakeNumber})`,
    metadata: about(wakeNumber),
    // Whoever calls it off, this line starts nothing.
    wakeDepth: wake.wakeDepth,
  });
  return { wake: dto, event: toMessageDto({ ...event, senderHandle: actor.handle }) };
}

/**
 * The wakes still to come, soonest first: an agent's own, or for a person those of every agent in the
 * conversations the person sees. `conversation` narrows them to one conversation.
 */
export async function listWakes(db: DbPool, actor: Actor, options: { readonly conversation?: string | undefined } = {}): Promise<WakeDto[]> {
  let inConversation: SQL | undefined;
  if (options.conversation !== undefined) {
    const conversation = await findConversation(db, actor.id, parseTarget(options.conversation));
    if (conversation === undefined) throw new ConversationNotFoundError(options.conversation);
    inConversation = eq(wakes.conversationId, conversation.id);
  }
  const rows = await selectWakes(db, actor.id)
    .where(and(stillToCome, inConversation, isNotArchived, visibleTo(actor.id), actor.kind === "agent" ? eq(wakes.agentId, actor.id) : undefined))
    .orderBy(...soonestFirst);
  return rows.map(toWakeDto);
}

/**
 * Posts the event of every wake whose time has come, each in a transaction of its own, and answers with the
 * conversations it posted into, or where a wake was moved on or ended without a post. Safe to call as often as one likes: a wake's row is locked and looked at
 * again before anything is posted, so each wake has one event however many passes find it due, and a wake
 * with a rule one for each time it comes due.
 */
export async function fireDueWakes(db: DbPool, now: Date): Promise<string[]> {
  const due = await db
    .select({ id: wakes.id })
    .from(wakes)
    .where(and(stillToCome, lte(wakes.dueAt, now)))
    .orderBy(asc(wakes.dueAt), asc(wakes.wakeNumber));
  const postedIn: string[] = [];
  for (const { id } of due) {
    try {
      const conversationId = await db.transaction((tx) => fireWake(tx, id, now));
      if (conversationId !== undefined) postedIn.push(conversationId);
    } catch (error) {
      // One wake's trouble must not keep the others, or the rest of the pass, waiting. It is tried again next pass.
      console.error(`Posting the event of wake ${id} failed:`, error);
    }
  }
  return postedIn;
}

/**
 * The conversation the wake's event was posted in, or a wake with a rule was moved on in, or that has nothing to come
 * back to any more: those who see it had the wake listed. Undefined when the wake was no longer due. Exported for tests: a pass calls it through `fireDueWakes`.
 */
export async function fireWake(tx: DbTx, wakeId: string, now: Date): Promise<string | undefined> {
  // Due is asked again under the lock: a wake with a rule that another pass has just moved on is still to come.
  const [wake] = await tx
    .select()
    .from(wakes)
    .where(and(eq(wakes.id, wakeId), stillToCome, lte(wakes.dueAt, now)))
    .for("update");
  if (wake === undefined) return undefined;

  const place = await placeToReturnTo(tx, wake.agentId, wake.conversationId);
  if (place === undefined || place.closedTask) {
    await tx.update(wakes).set({ canceledAt: now }).where(eq(wakes.id, wake.id));
    if (place === undefined) return wake.conversationId;
    await record(tx, {
      conversationId: wake.conversationId,
      senderId: wake.agentId,
      content: `does not come back as it said (wake ${wake.wakeNumber}): the Task is closed`,
      metadata: about(wake.wakeNumber),
      wakeDepth: wake.wakeDepth,
    });
    return wake.conversationId;
  }

  if (!(await lockUnlessArchived(tx, place.lockIds))) {
    await tx.update(wakes).set({ canceledAt: now }).where(eq(wakes.id, wake.id));
    return wake.conversationId;
  }
  const parsed = wake.every === null ? undefined : parseEvery(wake.every);
  const rule = parsed !== undefined && "rule" in parsed ? parsed.rule : undefined;
  if (parsed !== undefined && rule === undefined) console.error(`Wake ${wake.wakeNumber} has a rule this server cannot read, ${JSON.stringify(wake.every)}: it comes back this once.`);

  const wakeDepth = await depthOfReturn(tx, wake);
  if (rule === undefined) {
    await record(tx, {
      conversationId: wake.conversationId,
      senderId: wake.agentId,
      content: `is back, as it said at ${formatMinute(wake.createdAt.toISOString())} (wake ${wake.wakeNumber}): ${wake.reason}`,
      metadata: { ...about(wake.wakeNumber), ...SELF_WAKE },
      wakeDepth,
    });
    await tx.update(wakes).set({ firedAt: now }).where(eq(wakes.id, wake.id));
    return wake.conversationId;
  }

  // A return the agent has not been given yet is still to be done: the agent comes back once, for the list as it
  // is then, not once for every time that came while it could not be woken.
  const next = { dueAt: nextEvery(rule, wake.dueAt, now), wakeDepth };
  if (await notYetGiven(tx, wake)) {
    await tx.update(wakes).set(next).where(eq(wakes.id, wake.id));
    // Nothing is posted, but the pages that show when it comes back next are to look again.
    return wake.conversationId;
  }
  const event = await record(tx, {
    conversationId: wake.conversationId,
    senderId: wake.agentId,
    content: `is back, as it comes ${describeEvery(rule)} (wake ${wake.wakeNumber}): ${wake.reason}`,
    metadata: { ...about(wake.wakeNumber), ...SELF_WAKE },
    wakeDepth,
  });
  // Once a person has spoken, every later return starts the hops over too; and the next one need only look at
  // what is said from here on.
  await tx.update(wakes).set({ ...next, setSeq: event.convSeq }).where(eq(wakes.id, wake.id));
  return wake.conversationId;
}

/**
 * Where a return would be posted, with the conversations to lock for it; undefined when there is nothing to come back
 * to any more: the conversation is archived, or the agent no longer sees it.
 */
export async function placeToReturnTo(
  tx: DbTx,
  agentId: string,
  conversationId: string,
): Promise<{ readonly closedTask: boolean; readonly lockIds: readonly string[] } | undefined> {
  const [place] = await tx
    .select({
      kind: conversations.kind,
      rootId: root.id,
      archivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
      visible: sql<boolean>`${visibleTo(agentId)}`,
      // The Task whose workroom this is, when it is closed: there is nothing left there to come back for.
      closedTask: sql<boolean>`EXISTS (SELECT 1 FROM ${tasks}
        WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.status} IN ('done', 'canceled'))`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(eq(conversations.id, conversationId));
  if (place === undefined || place.archivedAt !== null || (place.kind === "thread" && place.rootArchivedAt !== null) || !place.visible) return undefined;
  return { closedTask: place.closedTask, lockIds: place.kind === "thread" ? [conversationId, place.rootId] : [conversationId] };
}

/** Locks the conversations a return is posted under; false when one was archived meanwhile. */
export async function lockUnlessArchived(tx: DbTx, lockIds: readonly string[]): Promise<boolean> {
  await lockConversationsInOrder(tx, [...lockIds]);
  const rows = await tx.select({ archivedAt: conversations.archivedAt }).from(conversations).where(inArray(conversations.id, [...lockIds]));
  return rows.every((row) => row.archivedAt === null);
}

/**
 * The hop a return is at. A person who spoke there since it was set has seen where things stand: the hops start
 * over, as they would have had the agent been woken by that message. Told by who wrote it, not by its depth: Pier's
 * own notices, such as that of a failed Run, are stored with depth 0 too. What the person said, or did to the Task
 * whose workroom this is, counts; a line that a person's action left for nobody, such as that of calling off another
 * wake, does not.
 */
export async function depthOfReturn(tx: DbTx, set: { readonly conversationId: string; readonly setSeq: number; readonly wakeDepth: number }): Promise<number> {
  const [spoken] = await tx
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(
      and(
        eq(messages.conversationId, set.conversationId),
        gt(messages.convSeq, set.setSeq),
        eq(actors.kind, "human"),
        or(eq(messages.kind, "chat"), sql`${messages.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb`),
      ),
    )
    .limit(1);
  return spoken === undefined ? set.wakeDepth : 1;
}

/** True when an earlier return of this wake is posted and the agent still owes it a turn (obligations/owed.ts). */
async function notYetGiven(tx: DbTx, wake: typeof wakes.$inferSelect): Promise<boolean> {
  const [waiting] = await tx
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(obligations, and(eq(obligations.causeId, messages.id), eq(obligations.debtorId, wake.agentId), isNull(obligations.settledAt)))
    .where(
      and(
        eq(messages.conversationId, wake.conversationId),
        sql`${messages.metadata} @> ${JSON.stringify({ ...about(wake.wakeNumber), ...SELF_WAKE })}::jsonb`,
      ),
    )
    .limit(1);
  return waiting !== undefined;
}
