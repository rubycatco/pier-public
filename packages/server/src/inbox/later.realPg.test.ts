import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { inboxAttentionCount, SESSION_KEY_HEADER, SOMEDAY, type AskOwnerResponse, type InboxResponse, type LaterResponse, type PierPush } from "@pier/shared/protocol";
import { createActor, createConversation, createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import type { DbPool } from "../db/client.ts";
import { conversationMembers, messages, pushDeliveries, readStates } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type WebSessionCaller } from "../http/testing.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { composeTaskBlock } from "../runs/taskBlock.ts";
import { returnDueLater } from "./later.ts";

let server: RealPgDatabase;
/** An admin agent in the workspace's channel, which may ask the owner in a message (messages/ownerRequests.ts). */
const adminIn = (db: DbPool, ws: Awaited<ReturnType<typeof seedWorkspace>>) => db.transaction(async (tx) => {
  const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: ws.runnerId, runtime: "claude" });
  await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
  return made;
});
const headersOf = (caller: WebSessionCaller) => ({
  host: caller.host ?? "127.0.0.1:3000", origin: caller.origin ?? `http://${caller.host ?? "127.0.0.1:3000"}`,
  cookie: caller.cookie, [SESSION_KEY_HEADER]: caller.sessionKey,
});
beforeAll(async () => { server = await createRealPgDatabase(); });
afterAll(async () => { await server?.drop(); });

/**
 * A person signed in on the web with push devices, and an agent that asks them things. Each check reads what the inbox,
 * the Task and the device say, which must agree (docs/DESIGN.md §4.7 item 8).
 */
async function fixture(deviceCount = 1) {
  const { db } = server.connect();
  const ws = await db.transaction(seedWorkspace);
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const web = await api.webLogin(ws.owner);
  const devices = await signedInDevices(db, ws.owner.id, deviceCount);
  const received: PierPush[] = [];
  const transport: typeof fetch = async (url, init) => {
    const device = devices.find((each) => each.endpoint === String(url));
    received.push(openRecord(Buffer.from(init!.body as Uint8Array), device!.curve, device!.auth));
    return new Response(null, { status: 201 });
  };
  /** Sends what is queued, without the wait a message push has, and returns what reached the device. */
  const deliver = async () => {
    const before = received.length;
    await db.update(pushDeliveries).set({ dueAt: sql`now()` });
    while (await deliverNextPush(db, transport)) { /* drain */ }
    return received.slice(before);
  };
  /** Fail the first attempt at the transport, leaving a real retry in the queue. */
  const queueRetry = async (eventId: string) => {
    await db.update(pushDeliveries).set({ dueAt: sql`now()` }).where(eq(pushDeliveries.eventId, eventId));
    let sent = false;
    await deliverNextPush(db, async () => {
      sent = true;
      return new Response(null, { status: 503 });
    });
    expect(sent).toBe(true);
    expect(await db.select().from(pushDeliveries).where(eq(pushDeliveries.eventId, eventId))).toMatchObject([{ attempts: 1 }]);
  };
  const later = (conversationId: string, body: object, caller: WebSessionCaller | { token: string } = web) =>
    "cookie" in caller
      ? api.call<LaterResponse>(undefined, "PUT", `/api/inbox/later/${conversationId}`, { body, headers: headersOf(caller) })
      : api.call<LaterResponse>(caller.token, "PUT", `/api/inbox/later/${conversationId}`, { body });
  const bringBack = (conversationId: string) =>
    api.call<LaterResponse>(undefined, "DELETE", `/api/inbox/later/${conversationId}`, { headers: headersOf(web) });
  /** Make this reader's timed choices due, then run the push loop. */
  const comeDue = async () => {
    await db.update(readStates).set({ laterUntil: sql`now() - interval '1 second'` }).where(and(
      eq(readStates.actorId, ws.owner.id), sql`${readStates.laterUntil} < ${SOMEDAY}::timestamptz`,
    ));
    return returnDueLater(db);
  };
  const inbox = async (query = "?include_read=true") => (await api.inbox(ws.owner, query)).body as InboxResponse;
  const entryOf = async (conversationId: string, query?: string) =>
    (await inbox(query)).entries.find((entry) => entry.conversation.id === conversationId);
  const agentSays = async (target: string, content: string) => {
    const sent = await api.send(ws.agent, target, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message!;
  };
  const stateOf = async (conversationId: string) => {
    const [row] = await db.select().from(readStates).where(and(
      eq(readStates.actorId, ws.owner.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId),
    ));
    return row;
  };
  const startedTask = async () => {
    const task = (await api.createTask(ws.owner, { title: "Ship the build", assignee: ws.agent.handle })).body.task;
    const started = await api.updateTask(ws.agent, task.ref, { status: "in_progress" });
    expect(started.status).toBe(200);
    return started.body.task;
  };
  /** A Task the agent has, waiting on the owner's approval. */
  const askedTask = async () => {
    const task = await startedTask();
    const asked = await api.updateTask(ws.agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "Ship it?" });
    expect(asked.status).toBe(200);
    return asked.body.task;
  };
  return { db, ws, api, web, deliver, later, bringBack, comeDue, inbox, entryOf, agentSays, stateOf, startedTask, askedTask, queueRetry };
}

