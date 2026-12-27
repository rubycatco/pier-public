/**
 * Web Push delivery (docs/DESIGN.md §4.7 items 3, 4 and 6). One row of `push_deliveries` is one event sent to one
 * subscription. `startPushDelivery` picks up due rows every 3 seconds and holds no database connection while it
 * sends. Timeouts (including `408`), `429` and `5xx` are retried with exponential backoff, at most `MAX_ATTEMPTS` (6)
 * attempts; if the push service answers `404` or `410`, the subscription is deleted.
 *
 * Eligibility is checked again just before sending, and the push is dropped if any check fails: the sign-in has not
 * ended, the subscription is still valid, and, for a question, the Task still waits on this person for the same
 * question (`waiting_event_id`) and they can still see it; for a request in a message, that it still waits for them
 * and they can still see it (T-1027); for a message, or an event that names them, its conversation still has a message that
 * needs them (`newestNeedingMessage`) and it is not the workroom of a Task waiting on them since, whose question rang
 * (T-1186), and the push tells of the newest such one. So a question already answered, a
 * Task reassigned, a message read at a computer, a mention in a Task since done or canceled, or a person removed from
 * a private channel never produces a late notification. Nor does what they put off ("Later", inbox/later.ts) while it
 * is put off: its own push comes when it comes back.
 *
 * Each subscription's `preview` decides what the lock screen shows. On: for a question the title is "@who requests
 * an answer" (or "approval") "· T-n" and the body the first 80 characters of the waiting note, else of the Task
 * title; for a message "@who mentioned you · where", "@who · DM" (or "DM thread"), or "@who commented for you · D-n",
 * with the first 80 characters of the message or of the comment. Off: the title is a fixed phrase with no content,
 * and there is no body. A question carries `ref` (`T-n`); a message carries `open`: its conversation's id and
 * `conv_seq`, or the Doc and the number of the first comment for the person (`direct_comment` on the review, since
 * publishing files a reply under its thread's first comment). The service worker (packages/web/src/sw/pushHooks.ts)
 * tags each notification per question, per conversation or per Doc, so a later message replaces the earlier
 * notification but never a question. A tapped notification goes through `#/push/<actor id>/<target>`
 * (packages/web/src/pushTarget.ts), which checks the signed-in person and what they may still see before opening it;
 * a message is named by its conversation's id and `conv_seq`, so a renamed channel still leads to it (T-578).
 */

import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { generateRequestDetails } from "web-push";
import type { PierPush } from "@pier/shared/protocol";
import { timeTick } from "../slowOperations.ts";
import { isNotArchived, isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { actors, conversations, docComments, docs, messages, pushDeliveries, pushSubscriptions, tasks, webSessions } from "../db/schema.ts";
import { DOC_REVIEW_DIRECT_COMMENT_KEY } from "../docs/commentsFor.ts";
import { getNeedsOnly } from "../inbox/needsOnly.ts";
import { returnDueLater } from "../inbox/later.ts";
import { newestNeedingMessage, putOffSql, requestAsksSql, taskAsksSql } from "../inbox/needsMe.ts";
import { isRequest } from "../messages/requestStanding.ts";
import { askedNoteSql, askedOnSql, asksSql } from "../tasks/asks.ts";
import { prunePushOutcomes, recordPushOutcome } from "./outcomes.ts";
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

type Recipient = { readonly id: string; readonly handle: string; readonly role: "owner" | "member" | "admin"; readonly kind: "human" | "agent" };
type Subscription = typeof pushSubscriptions.$inferSelect;
type Content = Pick<PierPush, "ref" | "open" | "title" | "body">;

const PREVIEW_CHARS = 80;
const preview = (text: string) => Array.from(text.replace(/\s+/gu, " ").trim()).slice(0, PREVIEW_CHARS).join("");

/** The job's subscription while its sign-in, the subscription and this attempt are all still current. */
function currentJob(job: Job, recipientId: string) {
  return and(jobKey(job), eq(pushDeliveries.attempts, job.attempts), eq(webSessions.actorId, recipientId),
    gt(webSessions.expiresAt, sql`now()`), activeSubscription());
}

/** A Task's question, while the Task still waits on this person for that same question and they can see it. */
async function taskQuestion(db: DbPool, job: Job, recipient: Recipient) {
  const [current] = await db.select({
    subscription: pushSubscriptions, number: tasks.taskNumber, title: tasks.title,
    note: askedNoteSql(tasks, messages.metadata), action: askedOnSql(tasks, messages.metadata), source: actors.handle,
  }).from(pushDeliveries).innerJoin(pushSubscriptions, eq(pushSubscriptions.id, pushDeliveries.subscriptionId))
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .innerJoin(messages, eq(messages.id, pushDeliveries.eventId)).innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId)).innerJoin(root, isRootOfConversation)
    .where(and(currentJob(job, recipient.id), asksSql(tasks, { whom: recipient.id, event: job.eventId }), taskAsksSql(recipient.id), visibleTo(recipient.id),
      sql`NOT ${putOffSql(recipient.id, tasks.workroomConversationId)}`));
  if (!current) return undefined;
  const ref = `T-${current.number}`;
  const content: Content = {
    ref, title: `@${current.source} requests ${current.action === "approval" ? "approval" : "an answer"} · ${ref}`,
    body: preview(current.note ?? current.title),
  };
  return { subscription: current.subscription, content };
}

