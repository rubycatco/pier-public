import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { InboxEntry, PierPush } from "@pier/shared/protocol";
import {
  createActor, createConversation, createRealPgDatabase, joinConversation, seedWorkspace, untilABackendWaitsForLock, type RealPgDatabase,
} from "../db/testing.ts";
import { conversationMembers, conversations, messages, pushDeliveries, pushRateLimits } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { deliverNextPush } from "./delivery.ts";
import { MESSAGE_PUSH_DELAY_SECONDS } from "./queue.ts";
import { openRecord, signedInDevices } from "./testing.ts";

let server: RealPgDatabase;
beforeAll(async () => { server = await createRealPgDatabase(); });
afterAll(async () => { await server?.drop(); });

/**
 * A person with two devices and an agent who writes to them. Every check asks the inbox (`needs_me`) and what reaches
 * the devices, which must agree (docs/DESIGN.md §4.7).
 */
async function fixture() {
  const { db } = server.connect();
  const ws = await db.transaction(seedWorkspace);
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const devices = await signedInDevices(db, ws.owner.id, 2);
  const received: (PierPush & { readonly device: string })[] = [];
  const failing = new Set<string>();
  const transport: typeof fetch = async (url, init) => {
    const device = devices.find((d) => d.endpoint === url)!;
    if (failing.has(device.id)) return new Response(null, { status: 503 });
    received.push({ ...openRecord(Buffer.from(init!.body as Uint8Array), device.curve, device.auth), device: device.id });
    return new Response(null, { status: 201 });
  };
  /** Sends what is due, after the wait a message push has, and returns what reached the devices. */
  const deliver = async () => {
    const before = received.length;
    await db.update(pushDeliveries).set({ dueAt: sql`now()` });
    while (await deliverNextPush(db, transport)) { /* drain */ }
    return received.slice(before);
  };
  const agentSays = async (target: string, content: string) => {
    const sent = await api.send(ws.agent, target, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message!;
  };
  const needsMe = async (target: string) => {
    const { entries } = (await api.inbox(ws.owner)).body;
    return entries.find((entry) => entry.conversation.target === target)?.needs_me ?? false;
  };
  const queued = () => db.select().from(pushDeliveries);
  return { db, ws, api, devices, failing, deliver, agentSays, needsMe, queued };
}

const one = (pushes: readonly PierPush[]) => {
  expect(new Set(pushes.map((push) => JSON.stringify({ ...push, device: undefined, installation: undefined }))).size).toBe(1);
  return pushes[0]!;
};

it("pushes a mention and a direct message after the wait, and nothing for what needs nobody", async () => {
  const { db, ws, api, devices, deliver, agentSays, needsMe, queued } = await fixture();
  const channel = `#${ws.channelName}`;

  // A message in the channel that does not mention the person: unread, but it needs nobody.
  await agentSays(channel, "Status: the deploy is green.");
  expect(await needsMe(channel)).toBe(false);
  expect(await queued()).toHaveLength(0);

  // A mention waits a minute before it may ring, then reaches both devices.
  const mention = await agentSays(channel, `@${ws.owner.handle} can you look at the logs?`);
  expect(await needsMe(channel)).toBe(true);
  expect(await queued()).toHaveLength(2);
  const [due] = await db.select({ wait: sql<number>`extract(epoch FROM min(${pushDeliveries.dueAt}) - now())::int` }).from(pushDeliveries);
  expect(due?.wait).toBeGreaterThan(MESSAGE_PUSH_DELAY_SECONDS - 10);
  const pushes = await deliver();
  expect(pushes.map((p) => p.device).toSorted()).toEqual(devices.map((d) => d.id).toSorted());
  expect(one(pushes)).toMatchObject({
    actorId: ws.owner.id, title: `@${ws.agent.handle} mentioned you · ${channel}`, body: `@${ws.owner.handle} can you look at the logs?`,
    open: { kind: "message", conversation: ws.channelId, seq: mention.conv_seq },
  });
  expect(pushes[0]).not.toHaveProperty("ref");

  // A direct message needs them; one between two agents reaches no person.
  const dm = await agentSays(`@${ws.owner.handle}`, "The report is ready.");
  expect(await needsMe(`@${ws.agent.handle}`)).toBe(true);
  expect(one(await deliver())).toMatchObject({ title: `@${ws.agent.handle} · DM`, body: "The report is ready.", open: { seq: dm.conv_seq } });
  const other = await db.transaction((tx) => createActor(tx, "agent"));
  await agentSays(`@${other.handle}`, "Between agents.");
  expect(await queued()).toHaveLength(0);

  // A Task projection in the direct conversation is unread there, but needs nobody.
  const [direct] = await db.select({ id: messages.conversationId }).from(messages).where(eq(messages.id, dm.id));
  expect((await api.markRead(ws.owner, `@${ws.agent.handle}`, { up_to_seq: dm.conv_seq })).status).toBe(200);
  await db.transaction((tx) => appendMessage(tx, {
    conversationId: direct!.id, senderId: ws.agent.id, kind: "projection", content: "T-1 is done.", countsUnread: true, breaksFreshness: true,
  }));
  const dmEntry = (await api.inbox(ws.owner)).body.entries.find((entry) => entry.conversation.target === `@${ws.agent.handle}`);
  expect([dmEntry?.unread, dmEntry?.needs_me]).toEqual([1, false]);

  // In a public channel the person has not joined, a mention is not in their inbox, and is not pushed.
  const elsewhere = await db.transaction((tx) => createConversation(tx, { kind: "channel" }, [ws.agent.id]));
  await agentSays(`#${elsewhere.name}`, `@${ws.owner.handle} over here`);
  expect(await needsMe(`#${elsewhere.name}`)).toBe(false);
  expect(await queued()).toHaveLength(0);
});

it("rings once for a burst, tells of the newest that still needs them, and drops what was read in time", async () => {
  const { api, ws, devices, failing, deliver, agentSays, queued } = await fixture();
  const dm = `@${ws.owner.handle}`;
  for (let i = 1; i <= 5; i++) await agentSays(dm, `Update ${i}`);
  expect(await queued()).toHaveLength(2);
  const burst = await deliver();
  expect(burst).toHaveLength(2);
  expect(one(burst).body).toBe("Update 5");

  // All read at a computer before the wait is over: nothing rings.
  const read = await agentSays(dm, "Read this at your desk.");
  expect((await api.markRead(ws.owner, `@${ws.agent.handle}`, { up_to_seq: read.conv_seq })).status).toBe(200);
  expect(await deliver()).toEqual([]);
  expect(await queued()).toHaveLength(0);

  // The first is read, the second, not queued apart, is not: the push tells of the second.
  const first = await agentSays(dm, "First.");
  expect((await api.markRead(ws.owner, `@${ws.agent.handle}`, { up_to_seq: first.conv_seq })).status).toBe(200);
  const second = await agentSays(dm, "Second.");
  expect(await queued()).toHaveLength(2);
  expect(one(await deliver())).toMatchObject({ body: "Second.", open: { seq: second.conv_seq } });

  // A device whose push is being retried does not hold back the other, nor its own next one.
  failing.add(devices[0]!.id);
  await agentSays(dm, "Third.");
  expect((await deliver()).map((p) => p.device)).toEqual([devices[1]!.id]);
  const retrying = await queued();
  expect(retrying.map((row) => [row.subscriptionId, row.attempts])).toEqual([[devices[0]!.id, 1]]);
  await agentSays(dm, "Fourth.");
  const rows = await queued();
  expect(rows.filter((row) => row.attempts === 0).map((row) => row.subscriptionId).toSorted()).toEqual(devices.map((d) => d.id).toSorted());
  failing.clear();
  const after = await deliver();
  expect(after.every((push) => push.body === "Fourth.")).toBe(true);
  expect(after.map((p) => p.device).toSorted()).toEqual([devices[0]!.id, devices[0]!.id, devices[1]!.id].toSorted());
});

it("checks again before sending: no longer in a private channel, or its channel archived", async () => {
  const { db, ws, deliver, agentSays, needsMe, queued } = await fixture();
  const room = await db.transaction((tx) => createConversation(tx, { kind: "private" }, [ws.owner.id, ws.agent.id]));
  await agentSays(`#${room.name}`, `@${ws.owner.handle} private question`);
  expect(await needsMe(`#${room.name}`)).toBe(true);
  await db.delete(conversationMembers).where(and(eq(conversationMembers.conversationId, room.id), eq(conversationMembers.actorId, ws.owner.id)));
  expect(await deliver()).toEqual([]);

  const channel = `#${ws.channelName}`;
  const parent = await agentSays(channel, "Thread starter.");
  await agentSays(`${channel}:${parent.conv_seq}`, `@${ws.owner.handle} in the thread`);
  expect(await needsMe(`${channel}:${parent.conv_seq}`)).toBe(true);
  expect(await queued()).toHaveLength(2);
  await db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, ws.channelId));
  expect(await deliver()).toEqual([]);
});