it("cancels a retry after a 503 before Bring back, leaving other conversations alone", async () => {
  const { ws, askedTask, queueRetry, agentSays, later, bringBack, deliver } = await fixture();
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  await queueRetry(task.waiting_event_id!);
  const unrelated = await agentSays(`@${ws.owner.handle}`, "A different conversation");
  expect((await later(room, { for: "someday", waiting_event_id: task.waiting_event_id })).status).toBe(200);
  expect((await bringBack(room)).status).toBe(200);
  expect((await deliver()).map((push) => push.open)).toEqual([
    { kind: "message", conversation: unrelated.conversation_id, seq: unrelated.conv_seq },
  ]);
});

it("cancels a mention retry after a 503 so it cannot ring for a newer mention when the question is withdrawn", async () => {
  const { ws, api, startedTask, queueRetry, agentSays, later, deliver, inbox, entryOf } = await fixture();
  const task = await startedTask();
  const room = task.workroom_conversation_id;
  const first = await agentSays(task.ref, `@${ws.owner.handle} can you take a look?`);
  await queueRetry(first.id);
  const asked = await api.updateTask(ws.agent, task.ref, {
    status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "Ship it?",
  });
  expect(asked.status).toBe(200);
  expect((await later(room, { for: "someday", waiting_event_id: asked.body.task.waiting_event_id })).status).toBe(200);
  const latest = await agentSays(task.ref, `@${ws.owner.handle} this is the latest build`);
  expect(inboxAttentionCount(await inbox())).toBe(0);
  expect((await api.updateTask(ws.agent, task.ref, { status: "in_progress" })).status).toBe(200);
  expect((await entryOf(room))?.needs_me_message?.seq).toBe(latest.conv_seq);
  expect(inboxAttentionCount(await inbox())).toBe(1);
  expect(await deliver()).toEqual([]);
});

it("accepts whole hours, days and weeks up to 365 days and refuses malformed and oversized durations", async () => {
  const { ws, later, agentSays, deliver } = await fixture();
  const message = await agentSays(`@${ws.owner.handle}`, "Choose a time.");
  const putOff = (value: unknown) => later(message.conversation_id, { for: value, seq: message.conv_seq });
  for (const value of ["2.5h", "-1w", "01d", "2h3d", "1m", "2h\n", "2 H", "1e2h", "8761h", "366d", "53w", "999999999999999999h", 2, null]) {
    expect((await putOff(value)).status, String(value)).toBe(400);
  }
  for (const [value, hours] of [["2h", 2], ["3d", 72], ["2w", 336], ["8760h", 8760], ["365d", 8760], ["52w", 8736]] as const) {
    const before = Date.now();
    const response = await putOff(value);
    expect(response.status, value).toBe(200);
    const start = Date.parse(response.body.later_until!) - hours * 3_600_000;
    expect(start).toBeGreaterThanOrEqual(before - 1_000);
    expect(start).toBeLessThanOrEqual(Date.now() + 1_000);
  }
  expect(await deliver()).toEqual([]);
});

