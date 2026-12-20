/**
 * The Web Push queue (docs/DESIGN.md §4.7 items 1 and 5): what is pushed, to whom, and when. A push is a reminder,
 * not a second inbox: what needs a person is computed by the inbox (inbox/needsMe.ts), so a lost or rate-limited push
 * loses nothing. Only people get pushes, never agents, and only for three kinds of event (T-578, T-1027):
 * - A Task starts waiting on a person's answer or approval (`waiting_on` is `answer` or `approval`, and
 *   `waiting_for_id` is a person). Each question is pushed once and at once, enqueued in the same transaction as the
 *   Task change (`enqueueTaskPush`, from tasks/updateTask.ts). The earlier question it replaces is not counted
 *   against the limits.
 * - A message that needs them (`needsMeMessageSql`) and is the newest such one in its conversation, unless it is in the
 *   workroom of a Task that waits on their answer or approval, whose question rang already (T-1186), enqueued in the
 *   same transaction as the message, after whatever the message makes them follow, since following decides what
 *   needs them (`enqueueMessagePush`, from messages/sendMessage.ts, tasks/sayInWorkroom.ts for briefs and reopening
 *   notes, and docs/comments.ts for reviews). It must be unread by the inbox's rules (`isInboxMessageUnreadSql`) in
 *   a conversation the inbox lists for them (`inboxConversationSql`: joined, followed or pinned, visible, not
 *   archived), so a mention in a public channel they have not joined is not pushed. Reopening a Task makes its
 *   unread mentions need them again but pushes none of them (T-585).
 * - A request in a message to the owner it asks (messages/ownerRequests.ts), as a Task's question: at once, once, and
 *   on its own (`enqueueRequestPush`); a message's push in its conversation neither swallows it nor waits behind it.
 * Task projections, other events and other Task changes are not pushed. Either kind brings back what the person put
 * off in that conversation ("Later", inbox/later.ts), which, when it comes due by itself, queues one push of its own
 * (`enqueueReturnPush`) within the same limits.
 *
 * A push about a message is due `MESSAGE_PUSH_DELAY_SECONDS` (60) after it, so what the person reads meanwhile at a
 * computer does not ring the phone. Each device has at most one untried push per conversation: a later message there
 * queues nothing for a device that already waits, and the one that waits tells of the newest message when it is sent
 * (delivery.ts), so a burst rings once. A push being retried does not hold back the next one, nor another device.
 *
 * Rate limits, across both kinds: at most `PENDING_PER_SENDER_RECIPIENT` (3) pushes pending from one sender to the
 * same person, and `PENDING_PER_RECIPIENT` (12) in total for one person; per minute, at most 12 events per sender and
 * 48 per recipient (`EVENTS_PER_MINUTE`), kept in `push_rate_limits` in the database so a restart does not reset
 * them. Beyond a limit nothing is pushed, and the change that asked for the push is unaffected (a savepoint).
 */

import { and, asc, countDistinct, eq, gt, inArray, ne, sql, TransactionRollbackError, type SQL } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { isRootOfConversation, root } from "../conversations/access.ts";
import { actors, conversationMembers, conversations, messages, pushDeliveries, pushRateLimits, pushSubscriptions, tasks, webSessions } from "../db/schema.ts";
import { bringBackForNews, newestNeedingMessage } from "../inbox/needsMe.ts";
import { isRequest } from "../messages/requestStanding.ts";
import { recordPushOutcome } from "./outcomes.ts";
import { activeSubscription, MAX_INSTALLATIONS_PER_ACTOR } from "./subscriptions.ts";

/**
 * True while the Task whose workroom is `conversationId` waits on this person's answer or approval: that question is
 * what rings for the Task (`enqueueTaskPush`), once, so a mention of them in its workroom meanwhile is not pushed (T-1186).
 */