it("pushes a reply to a person's comment at that comment, a Discussion mention at the message, and nothing for a quote", async () => {
  const { ws, api, deliver, agentSays, needsMe, queued } = await fixture();
  const doc = (await api.createDoc(ws.owner, { title: "Plan", home: `#${ws.channelName}`, content: "Step one.\n\nStep two." })).body.doc;
  const mine = (await api.comment(ws.owner, doc.ref, { quote: "Step one.", body: "Too vague?" })).body.comment;
  const theirs = (await api.comment(ws.agent, doc.ref, { quote: "Step two.", body: "A note of mine." })).body.comment;
  // A comment on text the person wrote notifies them, but is not for them: not in "Waiting on you", not pushed.
  expect(await queued()).toHaveLength(0);
  expect(await needsMe(doc.ref)).toBe(false);

  // One review: first a reply to the agent's own thread, then a reply to the person's comment. The push opens the second.
  await api.comment(ws.agent, doc.ref, { reply_to: theirs.number, body: "Following up on mine.", draft: true });
  const reply = (await api.comment(ws.agent, doc.ref, { reply_to: mine.number, body: "Made it concrete.", draft: true })).body.comment;
  expect((await api.publishReview(ws.agent, doc.ref)).status).toBe(200);
  expect(await needsMe(doc.ref)).toBe(true);
  const reviewed = (await api.inbox(ws.owner, "?kind=doc")).body.entries.find((entry) => entry.conversation.target === doc.ref);
  expect([reviewed?.needs_me, reviewed?.doc?.needs_me]).toEqual([true, true]);
  expect(reply.number).not.toBe(mine.number);
  expect(one(await deliver())).toMatchObject({
    title: `@${ws.agent.handle} commented for you · ${doc.ref}`, body: "Made it concrete.",
    open: { kind: "doc_comment", doc: doc.ref, comment: reply.number },
  });

  // Seen on the Doc page, the review needs them no more; a Discussion mention does until the conversation is read.
  expect((await api.comments(ws.owner, doc.ref)).status).toBe(200);
  expect(await needsMe(doc.ref)).toBe(false);
  const said = await agentSays(doc.ref, `@${ws.owner.handle} see the new step two`);
  expect(await needsMe(doc.ref)).toBe(true);
  // The Doc needs them for its Discussion, not for a comment: the web page opens the Discussion.
  const docEntry = (await api.inbox(ws.owner, "?kind=doc")).body.entries.find((entry) => entry.conversation.target === doc.ref);
  expect([docEntry?.needs_me, docEntry?.doc?.needs_me]).toEqual([true, false]);
  expect(one(await deliver())).toMatchObject({
    title: `@${ws.agent.handle} mentioned you · ${doc.ref}`, open: { kind: "message", conversation: doc.conversation_id, seq: said.conv_seq },
  });
});