it("replaces a timed reminder on both devices with Someday and releases an unread mention when the question is withdrawn", async () => {
  const { db, ws, api, later, bringBack, askedTask, stateOf, agentSays, inbox, entryOf, deliver } = await fixture(2);
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  const waiting_event_id = task.waiting_event_id;
  expect(await db.select().from(pushDeliveries)).toHaveLength(2);
  expect((await later(room, { for: "3h", waiting_event_id })).status).toBe(200);
  // The original reminder is due by the next pass, but a second web session replaces it before that pass.
  await db.update(readStates).set({ laterUntil: sql`now() - interval '1 second'` }).where(and(
    eq(readStates.actorId, ws.owner.id), eq(readStates.targetId, room),
  ));
  const set = await later(room, { for: "someday", waiting_event_id }, await api.webLogin(ws.owner));
  expect(set.body).toEqual({ conversation_id: room, later_until: SOMEDAY });
  expect(await returnDueLater(db)).toEqual([]);
  expect((await entryOf(room))?.later_until).toBe(SOMEDAY);
  expect((await api.task(ws.agent, task.ref)).body.task.waiting_later_until).toBe(SOMEDAY);
  const block = await composeTaskBlock(db, ws.agent, room);
  expect(block?.text).toContain("chose Someday with no reminder");
  expect(block?.text).not.toContain("9999-01-01");
  expect(inboxAttentionCount(await inbox())).toBe(0);
  expect((await bringBack(room)).body.later_until).toBeNull();
  expect(inboxAttentionCount(await inbox())).toBe(1);
  expect((await later(room, { for: "someday", waiting_event_id })).status).toBe(200);
  await agentSays(task.ref, `@${ws.owner.handle} while you decide`);
  expect((await stateOf(room))?.laterUntil?.toISOString()).toBe(SOMEDAY);
  expect(inboxAttentionCount(await inbox())).toBe(0);
  expect((await api.updateTask(ws.agent, task.ref, { status: "in_progress" })).status).toBe(200);
  expect(await stateOf(room)).toMatchObject({ laterUntil: null, laterSeq: null });
  expect((await entryOf(room))?.needs_me).toBe(true);
  expect(inboxAttentionCount(await inbox())).toBe(1);
  expect(await deliver()).toEqual([]);
});

it("brings a new question back without a device and refuses a stale choice", async () => {
  const { ws, api, later, askedTask, stateOf, inbox } = await fixture(0);
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  const seen = { waiting_event_id: task.waiting_event_id };
  expect((await later(room, { ...seen, for: "someday" })).status).toBe(200);
  const again = await api.updateTask(ws.agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: ws.owner.handle, waiting_note: "Which build?" });
  expect(again.status).toBe(200);
  expect((await stateOf(room))?.laterUntil).toBeNull();
  for (const value of ["someday", "2w"]) expect((await later(room, { ...seen, for: value })).status).toBe(400);
  expect(inboxAttentionCount(await inbox())).toBe(1);
});

