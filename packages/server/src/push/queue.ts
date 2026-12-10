import { and, asc, countDistinct, eq, gt, inArray, ne, sql, TransactionRollbackError } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { messages, pushDeliveries, pushRateLimits, pushSubscriptions, webSessions } from "../db/schema.ts";
import { activeSubscription, MAX_INSTALLATIONS_PER_ACTOR } from "./subscriptions.ts";

export const PENDING_PER_SENDER_RECIPIENT = 3;
export const PENDING_PER_RECIPIENT = 12;
export const EVENTS_PER_MINUTE = { send: 12, receive: 48 } as const;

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

export async function enqueueTaskPush(tx: DbTx, eventId: string, senderId: string, recipientId: string, previousEventId: string | null) {
  const devices = await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .where(and(eq(webSessions.actorId, recipientId), gt(webSessions.expiresAt, sql`now()`), activeSubscription()))
    .orderBy(asc(pushSubscriptions.id)).limit(MAX_INSTALLATIONS_PER_ACTOR).for("key share", { of: pushSubscriptions });
  if (!devices.length) return;

  // Independent Tasks can request the last slot together. The next queued push carries the current
  // inbox count, so overflow can share its badge without displacing another sender or delaying a retry.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push-queue:${recipientId}`}, 0))`);
  const [pending] = await tx.select({
    total: countDistinct(pushDeliveries.eventId),
    own: sql<number>`count(DISTINCT ${pushDeliveries.eventId}) FILTER (WHERE ${messages.senderId} = ${senderId})`.mapWith(Number),
  }).from(pushDeliveries).innerJoin(messages, eq(messages.id, pushDeliveries.eventId))
    .where(and(inArray(pushDeliveries.subscriptionId, devices.map(device => device.id)),
      previousEventId ? ne(pushDeliveries.eventId, previousEventId) : undefined));
  if (pending!.own >= PENDING_PER_SENDER_RECIPIENT || pending!.total >= PENDING_PER_RECIPIENT) return;

  // A savepoint keeps the Task change when either allowance is exhausted.
  try {
    await tx.transaction(async admission => {
      if (!await takeMinuteSlot(admission, senderId, "send")) return;
      if (!await takeMinuteSlot(admission, recipientId, "receive")) admission.rollback();
      const inserted = await admission.insert(pushDeliveries).values(devices.map(device => ({ eventId, subscriptionId: device.id })))
        .onConflictDoNothing().returning({ id: pushDeliveries.subscriptionId });
      if (inserted.length === 0) admission.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error;
  }
}
