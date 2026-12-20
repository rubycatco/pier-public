import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { inboxAttentionCount, SESSION_KEY_HEADER, type AskOwnerResponse, type InboxResponse, type LaterResponse, type PierPush } from "@pier/shared/protocol";
import { createActor, createConversation, createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import type { DbPool } from "../db/client.ts";
import { conversationMembers, messages, pushDeliveries, readStates } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type WebSessionCaller } from "../http/testing.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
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
 * A person signed in on the web with one device, and an agent that asks them things. Each check reads what the inbox,
 * the Task and the device say, which must agree (docs/DESIGN.md §4.7 item 8).
 */
async function fixture() {
  const { db } = server.connect();
  const ws = await db.transaction(seedWorkspace);
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const web = await api.webLogin(ws.owner);
  const [device] = await signedInDevices(db, ws.owner.id, 1);
  const received: PierPush[] = [];
  const transport: typeof fetch = async (_url, init) => {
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
  const later = (conversationId: string, body: object, caller: WebSessionCaller | { token: string } = web) =>
    "cookie" in caller
      ? api.call<LaterResponse>(undefined, "PUT", `/api/inbox/later/${conversationId}`, { body, headers: headersOf(caller) })
      : api.call<LaterResponse>(caller.token, "PUT", `/api/inbox/later/${conversationId}`, { body });
  const bringBack = (conversationId: string) =>
    api.call<LaterResponse>(undefined, "DELETE", `/api/inbox/later/${conversationId}`, { headers: headersOf(web) });
  /** Makes everything put off come due now, and brings it back as the push loop does. */
  const comeDue = async () => {
    await db.update(readStates).set({ laterUntil: sql`now() - interval '1 second'` }).where(sql`${readStates.laterUntil} IS NOT NULL`);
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
  /** A Task the agent has, waiting on the owner's approval. */
  const askedTask = async () => {
    const task = (await api.createTask(ws.owner, { title: "Ship the build", assignee: ws.agent.handle })).body.task;
    expect((await api.updateTask(ws.agent, task.ref, { status: "in_progress" })).status).toBe(200);
    const asked = await api.updateTask(ws.agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: ws.owner.handle, waiting_note: "Ship it?" });
    expect(asked.status).toBe(200);
    return asked.body.task;
  };
  return { db, ws, api, web, deliver, later, bringBack, comeDue, inbox, entryOf, agentSays, stateOf, askedTask };
}

it("puts off an approval, keeps the Task waiting, and brings it back with one push", async () => {
  const { db, ws, api, deliver, later, comeDue, inbox, entryOf, askedTask } = await fixture();
  const task = await askedTask();
  const room = task.workroom_conversation_id;
  expect((await inbox()).board?.needs_me).toBe(1);

  // Only the person, from the web app: not an agent, not their API token. A stale card is refused.
  expect((await later(room, { for: "1h", waiting_event_id: task.waiting_event_id }, ws.agent)).status).toBe(403);
  expect((await later(room, { for: "1h", waiting_event_id: task.waiting_event_id }, ws.owner)).status).toBe(403);
  expect((await later(room, { for: "2h", waiting_event_id: task.waiting_event_id })).status).toBe(400);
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

it("puts off a direct message as seen, and brings it back with a push when due", async () => {
  const { db, ws, deliver, later, comeDue, inbox, entryOf, agentSays, stateOf } = await fixture();
  const first = await agentSays(`@${ws.owner.handle}`, "Can you check the invoice?");
  const dm = first.conversation_id;
  await db.delete(readStates).where(and(eq(readStates.actorId, ws.owner.id), eq(readStates.targetId, dm)));
  const second = await agentSays(`@${ws.owner.handle}`, "The one from Friday.");
  // The card showed the first message only: the second is newer and is not hidden by it.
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