export const taskWaitsOnSql = (personId: string, conversationId: string): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${tasks} WHERE ${tasks.workroomConversationId} = ${conversationId} AND ${tasks.status} = 'waiting'
     AND ${tasks.waitingOn} IN ('answer', 'approval') AND ${tasks.waitingForId} = ${personId}
)`;

export const PENDING_PER_SENDER_RECIPIENT = 3;
export const PENDING_PER_RECIPIENT = 12;
export const EVENTS_PER_MINUTE = { send: 12, receive: 48 } as const;
/** A push about a message waits this long, so what the person reads meanwhile, at a computer, does not ring the phone. */
export const MESSAGE_PUSH_DELAY_SECONDS = 60;

async function takeMinuteSlot(tx: DbTx, actorId: string, direction: keyof typeof EVENTS_PER_MINUTE): Promise<boolean> {
  const minute = sql`date_trunc('minute', statement_timestamp())`;
  const newMinute = sql`${pushRateLimits.minute} < excluded.minute`;
  const rows = await tx.insert(pushRateLimits).values({ actorId, direction, minute, used: 1 })
    .onConflictDoUpdate({
      target: [pushRateLimits.actorId, pushRateLimits.direction],
      set: {
        minute: sql`greatest(${pushRateLimits.minute}, excluded.minute)`,
        used: sql`CASE WHEN ${newMinute} THEN 1 ELSE ${pushRateLimits.used} + 1 END`,
      },
      setWhere: sql`${newMinute} OR ${pushRateLimits.used} < ${EVENTS_PER_MINUTE[direction]}`,
    }).returning({ id: pushRateLimits.actorId });
  return rows.length > 0;
}

async function devicesOf(tx: DbTx, recipientId: string): Promise<string[]> {
  const devices = await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .where(and(eq(webSessions.actorId, recipientId), gt(webSessions.expiresAt, sql`now()`), activeSubscription()))
    .orderBy(asc(pushSubscriptions.id)).limit(MAX_INSTALLATIONS_PER_ACTOR).for("key share", { of: pushSubscriptions });
  return devices.map(device => device.id);
}

/**
 * Takes each person's push queue lock, in ascending id order. `admit` takes the sender's and the person's minute
 * slots, rows held to commit, under that lock: a transaction that admits several people must hold all their locks
 * first, or one holding the sender's slot can wait for a queue that a second transaction holds, while the second
 * waits for the slot (AB-BA). Taking a lock already held is a no-op.
 */
async function lockPushQueues(tx: DbTx, recipientIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(recipientIds.map((recipient) => recipient.toLowerCase()))].toSorted()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push-queue:${id}`}, 0))`);
  }
}

interface Admission {
  readonly eventId: string;
  readonly senderId: string;
  readonly recipientId: string;
  readonly devices: readonly string[];
  /** A Task's earlier question, whose place the new one takes. */
  readonly replaces?: string | null;
  /** For a message: the devices that already wait to tell of its conversation are left out. */
  readonly conversationId?: string;
}

/** Admits one event for one person's devices within the limits (docs/DESIGN.md §4.7 item 5), or drops it. */
async function admit(tx: DbTx, { eventId, senderId, recipientId, devices, replaces = null, conversationId }: Admission) {
  // Independent Tasks can request the last slot together. The next queued push carries the current
  // inbox count, so overflow can share its badge without displacing another sender or delaying a retry.
  await lockPushQueues(tx, [recipientId]);
  let targets = devices;
  if (conversationId !== undefined) {
    // One untried push per device and conversation: when it is sent it tells of the newest message that needs the
    // person then (delivery.ts), so a burst rings once. One being retried is left alone, and so is a Task's question.
    const waiting = await tx.select({ id: pushDeliveries.subscriptionId }).from(pushDeliveries)
      .innerJoin(messages, eq(messages.id, pushDeliveries.eventId))
      .where(and(inArray(pushDeliveries.subscriptionId, [...devices]), eq(pushDeliveries.attempts, 0),
        eq(messages.conversationId, conversationId), eq(messages.kind, "chat"), sql`NOT ${isRequest}`));
    const told = new Set(waiting.map(row => row.id));
    targets = devices.filter(device => !told.has(device));
    if (targets.length === 0) return;
  }
  const [pending] = await tx.select({
    total: countDistinct(pushDeliveries.eventId),
    own: sql<number>`count(DISTINCT ${pushDeliveries.eventId}) FILTER (WHERE ${messages.senderId} = ${senderId})`.mapWith(Number),
  }).from(pushDeliveries).innerJoin(messages, eq(messages.id, pushDeliveries.eventId))
    .where(and(inArray(pushDeliveries.subscriptionId, [...devices]), replaces ? ne(pushDeliveries.eventId, replaces) : undefined));
  if (pending!.own >= PENDING_PER_SENDER_RECIPIENT || pending!.total >= PENDING_PER_RECIPIENT) return;

  const dueAt = conversationId === undefined ? sql`now()` : sql`now() + make_interval(secs => ${MESSAGE_PUSH_DELAY_SECONDS})`;
  // A savepoint keeps the change that asked for the push when either allowance is exhausted.
  try {
    await tx.transaction(async admission => {
      if (!await takeMinuteSlot(admission, senderId, "send")) return;
      if (!await takeMinuteSlot(admission, recipientId, "receive")) admission.rollback();
      const inserted = await admission.insert(pushDeliveries).values(targets.map(subscriptionId => ({ eventId, subscriptionId, dueAt })))
        .onConflictDoNothing().returning({ id: pushDeliveries.subscriptionId });
      if (inserted.length === 0) admission.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
}

/**
 * Queues the push for a Task's question to the person it waits on, at once; without a device, counts that. A new
 * question brings back what they put off in the workroom (inbox/later.ts).
 */
export async function enqueueTaskPush(tx: DbTx, eventId: string, senderId: string, recipientId: string, previousEventId: string | null) {
  await bringBackForNews(tx, recipientId, sql`(SELECT ${messages.conversationId} FROM ${messages} WHERE ${messages.id} = ${eventId})`);
  const devices = await devicesOf(tx, recipientId);
  if (devices.length > 0) await admit(tx, { eventId, senderId, recipientId, devices, replaces: previousEventId });
  else await recordPushOutcome(tx, recipientId, "no_device");
}

/**
 * Queues the push for a request in a message to the owner it asks (messages/ownerRequests.ts), at once and on its own,
 * as a Task's question is: not merged with the messages of its conversation, which do not wait behind it either. The
 * request it takes the place of, if any, is not counted against the limits. When it is sent it must still wait.
 */
export async function enqueueRequestPush(
  tx: DbTx,
  request: { readonly id: string; readonly conversationId: string; readonly senderId: string },
  ownerId: string,
  replaces: string | null,
) {
  await bringBackForNews(tx, ownerId, request.conversationId);
  const devices = await devicesOf(tx, ownerId);
  if (devices.length > 0) await admit(tx, { eventId: request.id, senderId: request.senderId, recipientId: ownerId, devices, replaces });
  else await recordPushOutcome(tx, ownerId, "no_device");
}

/**
 * Queues the one push for what a person put off when it comes due (inbox/later.ts), as when it first needed them:
 * a Task's question at once, a message after the usual wait and merged with one already waiting. Within the limits.
 */
export async function enqueueReturnPush(
  tx: DbTx,
  recipientId: string,
  event: { readonly id: string; readonly senderId: string; readonly conversationId?: string },
) {
  const devices = await devicesOf(tx, recipientId);
  if (devices.length === 0) {
    await recordPushOutcome(tx, recipientId, "no_device");
    return;
  }
  await admit(tx, {
    eventId: event.id, senderId: event.senderId, recipientId, devices,
    ...(event.conversationId === undefined ? {} : { conversationId: event.conversationId }),
  });
}

/**
 * Queues a push about a message just stored for each person it needs (inbox/needsMe.ts) among those it mentions, the
 * members of the direct conversation it is in or under, and `also` (those a Doc review is for). Call it in the same
 * transaction, after whatever the message makes them follow, since following decides what needs them. One that needs a
 * person with no device to push to counts as `no_device` for them (outcomes.ts).
 */
export async function enqueueMessagePush(
  tx: DbTx,
  message: { readonly id: string; readonly conversationId: string; readonly senderId: string; readonly mentions: readonly string[] },
  also: readonly string[] = [],
) {
  const members = await tx.select({ id: conversationMembers.actorId }).from(conversations)
    .innerJoin(root, isRootOfConversation).innerJoin(conversationMembers, eq(conversationMembers.conversationId, root.id))
    .where(and(eq(conversations.id, message.conversationId), eq(root.kind, "dm")));
  const ids = [...new Set([...message.mentions, ...also, ...members.map(member => member.id)])].filter(id => id !== message.senderId);
  if (ids.length === 0) return;
  const people = await tx.select({ id: actors.id, kind: actors.kind }).from(actors)
    .where(and(inArray(actors.id, ids), eq(actors.kind, "human")));
  const admissions: Admission[] = [];
  for (const person of people) {
    if ((await newestNeedingMessage(tx, person, message.conversationId))?.id !== message.id) continue;
    // A Task that waits on them rang for its question: a mention of them in it rings no more, nor brings back what they put off.
    const [asked] = await tx.select({ yes: taskWaitsOnSql(person.id, message.conversationId) }).from(sql`(SELECT 1) AS one`);
    if (asked?.yes === true) continue;
    // Something new needs them there: what they put off there comes back now, and this rings for itself.
    await bringBackForNews(tx, person.id, message.conversationId);
    const devices = await devicesOf(tx, person.id);
    if (devices.length > 0) {
      admissions.push({ eventId: message.id, senderId: message.senderId, recipientId: person.id, devices, conversationId: message.conversationId });
    } else {
      await recordPushOutcome(tx, person.id, "no_device");
    }
  }
  await lockPushQueues(tx, admissions.map((admission) => admission.recipientId));
  for (const admission of admissions) await admit(tx, admission);
}