it("rings once for a Task that waits on the person: its question, not a mention of them in its workroom, whichever came first (T-1186)", async () => {
  const { ws, api, deliver, agentSays, needsMe, queued } = await fixture();
  const task = (await api.createTask(ws.owner, { title: "Ship", assignee: ws.agent.handle, home: `#${ws.channelName}` })).body.task;
  expect((await api.updateTask(ws.agent, task.ref, { status: "in_progress" })).status).toBe(200);
  const asks = async (ref: string) =>
    expect((await api.updateTask(ws.agent, ref, { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "Merge?" })).status).toBe(200);

  // Asked first: the mention after it queues nothing, though it needs the person as the inbox says.
  await asks(task.ref);
  await agentSays(task.ref, `@${ws.owner.handle} the checks passed`);
  expect(await needsMe(task.ref)).toBe(true);
  expect(await queued()).toHaveLength(2);
  const pushes = await deliver();
  expect(pushes.map((p) => p.title)).toEqual([`@${ws.agent.handle} requests approval · ${task.ref}`, `@${ws.agent.handle} requests approval · ${task.ref}`]);

  // Mentioned first, asked within the minute the mention waits: only the question rings.
  const second = (await api.createTask(ws.owner, { title: "Tag", assignee: ws.agent.handle, home: `#${ws.channelName}` })).body.task;
  expect((await api.updateTask(ws.agent, second.ref, { status: "in_progress" })).status).toBe(200);
  await agentSays(second.ref, `@${ws.owner.handle} about to ask you`);
  await asks(second.ref);
  expect((await deliver()).map((p) => p.title)).toEqual([`@${ws.agent.handle} requests approval · ${second.ref}`, `@${ws.agent.handle} requests approval · ${second.ref}`]);

  // Once answered, a mention there rings again.
  expect((await api.decideTask(ws.owner, second.ref, "approve", { waiting_event_id: (await api.task(ws.owner, second.ref)).body.task.waiting_event_id })).status).toBe(200);
  await agentSays(second.ref, `@${ws.owner.handle} merged, thanks`);
  expect(one(await deliver())).toMatchObject({ title: `@${ws.agent.handle} mentioned you · ${second.ref}` });

  const briefed = (await api.createTask(ws.agent, { title: "Look", home: `#${ws.channelName}`, brief: `@${ws.owner.handle} please look at this.` })).body.task;
  expect(await needsMe(briefed.ref)).toBe(true);
  expect(one(await deliver())).toMatchObject({ title: `@${ws.agent.handle} mentioned you · ${briefed.ref}`, body: `@${ws.owner.handle} please look at this.` });
});

