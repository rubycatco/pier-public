import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_KEY_HEADER, type MessageDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, conversationMembers, messages, obligations, readStates } from "../db/schema.ts";
import { createActor, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { returnDueLater } from "../inbox/later.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";
import { openAgentRows } from "./owed.ts";
import { comparePeopleInSnapshot, createPeopleShadow, settleReadByPeople, type PersonDiff } from "./peopleShadow.ts";

/**
 * What needs a person by the record of who owes a response, beside what needs them by the inbox's rules (T-1254): the
 * comparison finds no difference wherever the two are meant to agree, along the cases tibo measured before the shadow
 * (T-1254:10): a request read and unfollowed, put off and come back, asked again and declined; a Task's question read
 * and asked anew; a quote in a Doc review; a mention in a Task's workroom as the Task closes and reopens. A failure
 * writing what needs a person costs the comparison its row and never the message; any other row goes with the message.
 */
export function describePeopleShadow(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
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
  /** Makes every insert of a row matching `condition` fail, as a fault in the database would. */
  const failOn = async (condition: string) => {
    await database.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION t1254_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF ${condition} THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`),
    );
    await database.db.execute(sql.raw("DROP TRIGGER IF EXISTS t1254_fail ON obligations"));
    await database.db.execute(sql.raw("CREATE TRIGGER t1254_fail BEFORE INSERT ON obligations FOR EACH ROW EXECUTE FUNCTION t1254_fail()"));
  };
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

  /** What one comparison finds for this test's owner, since the world began. */
  const differences = (): Promise<PersonDiff[]> =>
    database.db.transaction((tx) => comparePeopleInSnapshot(tx, new Date(0), new Set([owner.id])), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  /** The owner's open rows of what needs them beyond a Task's question, and of its questions: by cause. */
  const owed = async () =>
    database.db
      .select({ causeId: obligations.causeId, kind: obligations.kind, reason: obligations.reason })
      .from(obligations)
      .where(and(eq(obligations.debtorId, owner.id), isNull(obligations.settledAt)));
  const settlementOf = async (causeId: string) => {
    const [row] = await database.db
      .select({ how: obligations.settledHow })
      .from(obligations)
      .where(and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, causeId)));
    return row?.how;
  };
  const sent = async (caller: TestActor, target: string, content: string): Promise<MessageDto> => {
    const result = await api.send(caller, target, { content, force: true });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return (result.body as { message: MessageDto }).message;
  };
  const webHeaders = () => ({
    host: web.host ?? "127.0.0.1:3000",
    origin: web.origin ?? `http://${web.host ?? "127.0.0.1:3000"}`,
    cookie: web.cookie,
    [SESSION_KEY_HEADER]: web.sessionKey,
  });

  describe(`what needs a person, on record and by the inbox's rules, ${where}`, () => {
    it("agrees on a direct message and a mention until they are read, and settles them as read once a day", async () => {
      const dm = await sent(agent, `@${owner.handle}`, "Still here?");
      const mention = await sent(agent, channel, `@${owner.handle} have a look`);
      expect(await owed()).toEqual(
        expect.arrayContaining([
          { causeId: dm.id, kind: "turn", reason: "dm" },
          { causeId: mention.id, kind: "turn", reason: "mention" },
        ]),
      );
      expect(await differences()).toEqual([]);

      expect((await api.markRead(owner, `@${agent.handle}`, { up_to_seq: dm.conv_seq })).status).toBe(200);
      expect((await api.markRead(owner, channel, { up_to_seq: mention.conv_seq })).status).toBe(200);
      expect(await differences()).toEqual([]);
      await settleReadByPeople(database.db);
      expect(await settlementOf(dm.id)).toBe("read");
      expect(await settlementOf(mention.id)).toBe("read");
      expect(await differences()).toEqual([]);
    });

    it("agrees on a request read and unfollowed, put off and come back, asked again and declined", async () => {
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
      expect(await owed()).toContainEqual({ causeId: request.id, kind: "answer", reason: "question" });
      expect(await differences()).toEqual([]);

      // Read and unfollowed: still asked of them.
      expect((await api.markRead(owner, thread, { up_to_seq: request.conv_seq })).status).toBe(200);
      expect((await api.watch(owner, thread, false)).status).toBe(200);
      await settleReadByPeople(database.db);
      expect(await settlementOf(request.id)).toBeNull();
      expect(await differences()).toEqual([]);

      // Put off, and come back: on both sides all along.
      const later = await api.call(undefined, "PUT", `/api/inbox/later/${request.conversation_id}`, {
        headers: webHeaders(),
        body: { for: "1h", seq: request.conv_seq },
      });
      expect(later.status).toBe(200);
      expect(await differences()).toEqual([]);
      await database.db.update(readStates).set({ laterUntil: sql`now() - interval '1 second'` }).where(eq(readStates.actorId, owner.id));
      await returnDueLater(database.db);
      expect(await differences()).toEqual([]);

      // Asked again: the newer one waits; declined: none does.
      const newer = await ask("codex");
      expect(await settlementOf(request.id)).toBe("replaced");
      expect(await differences()).toEqual([]);
      expect((await api.call(owner.token, "POST", `/api/messages/${newer.id}/decline`, { body: {} })).status).toBe(200);
      expect(await settlementOf(newer.id)).toBe("answered");
      expect(await differences()).toEqual([]);
    });

    it("agrees on a Task's question read and asked anew, and on a mention in its workroom as it closes and reopens", async () => {
      const task = (await api.createTask(owner, { title: "Test", home: channel, assignee: agent.handle })).body.task!;
      await api.updateTask(agent, task.ref, { status: "in_progress" });
      const mention = await sent(agent, task.ref, `@${owner.handle} one thing first`);
      const wants = (note: string) => api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: note });
      await wants("Ready?");
      expect(await differences()).toEqual([]);
      await api.markAllRead(owner, { kind: "task" });
      expect(await differences()).toEqual([]);
      await wants("Ready now?");
      expect(await differences()).toEqual([]);
      expect((await api.decideTask(owner, task.ref, "approve")).status).toBe(200);
      expect(await differences()).toEqual([]);

      // Unread, then closed and reopened: the mention needs them only while the Task is open, on both sides.
      await inTx((tx) => tx.update(readStates).set({ lastReadSeq: 0 }).where(and(eq(readStates.actorId, owner.id), eq(readStates.targetId, mention.conversation_id))));
      expect(await owed()).toContainEqual({ causeId: mention.id, kind: "turn", reason: "mention" });
      expect(await differences()).toEqual([]);
      expect((await api.updateTask(agent, task.ref, { status: "done", result: "Done." })).status).toBe(200);
      expect(await differences()).toEqual([]);
      expect((await api.updateTask(owner, task.ref, { status: "todo" })).status).toBe(200);
      expect(await differences()).toEqual([]);
    });

    it("agrees on a Doc review that only quotes the person's words", async () => {
      const doc = (await api.createDoc(owner, { title: "Review test", home: channel, content: "My paragraph." })).body.doc!;
      expect((await api.comment(agent, doc.ref, { quote: "My paragraph.", body: "My suggestion" })).status).toBeLessThan(300);
      expect(await differences()).toEqual([]);
    });

    it("leaves agents' wakes as they were: nothing they are handed reads a person's row", async () => {
      await sent(agent, `@${owner.handle}`, "A direct message");
      await sent(agent, channel, `@${owner.handle} and a mention`);
      const people = await database.db.select({ id: actors.id }).from(actors).where(eq(actors.kind, "human"));
      const humans = new Set(people.map((person) => person.id));
      expect((await openAgentRows(database.db)).filter((row) => humans.has(row.debtorId))).toEqual([]);
      expect((await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => humans.has(need.agentId))).toEqual([]);
    });

    it("logs a difference when it appears and when it is gone, with ids only", async () => {
      const lines: Record<string, unknown>[] = [];
      const shadow = createPeopleShadow({ db: database.db, write: (line) => lines.push(line), only: new Set([owner.id]) });
      const dm = await sent(agent, `@${owner.handle}`, "Something private");
      // The inbox's rules no longer count it, the record still does: a row the old rules do not call for.
      await inTx((tx) => tx.update(messages).set({ countsUnread: false }).where(eq(messages.id, dm.id)));
      await inTx((tx) => tx.update(obligations).set({ kind: "answer" }).where(and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, dm.id))));
      await shadow.compareNow();
      expect(lines).toEqual([expect.objectContaining({ event: "person_needs_diff", side: "new_only", class: "stale", actor_id: owner.id, cause_id: dm.id })]);
      expect(JSON.stringify(lines)).not.toContain("Something private");
      await inTx((tx) => tx.update(obligations).set({ settledAt: sql`now()`, settledHow: "read" }).where(and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, dm.id))));
      await shadow.compareNow();
      expect(lines.at(-1)).toEqual(expect.objectContaining({ event: "person_needs_diff_gone", cause_id: dm.id, comparisons: 1 }));
    });
  });

  describe(`what the comparison takes in, and how it matches, ${where}`, () => {
    it("compares Task questions always, and what was said since it began though nothing of people was on record (T-1254:16)", async () => {
      // A database of its own: the shared one holds other tests' rows, which would open the window for it.
      const fresh = await open();
      try {
        const db = fresh.database.db;
        const freshApi = apiClient(createApp({ db, isDraining: () => false }));
        const world = await db.transaction((tx) => seedWorkspace(tx));
        const lines: Record<string, unknown>[] = [];
        const shadow = createPeopleShadow({ db, write: (line) => lines.push(line) });
        const events = () => lines.splice(0).map((line) => [line["event"], line["side"], line["class"], line["cause_id"]]);

        // Only a Task's question on record, wrongly settled.
        const task = (await freshApi.createTask(world.owner, { title: "Review", home: `#${world.channelName}`, assignee: world.agent.handle })).body.task!;
        await freshApi.updateTask(world.agent, task.ref, { status: "in_progress" });
        await freshApi.updateTask(world.agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: world.owner.handle, waiting_note: "Ready?" });
        const [question] = await db.select({ causeId: obligations.causeId }).from(obligations).where(eq(obligations.debtorId, world.owner.id));
        await db.update(obligations).set({ settledAt: sql`now()`, settledHow: "withdrawn" }).where(eq(obligations.debtorId, world.owner.id));
        await shadow.compareNow();
        expect(events()).toEqual([["person_needs_diff", "old_only", "settled:withdrawn", question?.causeId]]);
        expect((await freshApi.decideTask(world.owner, task.ref, "approve")).status).toBe(200);
        await shadow.compareNow();
        expect(events()).toEqual([["person_needs_diff_gone", "old_only", "settled:withdrawn", question?.causeId]]);

        // The first direct message's row fails, the second's does not: the first is still compared, and missed.
        await db.execute(sql.raw(`CREATE FUNCTION t1254_skip() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF NEW.reason = 'dm' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`));
        await db.execute(sql.raw("CREATE TRIGGER t1254_skip BEFORE INSERT ON obligations FOR EACH ROW EXECUTE FUNCTION t1254_skip()"));
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const first = (await freshApi.send(world.agent, `@${world.owner.handle}`, { content: "please check", force: true })).body.message!;
        await db.execute(sql.raw("DROP TRIGGER t1254_skip ON obligations"));
        vi.restoreAllMocks();
        const second = (await freshApi.send(world.agent, `@${world.owner.handle}`, { content: "please check", force: true })).body.message!;
        await shadow.compareNow();
        expect(events()).toEqual([["person_needs_diff", "old_only", "no_row", first.id]]);
        expect((await freshApi.markRead(world.owner, `@${world.agent.handle}`, { up_to_seq: second.conv_seq })).status).toBe(200);
        await shadow.compareNow();
        expect(events()).toEqual([["person_needs_diff_gone", "old_only", "no_row", first.id]]);
      } finally {
        await fresh.close();
      }
    });

    it("tells a row in another conversation, or of another kind, from agreement, read or not (T-1254:16)", async () => {
      const topic = await sent(owner, channel, "Reviewer?");
      const thread = `${channel}:${topic.conv_seq}`;
      const asked = await api.call<{ message: MessageDto }>(admin.token, "POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
        body: { action: { kind: "create_agent", runtime: "claude", runner: `laptop-${owner.handle}`, handle: "keel-check" } },
      });
      const request = asked.body.message;
      expect(await differences()).toEqual([]);

      const ofRequest = and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, request.id));
      await inTx((tx) => tx.update(obligations).set({ conversationId: ws.channelId }).where(ofRequest));
      expect((await differences()).map(({ side, cls, other }) => [side, cls, other?.conversationId])).toEqual([["both", "conversation", ws.channelId]]);

      await inTx((tx) => tx.update(obligations).set({ conversationId: request.conversation_id, kind: "turn", reason: "mention" }).where(ofRequest));
      expect((await differences()).map(({ side, cls, kind, other }) => [side, cls, kind, other?.kind])).toEqual([["both", "kind", "answer", "turn"]]);
      expect((await api.markRead(owner, thread, { up_to_seq: request.conv_seq })).status).toBe(200);
      expect((await differences()).map(({ side, cls }) => [side, cls])).toEqual([["old_only", "kind:turn"]]);
    });
  });

  describe(`a failure recording what needs a person, ${where}`, () => {
    afterEach(async () => {
      vi.restoreAllMocks();
      await database.db.execute(sql.raw("DROP TRIGGER IF EXISTS t1254_fail ON obligations"));
      await database.db.execute(sql.raw("DROP FUNCTION IF EXISTS t1254_fail()"));
    });

    it("costs the comparison its row, never the message or anyone else's row", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await failOn(`NEW.debtor_id = '${owner.id}' AND NEW.reason IN ('dm', 'mention')`);
      const message = await sent(agent, channel, `@${owner.handle} @${admin.handle} both of you`);
      const rows = await database.db.select({ debtorId: obligations.debtorId }).from(obligations).where(eq(obligations.causeId, message.id));
      expect(rows).toEqual([{ debtorId: admin.id }]);
      expect(logged).toHaveBeenCalledWith(JSON.stringify({ event: "person_rows_failed", message_id: message.id, code: "P0001" }));
    });

    it("fails the message with an agent's row, or a Task's question to a person, as before", async () => {
      await failOn(`NEW.debtor_id = '${agent.id}'`);
      const result = await api.send(owner, channel, { content: `@${agent.handle} hello`, force: true });
      expect(result.status).toBe(500);
      expect(await database.db.select({ id: messages.id }).from(messages).where(sql`${messages.content} = ${`@${agent.handle} hello`}`)).toEqual([]);

      await failOn(`NEW.debtor_id = '${owner.id}' AND NEW.reason = 'question' AND NEW.task_id IS NOT NULL`);
      const task = (await api.createTask(owner, { title: "Asks", home: channel, assignee: admin.handle })).body.task!;
      await api.updateTask(admin, task.ref, { status: "in_progress" });
      const asked = await api.updateTask(admin, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which?" });
      expect(asked.status).toBe(500);
      const rows = await database.db
        .select({ id: obligations.id })
        .from(obligations)
        .where(and(eq(obligations.debtorId, owner.id), inArray(obligations.reason, ["question"]), eq(obligations.taskId, task.id)));
      expect(rows).toEqual([]);
    });
  });
}