it("puts off an approval, keeps the Task waiting, and brings it back with one push", async () => {
  const { db, ws, api, deliver, later, comeDue, inbox, entryOf, askedTask } = await fixture();
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  expect((await inbox()).board?.needs_me).toBe(1);

  // Only the person, from the web app: not an agent, not their API token. A stale card is refused.
  expect((await later(room, { for: "1h", waiting_event_id: task.waiting_event_id }, ws.agent)).status).toBe(403);
  expect((await later(room, { for: "1h", waiting_event_id: task.waiting_event_id }, ws.owner)).status).toBe(403);
  expect((await later(room, { for: "0h", waiting_event_id: task.waiting_event_id })).status).toBe(400);
  expect((await later(room, { for: "1h", waiting_event_id: crypto.randomUUID() })).status).toBe(400);

  const set = await later(room, { for: "1h", waiting_event_id: task.waiting_event_id });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  const until = Date.parse(set.body.later_until!);
  expect(until - Date.now()).toBeGreaterThan(3_500_000);
  // The push queued for the question is dropped: it would ring while it is put off.
  expect(await db.select().from(pushDeliveries)).toHaveLength(0);

  const view = await inbox();
  expect(view.board?.needs_me).toBe(0);
  expect(view.entries.find((entry) => entry.conversation.id === room)?.later_until).toBe(set.body.later_until);
  // The agent sees the Task still waiting, and until when it is put off.
  const seen = (await api.task(ws.agent, task.ref)).body.task;
  expect([seen.status, seen.waiting_later_until]).toEqual(["waiting", set.body.later_until]);

  // It comes due: back in the counts, and one push as for a new question.
  await comeDue();
  expect((await inbox()).board?.needs_me).toBe(1);
  expect((await entryOf(room))?.later_until).toBeUndefined();
  expect((await api.task(ws.agent, task.ref)).body.task.waiting_later_until).toBeNull();
  const pushes = await deliver();
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toMatchObject({ ref: task.ref, title: `@${ws.agent.handle} requests approval · ${task.ref}` });

  // Answered while put off: it comes due and rings nothing.
  expect((await later(room, { for: "1d", waiting_event_id: task.waiting_event_id })).status).toBe(200);
  expect((await api.decideTask(ws.owner, task.ref, "approve", {})).status).toBe(200);
  await comeDue();
  expect(await deliver()).toHaveLength(0);
});

it("a mention in the Task that waits on them neither rings nor brings the approval back; a new question does (T-1186)", async () => {
  const { db, ws, api, deliver, later, comeDue, inbox, agentSays, stateOf, askedTask } = await fixture();
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  expect((await later(room, { for: "1d", waiting_event_id: task.waiting_event_id })).status).toBe(200);
  await deliver();

  // The approval rang already: a mention of them in the same Task is part of it, and stays put off with it.
  await agentSays(task.ref, `@${ws.owner.handle} one more thing before you approve`);
  expect((await stateOf(room))?.laterUntil).not.toBeNull();
  expect(await deliver()).toHaveLength(0);
  expect((await inbox()).board?.needs_me).toBe(0);

  // Asked anew, it comes back at once and rings for the new question, and its old time rings nothing.
  const again = await api.updateTask(ws.agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "Ship it now?" });
  expect(again.status).toBe(200);
  expect((await stateOf(room))?.laterUntil).toBeNull();
  expect((await deliver()).map((push) => push.ref)).toEqual([task.ref]);
  expect((await inbox()).board?.needs_me).toBe(1);
  expect(await comeDue()).toHaveLength(0);
  expect(await deliver()).toHaveLength(0);
  expect(await db.select().from(pushDeliveries)).toHaveLength(0);
});

