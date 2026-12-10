import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { messages, pushDeliveries, pushRateLimits, pushSubscriptions, webSessions } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { enqueueTaskPush, EVENTS_PER_MINUTE, PENDING_PER_RECIPIENT, PENDING_PER_SENDER_RECIPIENT } from "./queue.ts";

let server: RealPgDatabase;
beforeAll(async () => { server = await createRealPgDatabase(); });
afterAll(async () => { await server?.drop(); });

async function fixture() {
  const { db } = server.connect();
  const ws = await db.transaction(seedWorkspace);
  const newPerson = () => db.transaction(tx => createActor(tx, "human"));
  const devicesFor = async (actorId: string) => {
    const [session] = await db.insert(webSessions).values({
      tokenHash: randomUUID(), actorId, expiresAt: sql`now() + interval '1 day'`,
    }).returning();
    return db.insert(pushSubscriptions).values(Array.from({ length: 2 }, () => ({
      sessionId: session!.id, installation: randomUUID(), endpoint: `https://web.push.apple.com/${randomUUID()}`,
      p256dh: "fixture", auth: "fixture", subject: "mailto:test@example.org", preview: false,
    }))).returning({ id: pushSubscriptions.id });
  };
  const devices = await devicesFor(ws.owner.id);
  const jobs = () => db.select().from(pushDeliveries).where(inArray(pushDeliveries.subscriptionId, devices.map(d => d.id)));
  let sequence = 0;
  const queue = async (senderId = ws.agent.id, recipientId = ws.owner.id, replaces: string | null = null) => {
    const id = randomUUID();
    const convSeq = ++sequence;
    await db.transaction(async tx => {
      await tx.insert(messages).values({ id, senderId, convSeq, kind: "event", conversationId: ws.channelId, content: "Approval requested" });
      await enqueueTaskPush(tx, id, senderId, recipientId, replaces);
      if (replaces) await tx.delete(pushDeliveries).where(eq(pushDeliveries.eventId, replaces));
    });
    return id;
  };
  return { db, ws, newPerson, devicesFor, queue, jobs };
}

it("keeps both devices together at capacity and reserves queue space for other senders", async () => {
  const { newPerson, queue, jobs } = await fixture();
  const first = await queue();
  for (let i = 1; i < PENDING_PER_SENDER_RECIPIENT - 1; i++) await queue();
  await Promise.all([queue(), queue()]);
  expect(await jobs()).toHaveLength(2 * PENDING_PER_SENDER_RECIPIENT);

  const replacement = await queue(undefined, undefined, first);
  expect((await jobs()).filter(j => j.eventId === replacement)).toHaveLength(2);
  const other = await newPerson();
  const next = await queue(other.id);
  expect((await jobs()).filter(j => j.eventId === next)).toHaveLength(2);

  // Fill the remaining places with independent senders up to the recipient's limit.
  for (let occupied = PENDING_PER_SENDER_RECIPIENT + 1; occupied < PENDING_PER_RECIPIENT; occupied++) {
    await queue((await newPerson()).id);
  }
  const retained = (await jobs()).map(j => j.eventId).toSorted();
  expect(retained).toHaveLength(2 * PENDING_PER_RECIPIENT);
  await queue((await newPerson()).id);
  expect((await jobs()).map(j => j.eventId).toSorted()).toEqual(retained);
});

it("shares sender allowance across recipients, limits incoming reminders and renews the minute budget", async () => {
  const { db, ws, newPerson, devicesFor, queue, jobs } = await fixture();
  const other = await newPerson();
  await devicesFor(other.id);
  const sender = await newPerson();
  // Pin active windows across a possible clock-minute boundary while competing for the last slot.
  const minute = sql`date_trunc('minute', now()) + interval '1 minute'`;
  await db.insert(pushRateLimits).values({ actorId: sender.id, direction: "send", minute, used: EVENTS_PER_MINUTE.send - 1 });
  const competing = await Promise.all([queue(sender.id), queue(sender.id, other.id)]);
  expect(await db.select().from(pushDeliveries).where(inArray(pushDeliveries.eventId, competing))).toHaveLength(2);

  await db.insert(pushRateLimits).values({ actorId: ws.owner.id, direction: "receive", minute, used: EVENTS_PER_MINUTE.receive })
    .onConflictDoUpdate({ target: [pushRateLimits.actorId, pushRateLimits.direction], set: { minute, used: EVENTS_PER_MINUTE.receive } });
  await db.insert(pushRateLimits).values({ actorId: ws.agent.id, direction: "send", minute, used: EVENTS_PER_MINUTE.send - 1 });
  const held = await queue();
  expect((await jobs()).some(j => j.eventId === held)).toBe(false);
  expect(await db.select({ id: messages.id }).from(messages).where(eq(messages.id, held))).toHaveLength(1);
  const toOther = await queue(ws.agent.id, other.id);
  expect(await db.select().from(pushDeliveries).where(eq(pushDeliveries.eventId, toOther))).toHaveLength(2);
  await db.update(pushRateLimits).set({ minute: new Date(0) })
    .where(and(eq(pushRateLimits.actorId, ws.owner.id), eq(pushRateLimits.direction, "receive")));
  const admitted = await queue(other.id);
  expect((await jobs()).filter(j => j.eventId === admitted)).toHaveLength(2);
});
