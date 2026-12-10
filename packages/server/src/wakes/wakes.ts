/**
 * An agent's own wake at a later time: `pier wake --in 10m "look at the review"`
 * (docs/DESIGN.md §4.5).
 *
 * Setting one writes a row and a line in the conversation that people can read:
 * who comes back, when, and what for. When the time has come, a reconcile pass
 * posts an event there in the agent's name and marks the row. That event is a
 * message like any other: the same query that finds a mention finds it, so a
 * time that came while the server was down, the daemon offline or every slot
 * taken is served by whichever pass comes next, and nothing is kept about a
 * wake beyond the time itself.
 *
 * A wake counts as a hop of agents waking agents. An agent that has come back
 * `depthLimit` times since a person's message may not set another; one that was
 * allowed to set a wake is woken by it whatever the limit is by then.
 *
 * `pier wake --every day@00:20 "..."` sets one that comes back by a rule: when it
 * comes due, its row is not marked but moved on to the next time the rule names.
 * Every return is at the hop at which it was set, one more than the Run that set
 * it, until a person speaks there: the rule decides how often, never what came of
 * the last return.
 */

import { and, asc, eq, gt, inArray, lte, ne, or, sql, type SQL } from "drizzle-orm";

import {
  describeEvery,
  describeStoredEvery,
  everyText,
  formatDuration,
  formatMinute,
  nextEvery,
  parseEvery,
  type EveryRule,
  type MessageDto,
  type SetWakeBody,
  type WakeDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { assertNotArchived, findConversation, isNotArchived, isRootOfConversation, parseTarget, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, readStates, tasks, wakes } from "../db/schema.ts";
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
import { DEFAULT_WAKE_DEPTH_LIMIT, handledSeq, SELF_WAKE, WAKES_ASSIGNEE } from "../runs/wake.ts";

export interface WakeLimits {
  /** A Run this many hops of agents waking agents away from a person's message sets no further wake. */
  readonly depthLimit: number;
  /** The furthest ahead a wake may be set. */
  readonly maxDelayMs: number;
  /** How many wakes one agent may have still to come. */
  readonly maxPending: number;
}

export const DEFAULT_WAKE_LIMITS: WakeLimits = {
  depthLimit: DEFAULT_WAKE_DEPTH_LIMIT,
  maxDelayMs: 24 * 60 * 60_000,
  maxPending: 5,
};

/** Neither come due nor called off. */
const stillToCome: SQL = sql`${wakes.firedAt} IS NULL AND ${wakes.canceledAt} IS NULL`;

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
 * Sets a wake for the agent, in the conversation its Run is in: once `in_seconds` have passed, or at every time
 * the rule `every` names, the agent is woken there with its reason. Refused when the agent has come back as
 * often as it may without a person speaking, when it asks for longer than a wake may wait or for a rule that is
 * not one, and when it has as many still to come as it may.
 */
export async function setWake(tx: DbTx, agent: Actor, body: SetWakeBody, limits: WakeLimits, now: Date): Promise<WakeSet> {
  if (agent.kind !== "agent") throw new ForbiddenError("Only an agent sets a wake, for itself.");
  if (agent.run === undefined) {
    throw new InvalidRequestError("A wake is set from inside a Run: it brings the agent back to the conversation that Run is in.");
  }
  const run = await holdRunLive(tx, agent.run.id);

  if (run.wakeDepth >= limits.depthLimit) {
    throw new WakeRefusedError(
      `No wake was set. This Run is hop ${run.wakeDepth} since a person's message, and after hop ${limits.depthLimit} an agent does not wake itself again. ` +
        "A person's message starts the count over: say where things stand, and wait for one.",
    );
  }
  let rule: EveryRule | undefined;
  if (body.every !== undefined) {
    const parsed = parseEvery(body.every);
    if ("error" in parsed) throw new InvalidRequestError(`No wake was set. ${parsed.error}`);
    rule = parsed.rule;
  } else if (body.in_seconds === undefined) {
    throw new InvalidRequestError("Say either in how long to come back (in_seconds) or by which rule (every).");
  } else if (body.in_seconds * 1_000 > limits.maxDelayMs) {
    throw new WakeRefusedError(`No wake was set. A wake waits ${formatDuration(limits.maxDelayMs / 1_000)} at most.`);
  }

  // One at a time per agent, so that two requests cannot both take the last place.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`wakes:${agent.id}`}, 0))`);
  const [mine] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(wakes)
    .where(and(eq(wakes.agentId, agent.id), stillToCome));
  if ((mine?.count ?? 0) >= limits.maxPending) {
    throw new WakeRefusedError(
      `No wake was set. You have ${limits.maxPending} still to come, and that is the most an agent may have: pier wake list shows them, pier wake cancel <number> calls one off.`,
    );
  }

  const conversation = await findConversation(tx, agent.id, { type: "id", id: run.targetConversationId });
  if (conversation === undefined) throw new ConversationNotFoundError(run.targetConversationId);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(conversation.target);

  // Locked before its last message is read: what a person says from here on comes after the wake was set,
  // and archiving the channel (or a thread's parent channel) serializes here too.
  await lockConversationsInOrder(tx, conversation.kind === "thread" ? [conversation.id, conversation.rootId] : [conversation.id]);
  await assertNotArchived(tx, conversation, conversation.target);
  const [place] = await tx.select({ lastSeq: conversations.lastSeq }).from(conversations).where(eq(conversations.id, conversation.id));
  const dueAt = rule === undefined ? new Date(now.getTime() + (body.in_seconds ?? 0) * 1_000) : nextEvery(rule, now, now);
  const [wake] = await tx
    .insert(wakes)
    .values({
      agentId: agent.id,
      conversationId: conversation.id,
      dueAt,
      reason: body.reason,
      every: rule === undefined ? null : everyText(rule),
      wakeDepth: run.wakeDepth + 1,
      setSeq: place?.lastSeq ?? 0,
      createdAt: now,
    })
    .returning({ id: wakes.id, number: wakes.wakeNumber });
  if (wake === undefined) throw new Error("INSERT ... RETURNING produced no row");

  const event = await record(tx, {
    conversationId: conversation.id,
    senderId: agent.id,
    content:
      rule === undefined
        ? `will come back here at ${formatMinute(dueAt.toISOString())}, in ${formatDuration(body.in_seconds ?? 0)} (wake ${wake.number}): ${body.reason}`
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
 * conversations it posted into, or where a wake with a rule was moved on without a post. Safe to call as often as one likes: a wake's row is locked and looked at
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
 * The conversation the wake's event was posted in, or a wake with a rule was moved on in; undefined when the wake
 * was no longer due, or had nothing to come back to. Exported for tests: a pass calls it through `fireDueWakes`.
 */
export async function fireWake(tx: DbTx, wakeId: string, now: Date): Promise<string | undefined> {
  // Due is asked again under the lock: a wake with a rule that another pass has just moved on is still to come.
  const [wake] = await tx
    .select()
    .from(wakes)
    .where(and(eq(wakes.id, wakeId), stillToCome, lte(wakes.dueAt, now)))
    .for("update");
  if (wake === undefined) return undefined;

  const [place] = await tx
    .select({
      kind: conversations.kind,
      rootId: root.id,
      archivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
      visible: sql<boolean>`${visibleTo(wake.agentId)}`,
      // The Task whose workroom this is, when it is closed: there is nothing left there to come back for.
      closedTask: sql<boolean>`EXISTS (SELECT 1 FROM ${tasks}
        WHERE ${tasks.workroomConversationId} = ${conversations.id} AND ${tasks.status} IN ('done', 'canceled'))`,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(eq(conversations.id, wake.conversationId));
  const archived = place === undefined || place.archivedAt !== null || (place.kind === "thread" && place.rootArchivedAt !== null);
  const gone = archived || !place.visible;
  if (gone || place.closedTask) {
    await tx.update(wakes).set({ canceledAt: now }).where(eq(wakes.id, wake.id));
    if (gone) return undefined;
    await record(tx, {
      conversationId: wake.conversationId,
      senderId: wake.agentId,
      content: `does not come back as it said (wake ${wake.wakeNumber}): the Task is closed`,
      metadata: about(wake.wakeNumber),
      wakeDepth: wake.wakeDepth,
    });
    return wake.conversationId;
  }

  await lockConversationsInOrder(tx, place.kind === "thread" ? [wake.conversationId, place.rootId] : [wake.conversationId]);
  const lockedIds = place.kind === "thread" ? [wake.conversationId, place.rootId] : [wake.conversationId];
  const lockedRows = await tx
    .select({ archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(inArray(conversations.id, lockedIds));
  if (lockedRows.some((row) => row.archivedAt !== null)) {
    await tx.update(wakes).set({ canceledAt: now }).where(eq(wakes.id, wake.id));
    return undefined;
  }
  // A person who spoke here since the wake was set has seen where things stand: the hops start over, as they
  // would have had the agent been woken by that message. Told by who wrote it, not by its depth: Pier's own
  // notices, such as that of a failed Run, are stored with depth 0 too. What the person said, or did to the
  // Task whose workroom this is, counts; a line that a person's action left for nobody, such as that of
  // calling off another wake, does not.
  const parsed = wake.every === null ? undefined : parseEvery(wake.every);
  const rule = parsed !== undefined && "rule" in parsed ? parsed.rule : undefined;
  if (parsed !== undefined && rule === undefined) console.error(`Wake ${wake.wakeNumber} has a rule this server cannot read, ${JSON.stringify(wake.every)}: it comes back this once.`);

  const [spoken] = await tx
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(
      and(
        eq(messages.conversationId, wake.conversationId),
        gt(messages.convSeq, wake.setSeq),
        eq(actors.kind, "human"),
        or(eq(messages.kind, "chat"), sql`${messages.metadata} @> ${JSON.stringify(WAKES_ASSIGNEE)}::jsonb`),
      ),
    )
    .limit(1);

  const wakeDepth = spoken === undefined ? wake.wakeDepth : 1;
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

/** True when an earlier return of this wake is posted and not yet given to the agent, nor read by it. */
async function notYetGiven(tx: DbTx, wake: typeof wakes.$inferSelect): Promise<boolean> {
  const [waiting] = await tx
    .select({ id: messages.id })
    .from(messages)
    .leftJoin(
      readStates,
      and(eq(readStates.actorId, wake.agentId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, wake.conversationId)),
    )
    .where(
      and(
        eq(messages.conversationId, wake.conversationId),
        gt(messages.convSeq, handledSeq),
        sql`${messages.metadata} @> ${JSON.stringify({ ...about(wake.wakeNumber), ...SELF_WAKE })}::jsonb`,
      ),
    )
    .limit(1);
  return waiting !== undefined;
}
