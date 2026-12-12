import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { generateRequestDetails } from "web-push";
import { inboxAttentionCount, type TaskPush } from "@pier/shared/protocol";
import { timeTick } from "../slowOperations.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, messages, pushDeliveries, pushSubscriptions, tasks, webSessions } from "../db/schema.ts";
import { getInbox } from "../inbox/getInbox.ts";
import { activeSubscription, instanceKeys, supportedEndpoint } from "./subscriptions.ts";

type Job = typeof pushDeliveries.$inferSelect;
const jobKey = (job: Job) => and(eq(pushDeliveries.eventId, job.eventId), eq(pushDeliveries.subscriptionId, job.subscriptionId));
const MAX_ATTEMPTS = 6;

async function claim(db: DbPool): Promise<Job | undefined> {
  return db.transaction(async tx => {
    const [due] = await tx.select().from(pushDeliveries).where(lte(pushDeliveries.dueAt, sql`now()`))
      .orderBy(asc(pushDeliveries.dueAt)).limit(1).for("update", { skipLocked: true });
    if (!due) return;
    // Recover abandoned attempts after a crash. No database connection is held for the HTTPS request.
    const [claimed] = await tx.update(pushDeliveries)
      .set({ attempts: due.attempts + 1, dueAt: sql`now() + interval '2 minutes'` }).where(jobKey(due)).returning();
    return claimed;
  });
}

async function send(db: DbPool, job: Job, request: typeof fetch): Promise<number> {
  const [recipient] = await db.select({ id: actors.id, handle: actors.handle, role: actors.role, kind: actors.kind })
    .from(pushSubscriptions).innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .innerJoin(actors, eq(actors.id, webSessions.actorId)).where(eq(pushSubscriptions.id, job.subscriptionId));
  if (!recipient) return 204;
  const inbox = await getInbox(db, recipient);
  const keys = await instanceKeys(db);

  // Read the privacy setting and all eligibility predicates together immediately before handing off to HTTPS.
  const [current] = await db.select({
    subscription: pushSubscriptions, number: tasks.taskNumber, title: tasks.title,
    note: tasks.waitingNote, action: tasks.waitingOn, source: actors.handle,
  }).from(pushDeliveries).innerJoin(pushSubscriptions, eq(pushSubscriptions.id, pushDeliveries.subscriptionId))
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .innerJoin(messages, eq(messages.id, pushDeliveries.eventId)).innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId)).innerJoin(root, isRootOfConversation)
    .where(and(jobKey(job), eq(pushDeliveries.attempts, job.attempts), eq(webSessions.actorId, recipient.id),
      gt(webSessions.expiresAt, sql`now()`), activeSubscription(), eq(tasks.waitingEventId, job.eventId),
      eq(tasks.status, "waiting"), inArray(tasks.waitingOn, ["approval", "answer"]), eq(tasks.waitingForId, recipient.id), visibleTo(recipient.id)));
  if (!current) return 204;
  const sub = current.subscription;
  if (!supportedEndpoint(sub.endpoint)) return 400;
  const ref = `T-${current.number}`;
  const payload: TaskPush = {
    installation: sub.installation, actorId: recipient.id, ref, badge: inboxAttentionCount(inbox),
    title: sub.preview ? `@${current.source} requests ${current.action === "approval" ? "approval" : "an answer"} · ${ref}` : "Pier 有待处理事项",
    ...(sub.preview ? { body: Array.from((current.note ?? current.title).replace(/\s+/gu, " ").trim()).slice(0, 80).join("") } : {}),
  };
  const details = generateRequestDetails({ endpoint: sub.endpoint, keys: { auth: sub.auth, p256dh: sub.p256dh } }, JSON.stringify(payload), {
    contentEncoding: "aes128gcm", TTL: 300, vapidDetails: { subject: sub.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
  });
  const headers = Object.fromEntries(Object.entries(details.headers).map(([key, value]) => [key, String(value)]));
  const response = await request(sub.endpoint, { method: "POST", headers, body: new Uint8Array(details.body),
    redirect: "manual", signal: AbortSignal.timeout(10_000) });
  await response.body?.cancel();
  return response.status;
}

/** One attempt. All transport and database failures are reported without credentials or request URLs. */
export async function deliverNextPush(db: DbPool, request: typeof fetch = fetch): Promise<boolean> {
  const job = await claim(db);
  if (!job) return false;
  const ours = and(jobKey(job), eq(pushDeliveries.attempts, job.attempts));
  const status = job.attempts > MAX_ATTEMPTS ? 400 : await send(db, job, request).catch(() => 503);
  if (status === 404 || status === 410) {
    // A replacement subscription always has a different id.
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, job.subscriptionId));
  } else if (job.attempts < MAX_ATTEMPTS && (status === 408 || status === 429 || status >= 500)) {
    await db.update(pushDeliveries).set({ dueAt: new Date(Date.now() + 5000 * 2 ** job.attempts) }).where(ours);
  } else {
    if (status >= 300) console.warn("Web Push delivery stopped.", { status, attempts: job.attempts });
    await db.delete(pushDeliveries).where(ours);
  }
  return true;
}

export function startPushDelivery(db: DbPool) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const poll = () => {
    if (stopped || pending) return;
    pending = timeTick("push_delivery", async () => {
      while (await deliverNextPush(db)) {
        if (stopped) break;
      }
    }).catch(() => console.error("Checking the Web Push queue failed.")).finally(() => { pending = undefined; });
  };
  const timer = setInterval(poll, 3000);
  timer.unref();
  poll();
  return async () => { stopped = true; clearInterval(timer); await pending; };
}