it("lets a mention in a Task need the person only while the Task is open: Activity, the Board and pushes agree (T-585)", async () => {
  const { ws, api, deliver, agentSays, needsMe, queued } = await fixture();
  const task = (await api.createTask(ws.owner, { title: "Ship", assignee: ws.agent.handle, home: `#${ws.channelName}` })).body.task;
  expect((await api.updateTask(ws.agent, task.ref, { status: "in_progress" })).status).toBe(200);
  const history = async () => (await api.inbox(ws.owner, "?include_read=true")).body;
  const entryOf = (entries: readonly InboxEntry[]) => entries.find((entry) => entry.conversation.target === task.ref);

  // Closed before the push is due: the push is dropped, and the mention is only unread now, in both inbox queries.
  await agentSays(task.ref, `@${ws.owner.handle} please look at the logs`);
  expect(await needsMe(task.ref)).toBe(true);
  expect(await queued()).toHaveLength(2);
  expect((await api.updateTask(ws.agent, task.ref, { status: "done", result: "Shipped." })).status).toBe(200);
  expect(await deliver()).toEqual([]);
  expect(await queued()).toHaveLength(0);
  const unread = entryOf((await api.inbox(ws.owner)).body.entries);
  expect(unread).toMatchObject({ needs_me: false, mentioned: true });
  expect(unread?.needs_me_message).toBeUndefined();
  const page = await history();
  expect(entryOf(page.entries)).toMatchObject({ needs_me: false, mentioned: true });
  expect(page.board?.needs_me).toBe(0);

  // A new mention in the closed Task needs nobody either: nothing is queued.
  await agentSays(task.ref, `@${ws.owner.handle} one more thing`);
  expect(await needsMe(task.ref)).toBe(false);
  expect(await queued()).toHaveLength(0);

  // Reopened, the unread mentions need the person again, but the reopening pushes no old message.
  expect((await api.updateTask(ws.owner, task.ref, { status: "todo" })).status).toBe(200);
  expect(await needsMe(task.ref)).toBe(true);
  expect((await history()).board?.needs_me).toBe(1);
  expect(await deliver()).toEqual([]);

  // Closed and reopened again within the wait: what is open when the push is sent decides, so it rings once.
  await agentSays(task.ref, `@${ws.owner.handle} and the metrics`);
  expect((await api.updateTask(ws.owner, task.ref, { status: "canceled" })).status).toBe(200);
  expect(await needsMe(task.ref)).toBe(false);
  expect((await api.updateTask(ws.owner, task.ref, { status: "todo" })).status).toBe(200);
  expect(one(await deliver())).toMatchObject({ title: `@${ws.agent.handle} mentioned you · ${task.ref}`, body: `@${ws.owner.handle} and the metrics` });
});

