import { and, eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { inboxAttentionCount, type AskOwnerResponse, type MessageDto, type PierPush, type RequestDecisionResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, conversations, pushDeliveries, readStates } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, untilABackendWaitsForLock, type RealPgDatabase } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { findNeeds } from "../runs/wake.ts";

let server: RealPgDatabase;
beforeAll(async () => {
  server = await createRealPgDatabase();
});
afterAll(async () => {
  await server?.drop();
});

/** Handles of agents to make, new in each fixture: they share one database. */
let round = 0;
const n = (base: string): string => `${base}-${round}`;

/** The owner, an admin agent and a member agent in a channel, and a message of the owner's to ask under. */
async function fixture() {
  round += 1;
  const { db } = server.connect({ maxConnections: 6 });
  const ws = await db.transaction(seedWorkspace);
  const admin = await db.transaction(async (tx) => {
    const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: ws.runnerId, runtime: "claude" });
    await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
    return made;
  });
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const channel = `#${ws.channelName}`;
  const topic = await api.send(ws.owner, channel, { content: "Could we have a reviewer agent?" });
  const thread = `${channel}:${topic.body.message!.conv_seq}`;
  const ask = (target: string, action: Record<string, unknown>, reason?: string, who = admin) =>
    api.call<AskOwnerResponse>(who.token, "POST", `/api/conversations/${encodeURIComponent(target)}/requests`, {
      body: { action: { kind: "create_agent", runtime: "claude", runner: `laptop-${ws.owner.handle}`, ...action, handle: n(String(action.handle)) }, ...(reason === undefined ? {} : { reason }) },
    });
  const decide = (id: string, verb: "approve" | "decline", body: unknown = {}, who: { readonly token: string } = ws.owner) =>
    api.call<RequestDecisionResponse>(who.token, "POST", `/api/messages/${id}/${verb}`, { body });
  const requests = async () => (await api.inbox(ws.owner)).body.requests ?? [];
  const messageIn = async (target: string, id: string): Promise<MessageDto | undefined> => {
    const page = await api.read(ws.owner, target, "?limit=200");
    return page.body.messages.find((message) => message.id === id);
  };
  return { db, ws, admin, api, channel, thread, ask, decide, requests, messageIn };
}

const agentNamed = async (db: DbPool, handle: string) => (await db.select({ id: actors.id }).from(actors).where(eq(actors.handle, handle)))[0];