it("puts off a request in a message, read or not, and rings for it once when due while it still waits (T-1186)", async () => {
  const { db, ws, api, deliver, later, comeDue, inbox, agentSays } = await fixture();
  const admin = await adminIn(db, ws);
  const topic = await agentSays(`#${ws.channelName}`, "About the reviewer agent.");
  const thread = `#${ws.channelName}:${topic.conv_seq}`;
  const ask = async (runtime: string) => {
    const asked = await api.call<AskOwnerResponse>(admin.token, "POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
      body: { action: { kind: "create_agent", runtime, runner: `laptop-${ws.owner.handle}`, handle: `keel-${ws.owner.handle}` } },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    return asked.body.message;
  };
  const request = await ask("claude");
  await deliver();
  // Read, it still waits: it can be put off by what the card showed, and is then out of the count.
  expect((await api.markRead(ws.owner, thread, { up_to_seq: request.conv_seq })).status).toBe(200);
  expect((await later(request.conversation_id, { for: "1h", seq: request.conv_seq - 1 })).status).toBe(400);
  expect((await later(request.conversation_id, { for: "1h", seq: request.conv_seq })).status).toBe(200);
  expect(inboxAttentionCount(await inbox(""))).toBe(0);
  expect((await inbox("")).requests?.[0]?.later_until).toBeDefined();

  await comeDue();
  const pushes = await deliver();
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toMatchObject({ title: `@${admin.handle} requests approval · ${thread}`, open: { kind: "message", seq: request.conv_seq } });
  expect(inboxAttentionCount(await inbox(""))).toBe(1);

  // Asked again while put off, the old one rings nothing when due: the new one rang for itself and brought it back.
  expect((await later(request.conversation_id, { for: "1h", seq: request.conv_seq })).status).toBe(200);
  const newer = await ask("codex");
  expect((await deliver()).map((push) => push.open)).toEqual([{ kind: "message", conversation: newer.conversation_id, seq: newer.conv_seq }]);
  expect((await later(request.conversation_id, { for: "1h", seq: newer.conv_seq })).status).toBe(200);
  // Decided while put off: nothing rings when due.
  expect((await api.call(ws.owner.token, "POST", `/api/messages/${newer.id}/decline`, { body: {} })).status).toBe(200);
  await comeDue();
  expect(await deliver()).toHaveLength(0);
  expect(inboxAttentionCount(await inbox(""))).toBe(0);
});

it("keeps read approvals in Someday through the first decision and releases the conversation on the last", async () => {
  const { db, ws, api, later, inbox, agentSays, stateOf, deliver } = await fixture();
  const topic = await agentSays(`#${ws.channelName}`, "Two requests");
  const thread = `#${ws.channelName}:${topic.conv_seq}`;
  const ask = async () => {
    const admin = await adminIn(db, ws);
    await api.read(admin, thread);
    const asked = await api.call<AskOwnerResponse>(admin.token, "POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
      body: { action: { kind: "create_agent", runtime: "claude", runner: `laptop-${ws.owner.handle}`, handle: `keel-${admin.handle}` } },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    return asked.body.message;
  };
  const first = await ask();
  const room = first.conversation_id;
  const putOff = (seq: number) => later(room, { for: "someday", seq });
  expect((await putOff(first.conv_seq)).status).toBe(200);
  const second = await ask();
  expect((await stateOf(room))?.laterUntil).toBeNull();
  expect((await putOff(first.conv_seq)).status).toBe(400);
  expect((await putOff(second.conv_seq)).status).toBe(200);
  await api.markRead(ws.owner, thread, { up_to_seq: second.conv_seq });
  expect((await inbox("")).requests?.map((item) => item.later_until)).toEqual([SOMEDAY, SOMEDAY]);
  expect(await deliver()).toEqual([]);
  const mention = await agentSays(thread, `@${ws.owner.handle} please check`);
  expect((await stateOf(room))?.laterUntil).toBeNull();
  expect((await putOff(second.conv_seq)).status).toBe(400);
  expect((await putOff(mention.conv_seq)).status).toBe(200);
  const decline = (id: string) => api.call(ws.owner.token, "POST", `/api/messages/${id}/decline`, { body: {} });
  expect((await decline(first.id)).status).toBe(200);
  expect((await inbox("")).requests?.map((item) => item.later_until)).toEqual([SOMEDAY]);
  expect((await decline(second.id)).status).toBe(200);
  expect(await stateOf(room)).toMatchObject({ laterUntil: null, laterSeq: null });
  expect(inboxAttentionCount(await inbox(""))).toBe(1);
  expect(await deliver()).toEqual([]);
});

it("puts off a direct message as seen, and brings it back with a push when due", async () => {
  const { db, ws, deliver, later, comeDue, inbox, entryOf, agentSays, stateOf } = await fixture();
  const first = await agentSays(`@${ws.owner.handle}`, "Can you check the invoice?");
  const dm = first.conversation_id;
  await db.delete(readStates).where(and(eq(readStates.actorId, ws.owner.id), eq(readStates.targetId, dm)));
  const second = await agentSays(`@${ws.owner.handle}`, "The one from Friday.");
  // The card showed the first message only: the second is newer and is not hidden by it.
  expect((await later(dm, { for: "someday", seq: second.conv_seq })).status).toBe(400);
  expect((await later(dm, { for: "1h", seq: first.conv_seq })).status).toBe(400);
  expect((await later(dm, { for: "1h", seq: second.conv_seq })).status).toBe(200);

  // A direct message with no read state gets one that reads as none did: nothing read, not pinned.
  const state = await stateOf(dm);
  expect([state?.lastReadSeq, state?.pinnedAt, state?.following]).toEqual([0, null, true]);
  const entry = await entryOf(dm, "");
  expect([entry?.unread, entry?.needs_me, entry?.later_until !== undefined]).toEqual([2, true, true]);
  expect(await db.select().from(pushDeliveries)).toHaveLength(0);

  await comeDue();
  expect((await entryOf(dm, ""))?.later_until).toBeUndefined();
  const pushes = await deliver();
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toMatchObject({ title: `@${ws.agent.handle} · DM`, body: "The one from Friday." });
  expect((await inbox("")).entries.length).toBeGreaterThan(0);
});

it("drops a waiting push when put off, and bringing it back rings nothing", async () => {
  const { db, ws, deliver, later, bringBack, entryOf, agentSays } = await fixture();
  const mention = await agentSays(`#${ws.channelName}`, `@${ws.owner.handle} please look at the logs`);
  expect(await db.select().from(pushDeliveries)).toHaveLength(1);
  expect((await later(ws.channelId, { for: "1w", seq: mention.conv_seq })).status).toBe(200);
  expect(await db.select().from(pushDeliveries)).toHaveLength(0);
  const back = await bringBack(ws.channelId);
  expect(back.body).toEqual({ conversation_id: ws.channelId, later_until: null });
  expect((await entryOf(ws.channelId, ""))?.later_until).toBeUndefined();
  expect(await deliver()).toHaveLength(0);
  // Nothing waits on them there once it is read.
  await db.update(readStates).set({ lastReadSeq: mention.conv_seq }).where(and(eq(readStates.actorId, ws.owner.id), eq(readStates.targetId, ws.channelId)));
  expect((await later(ws.channelId, { for: "1h", seq: mention.conv_seq })).status).toBe(400);
});

it("leaves a thread it does not follow as it was: read, followed and pinned unchanged", async () => {
  const { db, ws, later, stateOf, entryOf, agentSays } = await fixture();
  const root = await agentSays(`#${ws.channelName}`, "Release notes draft");
  const reply = await agentSays(`#${ws.channelName}:${root.conv_seq}`, "First reply");
  const [thread] = await db.select({ id: messages.conversationId }).from(messages).where(eq(messages.id, reply.id));
  await db.insert(readStates).values({ actorId: ws.owner.id, targetKind: "conv", targetId: thread!.id, lastReadSeq: reply.conv_seq, following: false })
    .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: { lastReadSeq: reply.conv_seq, following: false } });
  const mention = await agentSays(`#${ws.channelName}:${root.conv_seq}`, `@${ws.owner.handle} does this read right?`);
  // A mention there would make them follow; they stopped following it since, and it still mentions them.
  await db.update(readStates).set({ following: false }).where(and(eq(readStates.actorId, ws.owner.id), eq(readStates.targetId, thread!.id)));
  expect((await entryOf(thread!.id, ""))?.needs_me).toBe(true);
  const before = await stateOf(thread!.id);
  expect(before?.following).toBe(false);
  expect((await later(thread!.id, { for: "1h", seq: mention.conv_seq })).status).toBe(200);
  const after = await stateOf(thread!.id);
  expect([after?.lastReadSeq, after?.following, after?.pinnedAt, after?.sidebarPosition])
    .toEqual([before?.lastReadSeq, before?.following, before?.pinnedAt, before?.sidebarPosition]);
  expect((await entryOf(thread!.id, ""))?.later_until).toBeDefined();

  // Someone else's conversation the person cannot see is not found.
  const hidden = await db.transaction((tx) => createConversation(tx, { kind: "private" }, [ws.agent.id]));
  expect((await later(hidden.id, { for: "1h" })).status).toBe(404);
});