/**
 * A request in a message (messages/ownerRequests.ts), while it still waits for this person's decision, they can see it,
 * and its conversation is neither archived nor put off: one decided, asked again or read does not ring late.
 */
async function ownerRequest(db: DbPool, job: Job, recipient: Recipient) {
  const [current] = await db.select({
    subscription: pushSubscriptions, content: messages.content, seq: messages.convSeq, conversation: messages.conversationId,
    source: actors.handle, target: targetFor(recipient.id),
  }).from(pushDeliveries).innerJoin(pushSubscriptions, eq(pushSubscriptions.id, pushDeliveries.subscriptionId))
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .innerJoin(messages, eq(messages.id, pushDeliveries.eventId)).innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId)).innerJoin(root, isRootOfConversation)
    .where(and(currentJob(job, recipient.id), requestAsksSql(recipient.id), isNotArchived, visibleTo(recipient.id),
      sql`NOT ${putOffSql(recipient.id, messages.conversationId)}`));
  if (!current) return undefined;
  const content: Content = {
    open: { kind: "message", conversation: current.conversation, seq: current.seq },
    title: `@${current.source} requests approval · ${current.target}`,
    body: preview(current.content.split("\n", 1)[0] ?? ""),
  };
  return { subscription: current.subscription, content };
}

/**
 * A message: the newest one of its conversation that needs this person now (inbox/needsMe.ts), which may be later than
 * the one that queued the push; none when they have read it all or no longer see it.
 */
async function messageNews(db: DbPool, job: Job, recipient: Recipient, conversationId: string) {
  const [current] = await db.select({ subscription: pushSubscriptions }).from(pushDeliveries)
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.id, pushDeliveries.subscriptionId))
    .innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId)).where(currentJob(job, recipient.id));
  if (!current) return undefined;
  // What they put off, and a Task that has asked them since, whose question rang for it (queue.ts), ring no more.
  const [quiet] = await db.select({ putOff: putOffSql(recipient.id, conversationId), asked: taskAsksSql(recipient.id, conversationId) })
    .from(sql`(SELECT 1) AS one`);
  if (quiet?.putOff === true || quiet?.asked === true) return undefined;
  const newest = await newestNeedingMessage(db, recipient, conversationId);
  if (!newest) return undefined;
  const [news] = await db.select({
    content: messages.content, metadata: messages.metadata, source: actors.handle, kind: conversations.kind,
    rootKind: root.kind, target: targetFor(recipient.id),
  }).from(messages).innerJoin(actors, eq(actors.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId)).innerJoin(root, isRootOfConversation)
    .where(eq(messages.id, newest.id));
  if (!news) return undefined;
  const open = { kind: "message", conversation: conversationId, seq: newest.convSeq } as const;
  const comment = commentFor(news.metadata, recipient.id);
  if (comment !== undefined) {
    const [said] = await db.select({ body: docComments.body }).from(docComments).innerJoin(docs, eq(docs.id, docComments.docId))
      .where(and(eq(docs.conversationId, conversationId), eq(docComments.commentNumber, comment.number)));
    return { subscription: current.subscription, content: {
      open: { kind: "doc_comment", doc: comment.doc, comment: comment.number },
      title: `@${news.source} commented for you · ${comment.doc}`, body: preview(said?.body ?? news.content),
    } satisfies Content };
  }
  const where = news.kind === "dm" ? "DM" : news.kind === "thread" && news.rootKind === "dm" ? "DM thread" : undefined;
  return { subscription: current.subscription, content: {
    open, title: where === undefined ? `@${news.source} mentioned you · ${news.target}` : `@${news.source} · ${where}`,
    body: preview(news.content),
  } satisfies Content };
}

/** On a Doc review for this person: the Doc and the number of the first comment for them (docs/comments.ts). */
function commentFor(metadata: unknown, actorId: string): { readonly doc: string; readonly number: number } | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const { doc_review: doc, [DOC_REVIEW_DIRECT_COMMENT_KEY]: numbers } = metadata as Record<string, unknown>;
  if (typeof doc !== "string" || typeof numbers !== "object" || numbers === null) return undefined;
  const number = (numbers as Record<string, unknown>)[actorId];
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? { doc, number } : undefined;
}

/**
 * What one attempt came to: `answered` when the push service answered `status`; otherwise a result of this server
 * (204 nothing to send, 400 an endpoint no longer supported, 503 the request failed), which no outcome counts as an
 * answer. `recipientId` once the person is known.
 */
interface Attempt { readonly status: number; readonly answered: boolean; readonly recipientId?: string }