describe("asking the owner in a message", () => {
  it("asks in a thread with every value, lists it for the owner, and makes the agent once approved, said under it", async () => {
    const { db, ws, admin, thread, ask, decide, requests, messageIn } = await fixture();
    const asked = await ask(thread, { handle: "keel" }, "the owner asked for one");
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const request = asked.body.message;
    expect(request.kind).toBe("chat");
    expect(request.sender_handle).toBe(admin.handle);
    expect(request.content).toMatch(new RegExp(`^Create agent @${n("keel")}:\\n- runtime: claude`));
    expect(request.content).toContain("Why: the owner asked for one");
    expect(request.mentions).toEqual([ws.owner.id]);
    expect(request.request).toMatchObject({ kind: "create_agent", state: "open", options: [{ text: `Create @${n("keel")}`, decision: "approved" }, { text: "Don't", decision: "declined" }] });

    const listed = await requests();
    expect(listed.map((each) => each.message.id)).toEqual([request.id]);
    expect(listed[0]).toMatchObject({ target: thread });

    const approved = await decide(request.id, "approve");
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.request.request).toMatchObject({ state: "approved", done: true, decided_by: ws.owner.handle });
    expect(approved.body.decision).toMatchObject({ kind: "event", sender_id: ws.owner.id, mentions: [admin.id], request_decision: { request_id: request.id, decision: "approved", done: true } });
    expect(approved.body.decision.content).toMatch(new RegExp(`^approved @${admin.handle}'s request: Create agent @${n("keel")}\\n\\nDone: created @${n("keel")}`));
    expect(await agentNamed(db, n("keel"))).toBeDefined();
    expect((await messageIn(thread, request.id))?.request?.state).toBe("approved");
    expect(await requests()).toEqual([]);

    // Decided: neither decision can be made again.
    expect((await decide(request.id, "approve")).error?.code).toBe("TASK_CONFLICT");
    expect((await decide(request.id, "decline")).error?.code).toBe("TASK_CONFLICT");
  });

  it("returns the same request when asked again unchanged, replaces it for other values, and refuses another while it waits", async () => {
    const { ws, admin, thread, ask, decide, requests, messageIn, api } = await fixture();
    const first = (await ask(thread, { handle: "keel" }, "why")).body.message;
    const again = await ask(thread, { handle: "keel" }, "why");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ replayed: true, message: { id: first.id } });

    const other = await ask(thread, { handle: "wren" });
    expect(other.status).toBe(409);
    expect(other.error?.message).toContain("Wait for that decision, or ask in another thread.");

    const changed = await ask(thread, { handle: "keel", model: "claude-opus-4-1" }, "why");
    expect(changed.status, JSON.stringify(changed.body)).toBe(201);
    expect((await messageIn(thread, first.id))?.request?.state).toBe("superseded");
    expect((await requests()).map((each) => each.message.id)).toEqual([changed.body.message.id]);
    const stale = await decide(first.id, "approve");
    expect(stale.status).toBe(409);
    expect(stale.error?.message).toContain("has asked again since");

    // Declined, it wakes nothing but its asker, and a new request may follow.
    const declined = await decide(changed.body.message.id, "decline", { note: "not now" });
    expect(declined.status).toBe(200);
    expect(declined.body.decision.content).toContain("(reason: not now)");
    expect(declined.body.request.request).toMatchObject({ state: "declined" });
    expect(declined.body.request.request?.done).toBeUndefined();
    // Asking again goes past the Freshness Gate as a send does: the decision is to be seen first.
    expect((await ask(thread, { handle: "wren" })).error?.code).toBe("UNSEEN_MESSAGES");
    await api.read(admin, thread);
    expect((await ask(thread, { handle: "wren" })).status).toBe(201);
    expect((await api.inbox(ws.owner)).body.requests).toHaveLength(1);
  });

  it("does not make the agent when the asker is no admin any more, and says so", async () => {
    const { db, admin, thread, ask, decide } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    await db.update(actors).set({ role: "member" }).where(eq(actors.id, admin.id));
    const approved = await decide(request.id, "approve");
    expect(approved.status).toBe(200);
    expect(approved.body.decision.content).toContain(`Not done: @${admin.handle} is no admin any more`);
    expect(approved.body.request.request).toMatchObject({ state: "approved", done: false });
    expect(await agentNamed(db, n("keel"))).toBeUndefined();
  });

  it("is asked only by an admin agent, only in a channel's thread or the DM with the owner, and decided only by the owner", async () => {
    const { db, ws, admin, channel, thread, ask, decide, api } = await fixture();
    expect((await ask(thread, { handle: "keel" }, undefined, ws.agent)).status).toBe(403);
    expect((await ask(channel, { handle: "keel" })).status).toBe(400);
    // A DM with another agent, and a thread of the DM with the owner, are no place for it.
    expect((await ask(`@${ws.agent.handle}`, { handle: "keel" })).status).toBe(400);
    const dm = await api.send(admin, `@${ws.owner.handle}`, { content: "A question first.", force: true });
    expect((await ask(`@${ws.owner.handle}:${dm.body.message!.conv_seq}`, { handle: "keel" })).status).toBe(400);
    // In the DM itself it is.
    const inDm = await ask(`@${ws.owner.handle}`, { handle: "keel" });
    expect(inDm.status, JSON.stringify(inDm.body)).toBe(201);

    const request = (await ask(thread, { handle: "wren" })).body.message;
    expect((await decide(request.id, "approve", {}, admin)).status).toBe(403);
    // A Task's asking event is not a request in a message: deciding it here finds nothing.
    const task = await api.createTask(ws.owner, { title: "Ask in a Task", home: channel, assignee: admin.handle });
    await api.updateTask(admin, task.body.task.ref, { status: "in_progress" });
    const waiting = await api.updateTask(admin, task.body.task.ref, { status: "waiting", waiting_on: "approval", waiting_action: { kind: "create_agent", handle: n("lark"), runtime: "claude", runner: `laptop-${ws.owner.handle}` } });
    expect((await decide(waiting.body.task.waiting_event_id!, "approve")).status).toBe(404);
    expect(await agentNamed(db, n("lark"))).toBeUndefined();
  });

  it("refuses a decision once the channel is archived", async () => {
    const { db, ws, thread, ask, decide } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    await db.update(conversations).set({ archivedAt: sql`now()` }).where(eq(conversations.id, ws.channelId));
    const approved = await decide(request.id, "approve");
    expect(approved.error?.code).toBe("CONVERSATION_ARCHIVED");
    expect(await agentNamed(db, n("keel"))).toBeUndefined();
  });

  it("is counted once, read or not, until decided, and plain unread messages beside it are not counted at all (T-1186)", async () => {
    const { ws, channel, thread, ask, decide, requests, api } = await fixture();
    for (let i = 1; i <= 7; i++) await api.send(ws.agent, channel, { content: `Status line ${i}`, force: true });
    const request = (await ask(thread, { handle: "keel" })).body.message;
    const before = (await api.inbox(ws.owner)).body;
    expect(before.entries.find((entry) => entry.conversation.target === channel)?.unread).toBe(7);
    expect(before.threads?.unread).toBe(1);
    // Its own mention of the owner does not make the thread need them as well: it is counted as the request.
    expect(before.entries.find((entry) => entry.conversation.target === thread)?.needs_me).toBe(false);
    expect(inboxAttentionCount(before)).toBe(1);
    await api.markRead(ws.owner, thread, { up_to_seq: request.conv_seq });
    const read = (await api.inbox(ws.owner)).body;
    expect(read.threads?.unread).toBe(0);
    expect(inboxAttentionCount(read)).toBe(1);
    await decide(request.id, "decline");
    expect(await requests()).toEqual([]);
    const decided = (await api.inbox(ws.owner)).body;
    expect(inboxAttentionCount(decided)).toBe(0);
    expect(decided.entries.find((entry) => entry.conversation.target === channel)?.unread).toBe(7);
  });

  it("lists what waits now before what is put off, so a list cut at 100 still counts the one that waits (T-1186)", async () => {
    const { db, ws, channel, ask, api } = await fixture();
    const asked: MessageDto[] = [];
    for (let i = 0; i < 101; i++) {
      const topic = await api.send(ws.owner, channel, { content: `Topic ${i}` });
      const made = await ask(`${channel}:${topic.body.message!.conv_seq}`, { handle: `keel${i}` });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      asked.push(made.body.message);
    }
    // The 100 oldest are put off; the newest waits now.
    for (const request of asked.slice(0, 100)) {
      await db.insert(readStates).values({
        actorId: ws.owner.id, targetKind: "conv", targetId: request.conversation_id, following: true,
        laterUntil: sql`now() + interval '1 hour'`, laterSeq: request.conv_seq,
      }).onConflictDoUpdate({
        target: [readStates.actorId, readStates.targetKind, readStates.targetId],
        set: { laterUntil: sql`now() + interval '1 hour'`, laterSeq: request.conv_seq },
      });
    }
    const inbox = (await api.inbox(ws.owner)).body;
    expect(inbox.requests).toHaveLength(100);
    expect(inbox.requests?.filter((each) => each.later_until === undefined).map((each) => each.message.id)).toEqual([asked[100]!.id]);
    // Still oldest first.
    expect(inbox.requests?.at(-1)?.message.id).toBe(asked[100]!.id);
    expect(inboxAttentionCount(inbox)).toBe(1);
  });

  it("is no longer counted once decided, though the owner never opened its thread", async () => {
    const { ws, thread, ask, decide, api } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    expect(inboxAttentionCount((await api.inbox(ws.owner)).body)).toBe(1);
    await decide(request.id, "approve");
    const after = (await api.inbox(ws.owner)).body;
    expect(after.threads?.unread).toBe(1);
    expect(inboxAttentionCount(after)).toBe(0);
  });
});

