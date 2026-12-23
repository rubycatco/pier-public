import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { inboxAttentionCount, SESSION_KEY_HEADER, type MessageDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, conversationMembers, messages, obligations, readStates } from "../db/schema.ts";
import { createActor, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { returnDueLater } from "../inbox/later.ts";
import { newestNeedingMessage } from "../inbox/needsMe.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";
import { openAgentRows } from "./owed.ts";
import { settleReadByPeople } from "./readByPeople.ts";

/**
 * What needs a person is what the rows of who owes a response say (T-1254): the inbox, its counts and Web Push read
 * them. Along the cases tibo measured before (T-1254:10): a request read and unfollowed, put off and come back, asked
 * again and declined; a Task's question read and asked anew; a quote in a Doc review; a mention in a Task's workroom as
 * the Task closes and reopens. A person's row is stored with its message, or neither is.
 */
export function describePeople(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;

  beforeAll(async () => {
    ({ database, close } = await open());
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  });
  afterAll(async () => {
    await close();
  });

  const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
  let ws: Workspace;
  let owner: TestActor;
  let agent: TestActor;
  let admin: TestActor;
  let web: WebSessionCaller;
  let channel: string;

  beforeEach(async () => {
    ws = await inTx(seedWorkspace);
    ({ owner, agent } = ws);
    channel = `#${ws.channelName}`;
    admin = await inTx(async (tx) => {
      const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: ws.runnerId, runtime: "claude" });
      await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
      return made;
    });
    web = await api.webLogin(owner);
  });

  const rowOf = (causeId: string) => and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, causeId));
  /** The owner's row for the message: what it is, and how it was settled if it was. */
  const row = async (causeId: string) => {
    const [found] = await database.db
      .select({ kind: obligations.kind, reason: obligations.reason, how: obligations.settledHow })
      .from(obligations)
      .where(rowOf(causeId));
    return found;
  };
  /** What the owner's inbox says waits on them: messages by id, requests by id, Tasks and Docs by number, and the badge. */
  const waiting = async () => {
    const { body } = await api.inbox(owner);
    return {
      messages: body.entries.flatMap((entry) => (entry.needs_me === true ? [`${entry.conversation.target}:${entry.needs_me_message?.seq}`] : [])),
      requests: (body.requests ?? []).map((request) => request.message.id),
      tasks: body.board?.needs_me,
      docs: body.docs?.needs_me,
      badge: inboxAttentionCount(body),
    };
  };
  const nothing = { messages: [], requests: [], tasks: 0, docs: 0, badge: 0 };
  const sent = async (caller: TestActor, target: string, content: string): Promise<MessageDto> => {
    const result = await api.send(caller, target, { content, force: true });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return (result.body as { message: MessageDto }).message;
  };

  describe(`what needs a person, by the rows of who owes a response, ${where}`, () => {
    it("is a direct message and a mention until they are read, and nothing without a row", async () => {
      const dm = await sent(agent, `@${owner.handle}`, "Still here?");
      const mention = await sent(agent, channel, `@${owner.handle} have a look`);
      await sent(agent, channel, "Nobody in particular");
      expect(await row(dm.id)).toEqual({ kind: "turn", reason: "dm", how: null });
      expect(await row(mention.id)).toEqual({ kind: "turn", reason: "mention", how: null });
      expect(await waiting()).toEqual({
        ...nothing,
        messages: expect.arrayContaining([`@${agent.handle}:${dm.conv_seq}`, `${channel}:${mention.conv_seq}`]),
        badge: 2,
      });

      // The row alone says so: without it the same unread mention needs nobody, in the inbox or for a push.
      const human = { id: owner.id, kind: "human" as const };
      expect((await newestNeedingMessage(database.db, human, ws.channelId))?.id).toBe(mention.id);
      await inTx((tx) => tx.delete(obligations).where(rowOf(mention.id)));
      expect(await newestNeedingMessage(database.db, human, ws.channelId)).toBeUndefined();
      expect(await waiting()).toEqual({ ...nothing, messages: [`@${agent.handle}:${dm.conv_seq}`], badge: 1 });

      expect((await api.markRead(owner, `@${agent.handle}`, { up_to_seq: dm.conv_seq })).status).toBe(200);
      expect(await waiting()).toEqual(nothing);
      expect(await row(dm.id)).toEqual({ kind: "turn", reason: "dm", how: null });
      await settleReadByPeople(database.db);
      expect(await row(dm.id)).toEqual({ kind: "turn", reason: "dm", how: "read" });
    });

    it("is a request until it is decided or asked again: read, unfollowed, put off and come back", async () => {
      const topic = await sent(owner, channel, "Reviewer?");
      const thread = `${channel}:${topic.conv_seq}`;
      const ask = async (runtime: string): Promise<MessageDto> => {
        const result = await api.call<{ message: MessageDto }>(admin.token, "POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
          body: { action: { kind: "create_agent", runtime, runner: `laptop-${owner.handle}`, handle: "keel-check" } },
        });
        expect(result.status, JSON.stringify(result.body)).toBe(201);
        return result.body.message;
      };
      const request = await ask("claude");
      const waits = (id: string) => ({ ...nothing, requests: [id], badge: 1 });
      expect(await row(request.id)).toEqual({ kind: "answer", reason: "question", how: null });
      expect(await waiting()).toEqual(waits(request.id));

      expect((await api.markRead(owner, thread, { up_to_seq: request.conv_seq })).status).toBe(200);
      expect((await api.watch(owner, thread, false)).status).toBe(200);
      await settleReadByPeople(database.db);
      expect(await waiting()).toEqual(waits(request.id));

      const later = await api.call(undefined, "PUT", `/api/inbox/later/${request.conversation_id}`, {
        headers: {
          host: web.host ?? "127.0.0.1:3000",
          origin: web.origin ?? `http://${web.host ?? "127.0.0.1:3000"}`,
          cookie: web.cookie,
          [SESSION_KEY_HEADER]: web.sessionKey,
        },
        body: { for: "1h", seq: request.conv_seq },
      });
      expect(later.status).toBe(200);
      expect(await waiting()).toEqual({ ...waits(request.id), badge: 0 });
      await database.db.update(readStates).set({ laterUntil: sql`now() - interval '1 second'` }).where(eq(readStates.actorId, owner.id));
      await returnDueLater(database.db);
      expect(await waiting()).toEqual(waits(request.id));

      const newer = await ask("codex");
      expect((await row(request.id))?.how).toBe("replaced");
      expect(await waiting()).toEqual(waits(newer.id));
      expect((await api.call(owner.token, "POST", `/api/messages/${newer.id}/decline`, { body: {} })).status).toBe(200);
      expect((await row(newer.id))?.how).toBe("answered");
      // Declining reads nothing: neither request, unread as it may be, needs them as a message.
      expect(await waiting()).toEqual(nothing);
    });

    it("is a Task's question, read or not, and a mention in its workroom only while the Task is open", async () => {
      const task = (await api.createTask(owner, { title: "Test", home: channel, assignee: agent.handle })).body.task!;
      await api.updateTask(agent, task.ref, { status: "in_progress" });
      const mention = await sent(agent, task.ref, `@${owner.handle} one thing first`);
      expect(await row(mention.id)).toEqual({ kind: "turn", reason: "mention", how: null });
      const wants = (note: string) => api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: note });
      const one = { ...nothing, tasks: 1, badge: 1 };
      await wants("Ready?");
      await api.markAllRead(owner, { kind: "task" });
      expect(await waiting()).toEqual(one);
      await wants("Ready now?");
      await api.markAllRead(owner, { kind: "task" });
      expect(await waiting()).toEqual(one);
      expect((await api.decideTask(owner, task.ref, "approve")).status).toBe(200);
      expect(await waiting()).toEqual(nothing);

      // Unread again: it needs them while the Task is open, not once it is closed, and again when it is reopened.
      await inTx((tx) => tx.update(readStates).set({ lastReadSeq: 0 }).where(and(eq(readStates.actorId, owner.id), eq(readStates.targetId, mention.conversation_id))));
      expect((await waiting()).tasks).toBe(1);
      expect((await api.updateTask(agent, task.ref, { status: "done", result: "Done." })).status).toBe(200);
      expect((await waiting()).tasks).toBe(0);
      expect((await api.updateTask(owner, task.ref, { status: "todo" })).status).toBe(200);
      expect((await waiting()).tasks).toBe(1);
    });

    it("is no Doc review that only quotes their words", async () => {
      const doc = (await api.createDoc(owner, { title: "Review test", home: channel, content: "My paragraph." })).body.doc!;
      expect((await api.comment(agent, doc.ref, { quote: "My paragraph.", body: "My suggestion" })).status).toBeLessThan(300);
      expect(await waiting()).toEqual(nothing);
      expect((await api.comment(agent, doc.ref, { quote: "My paragraph.", body: `@${owner.handle} your call` })).status).toBeLessThan(300);
      expect(await waiting()).toEqual({ ...nothing, docs: 1, badge: 1, messages: expect.any(Array) });
    });

    it("leaves what an agent's inbox marks as it was: said to it or naming it, not all it is woken by", async () => {
      expect((await api.watch(agent, channel, true)).status).toBe(200);
      const inbox = async (query = "?all=true") => (await api.inbox(agent, query)).body;
      const marked = async (target: string) => (await inbox()).entries.find((entry) => entry.conversation.target === target)?.needs_me;
      const topic = await sent(owner, channel, "General announcement");
      expect(await database.db.select({ reason: obligations.reason }).from(obligations).where(eq(obligations.causeId, topic.id))).toEqual([{ reason: "watched" }]);
      expect(await marked(channel)).toBe(false);
      const mention = await sent(owner, channel, `@${agent.handle} your turn`);
      expect(await marked(channel)).toBe(true);
      // Given or not, it is marked until read, as the inbox shows what is unread.
      await inTx((tx) => tx.update(obligations).set({ settledAt: sql`now()`, settledHow: "given" }).where(eq(obligations.causeId, mention.id)));
      expect(await marked(channel)).toBe(true);
      await sent(owner, `@${agent.handle}`, "A direct message");
      expect(await marked(`@${owner.handle}`)).toBe(true);

      const doc = (await api.createDoc(agent, { title: "Its Doc", home: channel, content: "My paragraph." })).body.doc!;
      expect((await api.comment(admin, doc.ref, { quote: "My paragraph.", body: "A suggestion" })).status).toBeLessThan(300);
      expect((await inbox("?kind=doc&all=true")).docs?.needs_me).toBe(0);
      expect((await api.comment(admin, doc.ref, { quote: "My paragraph.", body: `@${agent.handle} your call` })).status).toBeLessThan(300);
      expect((await inbox("?kind=doc&all=true")).docs?.needs_me).toBe(1);
    });

    it("wakes nobody: nothing an agent is handed reads a person's row", async () => {
      await sent(agent, `@${owner.handle}`, "A direct message");
      await sent(agent, channel, `@${owner.handle} and a mention`);
      const people = new Set((await database.db.select({ id: actors.id }).from(actors).where(eq(actors.kind, "human"))).map((person) => person.id));
      expect((await openAgentRows(database.db)).filter((each) => people.has(each.debtorId))).toEqual([]);
      expect((await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => people.has(need.agentId))).toEqual([]);
    });
  });

  describe(`a failure recording what needs a person, ${where}`, () => {
    afterEach(async () => {
      await database.db.execute(sql.raw("DROP TRIGGER IF EXISTS t1254_fail ON obligations"));
      await database.db.execute(sql.raw("DROP FUNCTION IF EXISTS t1254_fail()"));
    });

    it("fails the message: none is stored that would wait on them unseen", async () => {
      await database.db.execute(
        sql.raw(`CREATE FUNCTION t1254_fail() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.debtor_id = '${owner.id}' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`),
      );
      await database.db.execute(sql.raw("CREATE TRIGGER t1254_fail BEFORE INSERT ON obligations FOR EACH ROW EXECUTE FUNCTION t1254_fail()"));
      const content = `@${owner.handle} @${admin.handle} both of you`;
      expect((await api.send(agent, channel, { content, force: true })).status).toBe(500);
      expect(await database.db.select({ id: messages.id }).from(messages).where(eq(messages.content, content))).toEqual([]);
      expect((await api.send(agent, channel, { content: `@${admin.handle} only you`, force: true })).status).toBe(201);
    });
  });
}