async function send(db: DbPool, job: Job, request: typeof fetch): Promise<Attempt> {
  const [recipient] = await db.select({ id: actors.id, handle: actors.handle, role: actors.role, kind: actors.kind })
    .from(pushSubscriptions).innerJoin(webSessions, eq(webSessions.id, pushSubscriptions.sessionId))
    .innerJoin(actors, eq(actors.id, webSessions.actorId)).where(eq(pushSubscriptions.id, job.subscriptionId));
  const [event] = await db.select({ kind: messages.kind, conversationId: messages.conversationId, mentions: messages.mentions, request: isRequest })
    .from(messages).where(eq(messages.id, job.eventId));
  if (!recipient || !event) return { status: 204, answered: false };
  const { attention } = await getNeedsOnly(db, recipient);
  const keys = await instanceKeys(db);

  // Read the privacy setting and all eligibility predicates together immediately before handing off to HTTPS.
  // An event that names the person, such as Pier's notice that it stops checking in on a Task (tasks/checkIn.ts), is news as a message is.
  const current = event.request
    ? await ownerRequest(db, job, recipient)
    : event.kind === "chat" || event.mentions.includes(recipient.id)
      ? await messageNews(db, job, recipient, event.conversationId)
      : await taskQuestion(db, job, recipient);
  if (!current) return { status: 204, answered: false };
  const sub: Subscription = current.subscription;
  if (!supportedEndpoint(sub.endpoint)) return { status: 400, answered: false };
  const { ref, open, title, body }: Content = current.content;
  const payload: PierPush = {
    installation: sub.installation, actorId: recipient.id, badge: attention.count,
    ...(ref === undefined ? {} : { ref }), ...(open === undefined ? {} : { open }),
    title: sub.preview ? title : "Pier 有待处理事项",
    ...(sub.preview && body ? { body } : {}),
  };
  const details = generateRequestDetails({ endpoint: sub.endpoint, keys: { auth: sub.auth, p256dh: sub.p256dh } }, JSON.stringify(payload), {
    contentEncoding: "aes128gcm", TTL: 300, vapidDetails: { subject: sub.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
  });
  const headers = Object.fromEntries(Object.entries(details.headers).map(([key, value]) => [key, String(value)]));
  try {
    const response = await request(sub.endpoint, { method: "POST", headers, body: new Uint8Array(details.body),
      redirect: "manual", signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, answered: true, recipientId: recipient.id };
  } catch {
    return { status: 503, answered: false, recipientId: recipient.id };
  }
}

/** The outcome a settled attempt counts as (outcomes.ts), if any. */
function outcomeOf({ status, answered }: Attempt, retryable: boolean) {
  if (retryable) return "gave_up";
  if (!answered) return undefined;
  return status < 300 ? "accepted" : "refused";
}

/** One attempt. All transport and database failures are reported without credentials or request URLs. */
export async function deliverNextPush(db: DbPool, request: typeof fetch = fetch): Promise<boolean> {
  const job = await claim(db);
  if (!job) return false;
  const ours = and(jobKey(job), eq(pushDeliveries.attempts, job.attempts));
  const attempt: Attempt = job.attempts > MAX_ATTEMPTS
    ? { status: 400, answered: false }
    : await send(db, job, request).catch(() => ({ status: 503, answered: false }));
  const { status, recipientId } = attempt;
  const retryable = status === 408 || status === 429 || status >= 500;
  // Only the attempt that settles the job counts, in the transaction that settles it: one outcome per push and device.
  await db.transaction(async tx => {
    if (status === 404 || status === 410) {
      // A replacement subscription always has a different id.
      const gone = await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.id, job.subscriptionId))
        .returning({ id: pushSubscriptions.id });
      if (gone.length > 0 && attempt.answered && recipientId !== undefined) await recordPushOutcome(tx, recipientId, "gone");
    } else if (job.attempts < MAX_ATTEMPTS && retryable) {
      await tx.update(pushDeliveries).set({ dueAt: new Date(Date.now() + 5000 * 2 ** job.attempts) }).where(ours);
    } else {
      if (status >= 300) console.warn("Web Push delivery stopped.", { status, attempts: job.attempts });
      const settled = await tx.delete(pushDeliveries).where(ours).returning({ id: pushDeliveries.subscriptionId });
      const outcome = outcomeOf(attempt, retryable);
      if (settled.length > 0 && recipientId !== undefined && outcome !== undefined) await recordPushOutcome(tx, recipientId, outcome);
    }
  });
  return true;
}

/**
 * Runs the queue every 3 seconds; each pass first brings back what people put off that came due, queueing its push
 * (inbox/later.ts), and tells `onLaterReturned` whose pages to look again, and where. Nothing is brought back or sent until what
 * needs people may be read (`ready`, obligations/peopleAtStart.ts).
 */
export function startPushDelivery(
  db: DbPool,
  { ready, onLaterReturned }: { readonly ready: () => Promise<boolean>; readonly onLaterReturned: (returned: readonly { readonly actorId: string; readonly conversationId: string }[]) => void },
) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  let prunedAt = 0;
  const poll = () => {
    if (stopped || pending) return;
    pending = timeTick("push_delivery", async () => {
      if (Date.now() - prunedAt > 60 * 60 * 1_000) {
        prunedAt = Date.now();
        await prunePushOutcomes(db);
      }
      if (!(await ready())) return;
      const returned = await returnDueLater(db);
      if (returned.length > 0) onLaterReturned(returned);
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