describe("the decision wakes the agent that asked", () => {
  it("wakes it in the thread even after it stopped following it, and wakes no other follower", async () => {
    const { db, ws, admin, thread, ask, decide, api } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    // Another agent follows the thread; the asker stops following it.
    await api.send(ws.agent, thread, { content: "I follow this too.", force: true });
    const [threadRow] = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, request.conversation_id));
    await db.update(readStates).set({ following: false }).where(and(eq(readStates.actorId, admin.id), eq(readStates.targetId, threadRow!.id)));
    // Both have read the thread so far.
    await api.read(admin, thread);
    await api.read(ws.agent, thread);
    const decided = await decide(request.id, "approve");
    expect(decided.status).toBe(200);
    const needs = (await findNeeds(db, 4)).filter((need) => need.conversationId === request.conversation_id);
    expect(needs.map((need) => need.agentId)).toEqual([admin.id]);
    expect(needs[0]?.causes.map((cause) => cause.id)).toEqual([decided.body.decision.id]);
  });
});

describe("the request's push", () => {
  it("rings at once and on its own, beside a message push already waiting there, and not once decided or replaced", async () => {
    const { db, ws, admin, thread, ask, decide, api } = await fixture();
    const devices = await signedInDevices(db, ws.owner.id, 1);
    const received: PierPush[] = [];
    const transport: typeof fetch = async (_url, init) => {
      received.push(openRecord(Buffer.from(init!.body as Uint8Array), devices[0]!.curve, devices[0]!.auth));
      return new Response(null, { status: 201 });
    };
    const deliverDue = async () => {
      const before = received.length;
      while (await deliverNextPush(db, transport)) { /* drain what is due */ }
      return received.slice(before);
    };
    // A mention of the owner in the thread waits its minute.
    await api.send(ws.agent, thread, { content: `@${ws.owner.handle} a note first`, force: true });
    expect(await db.select().from(pushDeliveries)).toHaveLength(1);
    await api.read(admin, thread);

    const first = (await ask(thread, { handle: "keel" })).body.message;
    // Replaced before its push is sent, the earlier one does not ring: the newer one does, at once.
    const second = (await ask(thread, { handle: "keel", model: "claude-opus-4-1" })).body.message;
    const pushed = (await deliverDue()).filter((push) => push.title.includes("requests approval"));
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ body: `Create agent @${n("keel")}:`, open: { kind: "message", seq: second.conv_seq } });
    expect(first.conv_seq).toBeLessThan(second.conv_seq);
    // The mention's push still waits its minute.
    expect(await db.select().from(pushDeliveries)).toHaveLength(1);

    // Decided before its push is sent, a request does not ring.
    await decide(second.id, "decline");
    await api.read(admin, thread);
    await db.update(pushDeliveries).set({ dueAt: sql`now() + interval '1 hour'` });
    const third = (await ask(thread, { handle: "wren" })).body.message;
    expect(await db.select().from(pushDeliveries).where(eq(pushDeliveries.eventId, third.id))).toHaveLength(1);
    await db.update(pushDeliveries).set({ dueAt: sql`now() + interval '1 hour'` }).where(eq(pushDeliveries.eventId, third.id));
    await decide(third.id, "decline");
    await db.update(pushDeliveries).set({ dueAt: sql`now()` });
    expect((await deliverDue()).filter((push) => push.title.includes("requests approval"))).toHaveLength(0);
  });
});