it("names the newest message that needs the person in both inbox queries, beside the latest message (T-585)", async () => {
  const { ws, api, agentSays } = await fixture();
  const task = (await api.createTask(ws.owner, { title: "Ship", assignee: ws.agent.handle, home: `#${ws.channelName}` })).body.task;
  await agentSays(task.ref, `@${ws.owner.handle} first question`);
  const second = await agentSays(task.ref, `@${ws.owner.handle} second question`);
  await agentSays(task.ref, "Unrelated: the build is green.");
  const expected = {
    needs_me: true,
    needs_me_message: { sender_handle: ws.agent.handle, kind: "chat", text: `@${ws.owner.handle} second question`, seq: second.conv_seq, created_at: second.created_at },
    last_message: { sender_handle: ws.agent.handle, kind: "chat", text: "Unrelated: the build is green." },
  };
  for (const query of ["", "?include_read=true"]) {
    const { entries } = (await api.inbox(ws.owner, query)).body;
    expect(entries.find((entry) => entry.conversation.target === task.ref), query).toMatchObject(expected);
  }
});

it("admits a message for several people only once it holds all their queues, so the sender's next message cannot deadlock", async () => {
  const { db, ws, api, queued } = await fixture();
  const other = await db.transaction(async (tx) => {
    const person = await createActor(tx, "human");
    await joinConversation(tx, ws.channelId, person.id);
    return person;
  });
  await signedInDevices(db, other.id, 1);
  const observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  try {
    // Another message of the sender's, being admitted for one of the two, holds that person's queue and takes the
    // sender's minute slot next. Whichever person it is, the message for both must not hold that slot meanwhile.
    for (const held of [ws.owner.id, other.id]) {
      await db.delete(pushDeliveries);
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const second = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`push-queue:${held}`}, 0))`);
        holding.resolve();
        await release.promise;
        await tx.insert(pushRateLimits).values({ actorId: ws.agent.id, direction: "send", minute: sql`date_trunc('minute', now())`, used: 0 })
          .onConflictDoUpdate({ target: [pushRateLimits.actorId, pushRateLimits.direction], set: { used: sql`${pushRateLimits.used}` } });
      });
      await holding.promise;
      const first = api.send(ws.agent, `#${ws.channelName}`, { content: `@${ws.owner.handle} @${other.handle} both of you`, force: true });
      try {
        await untilABackendWaitsForLock(observer, "advisory");
      } finally {
        release.resolve();
      }
      await second;
      expect((await first).status).toBe(201);
      expect(await queued()).toHaveLength(3);
    }
  } finally {
    await observer.end();
  }
});
