import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { inboxAttention, INBOX_NEEDING_OVERFLOW_LIMIT, INBOX_UNREAD_LIMIT, SESSION_KEY_HEADER, SOMEDAY, type AskOwnerResponse, type InboxNeeds, type TaskDto, type TasksResponse } from "@pier/shared/protocol";

import { follow } from "../conversations/readState.ts";
import type { Database, DbTx } from "../db/client.ts";
import { conversationMembers, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, insertTask, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";

let database: Database;
let api: ApiClient;
let ws: Workspace;
let owner: TestActor;
let agent: TestActor;
let web: WebSessionCaller;
let channel: string;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  ws = await inTx(seedWorkspace);
  ({ owner, agent } = ws);
  channel = `#${ws.channelName}`;
  web = await api.webLogin(owner);
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const headers = () => ({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", cookie: web.cookie, [SESSION_KEY_HEADER]: web.sessionKey });
const later = (conversationId: string, body: object) => api.call(undefined, "PUT", `/api/inbox/later/${conversationId}`, { body, headers: headers() });

const say = async (from: TestActor, target: string, content: string) => {
  const sent = await api.send(from, target, { content, force: true });
  expect(sent.status, JSON.stringify(sent.error)).toBe(201);
  return sent.body.message;
};
const change = async (caller: TestActor, ref: string, body: object): Promise<TaskDto> => {
  const changed = await api.updateTask(caller, ref, body);
  expect(changed.status, JSON.stringify(changed.error)).toBe(200);
  return changed.body.task;
};
/** A Task of the agent's that asks the owner something. */
const asking = async (body: object = { waiting_on: "approval", waiting_note: "Merge #81?" }): Promise<TaskDto> => {
  const { task } = (await api.createTask(owner, { title: "Ship it", home: channel, assignee: agent.handle })).body;
  await change(agent, task.ref, { status: "in_progress" });
  return change(agent, task.ref, { status: "waiting", waiting_for: owner.handle, ...body });
};

const byId = <T extends { readonly conversation: { readonly id: string } }>(entries: readonly T[]) => entries.toSorted((a, b) => a.conversation.id.localeCompare(b.conversation.id));

/**
 * What waits on the reader by the light read, once it was held against what a page works out of the full reads: the
 * count, the conversations with what needs them there, the requests, and each thing a Task asks them.
 */
async function needs(reader: TestActor = owner): Promise<InboxNeeds> {
  const [light, full, waiting] = [
    await api.call<InboxNeeds>(reader.token, "GET", "/api/inbox?needs_me=true"),
    (await api.inbox(reader)).body,
    (await api.call<TasksResponse>(reader.token, "GET", "/api/tasks?waiting_for=me&limit=200")).body,
  ];
  expect(light.status, JSON.stringify(light.error)).toBe(200);
  const { body } = light;
  expect(body.attention).toEqual(inboxAttention(full));
  expect(inboxAttention(body)).toEqual(body.attention);
  expect(body.requests).toEqual(full.requests);
  const listed = full.entries
    .filter((entry) => entry.needs_me === true)
    .map(({ topic: _topic, last_message: _last, task_reports: _reports, ...entry }) => entry);
  expect(byId(body.entries)).toEqual(byId(listed));
  expect(body.asks).toEqual(
    waiting.tasks.flatMap((task) =>
      (task.asks ?? []).filter((ask) => ask.waiting_for === reader.handle).map((ask) => ({
        task_id: task.id,
        workroom_conversation_id: task.workroom_conversation_id,
        waiting_event_id: ask.waiting_event_id,
        waiting_since: ask.waiting_since,
        ...(ask.waiting_later_until == null ? {} : { later_until: ask.waiting_later_until }),
      })),
    ),
  );
  return body;
}

const refused = async (caller: TestActor, query: string) => (await api.call(caller.token, "GET", `/api/inbox?${query}`)).error?.code;

describe("GET /api/inbox?needs_me=true", () => {
  it("has nothing of what is new and needs nobody", async () => {
    await say(agent, channel, "Good morning.");
    const { task } = (await api.createTask(owner, { title: "Build", home: channel, assignee: agent.handle })).body;
    await say(agent, task.ref, "Step 1 done.");
    expect((await api.inbox(owner)).body.entries.length).toBeGreaterThan(0);
    expect(await needs()).toEqual({ entries: [], requests: [], asks: [], attention: { count: 0, capped: false } });
  });

  it("has a direct message and a mention, in a channel, a thread or a workroom, until they are read", async () => {
    const topic = await say(owner, channel, "Who sails?");
    const { task } = (await api.createTask(owner, { title: "Build", home: channel, assignee: agent.handle })).body;
    const dm = await say(agent, `@${owner.handle}`, "Still here?");
    await say(agent, channel, `@${owner.handle} have a look`);
    await say(agent, `${channel}:${topic.conv_seq}`, `@${owner.handle} I do`);
    await say(agent, task.ref, `@${owner.handle} which port?`);
    const { attention, entries } = await needs();
    expect([attention, entries.length]).toEqual([{ count: 4, capped: false }, 4]);

    expect((await later(dm.conversation_id, { for: "1h", seq: dm.conv_seq })).status).toBe(200);
    expect((await needs()).attention.count).toBe(3);
    await change(owner, task.ref, { status: "canceled", result: "Enough." });
    expect((await needs()).attention.count).toBe(2);
    for (const target of [channel, `${channel}:${topic.conv_seq}`]) {
      // oxlint-disable-next-line no-await-in-loop -- One after another.
      expect((await api.markRead(owner, target, { up_to_seq: 99 })).status).toBeLessThan(500);
    }
    expect((await needs()).attention.count).toBeLessThanOrEqual(2);
  });

  it("has each question of a Task that asks several on its own, less those to others, and one mention beside them adds nothing", async () => {
    const colleague = await inTx(async (tx) => {
      const made = await createActor(tx, "human", { role: "member" });
      await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
      return made;
    });
    const first = await asking();
    const beside = (whom: TestActor, note: string) => change(agent, first.ref, { waiting_on: "answer", waiting_for: whom.handle, waiting_note: note, waiting_also: true });
    await beside(owner, "Which port?");
    await beside(colleague, "Which schema?");
    await say(agent, first.ref, `@${owner.handle} both are green.`);

    const { attention, asks, entries } = await needs();
    expect([attention.count, asks.length]).toEqual([2, 2]);
    expect(asks.map((ask) => ask.waiting_event_id)).toContain(first.waiting_event_id);
    // The chime tells the mention is of a Task that asks them by its workroom.
    expect(entries.map((entry) => entry.conversation.id)).toEqual([first.workroom_conversation_id]);
    expect(asks.every((ask) => ask.workroom_conversation_id === first.workroom_conversation_id)).toBe(true);
    expect((await needs(colleague)).asks).toHaveLength(1);

    // Put off by the newest they were shown, both are.
    expect((await later(first.workroom_conversation_id, { for: "someday", waiting_event_id: asks.at(-1)?.waiting_event_id, seq: 99 })).status).toBe(200);
    const off = await needs();
    expect([off.attention.count, off.asks.map((ask) => ask.later_until)]).toEqual([0, [SOMEDAY, SOMEDAY]]);
  });

  it("tells one question from another that took its place, though as many wait", async () => {
    const task = await asking();
    const before = await needs();
    await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "Merge #82 instead?" });
    const then = await needs();
    expect([before.attention.count, then.attention.count]).toEqual([1, 1]);
    expect(then.asks[0]?.waiting_event_id).not.toBe(before.asks[0]?.waiting_event_id);
  });

  it("has a Task that waits since before the event that asked was kept, for whom it asks and nobody else", async () => {
    const colleague = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const task = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
    await inTx(async (tx) => {
      await tx.delete(obligations).where(eq(obligations.causeId, task.waiting_event_id!));
      await tx.update(tasks).set({ waitingEventId: null }).where(eq(tasks.id, task.id));
    });
    const { attention, asks } = await needs();
    expect([attention.count, asks]).toEqual([1, [{ task_id: task.id, workroom_conversation_id: task.workroom_conversation_id, waiting_event_id: null, waiting_since: null }]]);
    expect(await needs(colleague)).toMatchObject({ asks: [], attention: { count: 0 } });
  });

  it("has a request in a message, read or not, beside a mention in the same conversation", async () => {
    const admin = await inTx(async (tx) => {
      const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: ws.runnerId, runtime: "claude" });
      await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
      return made;
    });
    const asked = await api.call<AskOwnerResponse>(admin.token, "POST", `/api/conversations/${encodeURIComponent(`@${owner.handle}`)}/requests`, { body: { action: { kind: "create_agent", handle: `deckhand-${owner.handle}`, runtime: "claude", runner: `laptop-${owner.handle}` }, reason: "To tidy up." } });
    expect(asked.status, JSON.stringify(asked.error)).toBe(201);
    expect((await needs()).attention.count).toBe(1);
    await say(admin, `@${owner.handle}`, "It takes a minute.");
    expect((await needs()).attention.count).toBe(2);
    expect((await api.markRead(owner, `@${admin.handle}`, { up_to_seq: 99 })).status).toBeLessThan(500);
    expect((await needs()).requests).toHaveLength(1);
  });

  it("has a Doc with a comment for them while they follow it, and nothing of an archived channel", async () => {
    const { doc } = (await api.createDoc(owner, { title: "Plan", home: channel, content: "Step 1." })).body;
    await api.comment(agent, doc.ref, { quote: "Step 1.", body: `@${owner.handle} when?` });
    expect((await needs()).attention.count).toBe(1);
    await database.db.update(readStates).set({ following: false }).where(eq(readStates.targetId, doc.conversation_id));
    expect((await needs()).attention.count).toBe(0);

    await say(agent, channel, `@${owner.handle} last words`);
    expect((await needs()).attention.count).toBe(1);
    expect((await api.archiveChannel(owner, ws.channelId)).status).toBe(200);
    expect((await needs()).attention.count).toBe(0);
  });

  describe("past what the full list holds", () => {
    /** Private channels of the owner's with one unread message each, the first of them the oldest; with a mention, one that needs them. */
    const rooms = (count: number, mention: boolean, pinned = false) =>
      inTx(async (tx) => {
        const made: string[] = [];
        for (let index = 0; index < count; index += 1) {
          // oxlint-disable-next-line no-await-in-loop -- One transaction runs its statements in turn.
          made.push((await createConversation(tx, { kind: "private", lastSeq: 1, lastChatSeq: 1, lastChatAt: new Date(at++) }, [owner.id, agent.id])).id);
        }
        const said = made.map((conversationId) => ({ id: randomUUID(), conversationId, convSeq: 1, senderId: agent.id, kind: "chat" as const, content: "Ahoy", mentions: mention ? [owner.id] : [] }));
        await tx.insert(messages).values(said);
        if (mention) {
          await tx.insert(obligations).values(said.map(({ id, conversationId }) => ({ debtorId: owner.id, conversationId, causeId: id, causeSeq: 1, kind: "turn" as const, reason: "mention" as const, depth: 0 })));
        }
        await follow(tx, [owner.id], made[0]!);
        if (pinned) {
          for (const targetId of made) {
            // oxlint-disable-next-line no-await-in-loop -- As above.
            await tx.insert(readStates).values({ actorId: owner.id, targetKind: "conv", targetId, following: true, pinnedAt: new Date() }).onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: { pinnedAt: new Date() } });
          }
        }
        return made;
      });
    let at = Date.now();

    it("counts one that needs them under all that is newer, pinned or not, and a Task there too", async () => {
      const oldest = await rooms(2, true);
      await rooms(1, true, true);
      const { workroomId } = await inTx((tx) => insertTask(tx, owner.id));
      await inTx((tx) => follow(tx, [owner.id], workroomId));
      await rooms(INBOX_UNREAD_LIMIT, false);
      const { attention, entries } = await needs();
      expect(attention).toEqual({ count: 3, capped: false });
      expect(entries.map((entry) => entry.conversation.id)).toEqual(expect.arrayContaining(oldest));
    });

    it("counts all of them, where the full list says there are at least so many", async () => {
      const count = INBOX_NEEDING_OVERFLOW_LIMIT + 5;
      await rooms(count, true);
      await rooms(INBOX_UNREAD_LIMIT, false);
      expect(inboxAttention((await api.inbox(owner)).body)).toEqual({ count: INBOX_NEEDING_OVERFLOW_LIMIT, capped: true });
      const { body } = await api.call<InboxNeeds>(owner.token, "GET", "/api/inbox?needs_me=true");
      expect([body.attention, body.entries.length]).toEqual([{ count, capped: false }, count]);
    });

    it("says there are more than 99 things one Task asks, as the full list does", async () => {
      const task = await asking();
      const copies = await inTx(async (tx) => {
        const [event] = await tx.select().from(messages).where(eq(messages.id, task.waiting_event_id!));
        const [owed] = await tx.select().from(obligations).where(eq(obligations.causeId, task.waiting_event_id!));
        const made = Array.from({ length: 99 }, (_, nth) => ({ ...event!, id: randomUUID(), convSeq: event!.convSeq + nth + 1 }));
        await tx.insert(messages).values(made);
        await tx.insert(obligations).values(made.map(({ id, convSeq }) => ({ ...owed!, id: undefined, causeId: id, causeSeq: convSeq })));
        return made.map(({ id }) => id);
      });
      expect((await needs()).attention).toEqual({ count: 99, capped: true });
      await database.db.update(obligations).set({ settledAt: new Date(), settledHow: "answered" }).where(inArray(obligations.causeId, copies));
      expect((await needs()).attention).toEqual({ count: 1, capped: false });
    });
  });

  it("is for a person, and takes nothing else beside", async () => {
    expect(await refused(agent, "needs_me=true")).toBe("INVALID_REQUEST");
    expect(await refused(owner, "needs_me=true&include_read=true")).toBe("INVALID_REQUEST");
    expect(await refused(owner, "needs_me=true&kind=dm")).toBe("INVALID_REQUEST");
    expect(await refused(owner, "needs_me=false")).toBe("INVALID_REQUEST");
  });
});