describe("deciding beside another decision, or asking again", () => {
  it("lets one of two decisions win, and refuses the other", async () => {
    const { db, thread, ask, decide } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    const [a, b] = await Promise.all([decide(request.id, "approve"), decide(request.id, "decline")]);
    expect([a.status, b.status].toSorted()).toEqual([200, 409]);
    const won = a.status === 200 ? a : b;
    expect(await agentNamed(db, n("keel"))).toEqual(won.body.request.request?.state === "approved" ? expect.anything() : undefined);
  });

  it("waits for a request asked again meanwhile, and then refuses the stale one", async () => {
    const { thread, ask, decide, ws } = await fixture();
    const request = (await ask(thread, { handle: "keel" })).body.message;
    const holder = new pg.Client({ connectionString: server.url });
    const observer = new pg.Client({ connectionString: server.url });
    await holder.connect();
    await observer.connect();
    try {
      // Hold the thread's lock, as asking again does, until the newer request is in.
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`conv:${request.conversation_id}`]);
      const approving = decide(request.id, "approve");
      await untilABackendWaitsForLock(observer, "advisory");
      const [seq] = (await holder.query<{ last_seq: string }>("SELECT last_seq FROM conversations WHERE id = $1", [request.conversation_id])).rows;
      await holder.query(
        `INSERT INTO messages (conversation_id, conv_seq, sender_id, kind, content, metadata, mentions, counts_unread, breaks_freshness)
         VALUES ($1, $2, $3, 'chat', 'Create agent @keel:', $4, ARRAY[$5]::uuid[], true, true)`,
        [request.conversation_id, Number(seq!.last_seq) + 1, request.sender_id, JSON.stringify({ waiting_action: { kind: "create_agent", handle: "keel" }, request_for: ws.owner.id }), ws.owner.id],
      );
      await holder.query("UPDATE conversations SET last_seq = last_seq + 1 WHERE id = $1", [request.conversation_id]);
      await holder.query("COMMIT");
      const approved = await approving;
      expect(approved.status).toBe(409);
      expect(approved.error?.message).toContain("has asked again since");
    } finally {
      await holder.end();
      await observer.end();
    }
  });
});
