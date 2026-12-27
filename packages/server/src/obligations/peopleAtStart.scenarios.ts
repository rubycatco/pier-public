import { and, eq, sql, type SQL } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { inboxAttentionCount, type MessageDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversationMembers, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { createActor, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { startPushDelivery } from "../push/delivery.ts";
import { correctPeopleRows } from "./peopleAtStart.ts";

/** Whether the work is still held back after a while. */
const heldBack = async (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([work.then(() => false), new Promise<true>((resolve) => setTimeout(() => resolve(true), 300))]);

const openTurn = (name: string, reason: string) => ({ name, kind: "turn", reason, how: null });
const byName = <T extends { readonly name: string }>(rows: readonly T[]): T[] => rows.toSorted((a, b) => (a.name < b.name ? -1 : 1));

/**
 * What a server does before it reads what needs people from the rows (T-1254:51): whatever the server before it left
 * apart from the messages and Tasks is made to agree, also with a decision stored at the same moment (`concurrent`,
 * where the database takes several connections), and until then nothing is listed or sent.
 */
export function describePeopleAtStart(
  where: string,
  open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>,
  { concurrent }: { readonly concurrent: boolean },
): void {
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
  const query = async <T>(statement: SQL): Promise<readonly T[]> => ((await database.db.execute(statement)) as unknown as { readonly rows: readonly T[] }).rows;
  const check = () => inTx(correctPeopleRows);
  let ws: Workspace;
  let owner: TestActor;
  let agent: TestActor;
  let admin: TestActor;
  let channel: string;
  let thread: string;

  beforeEach(async () => {
    ws = await inTx(seedWorkspace);
    ({ owner, agent } = ws);
    channel = `#${ws.channelName}`;
    admin = await inTx(async (tx) => {
      const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: ws.runnerId, runtime: "claude" });
      await tx.insert(conversationMembers).values({ conversationId: ws.channelId, actorId: made.id });
      return made;
    });
    // This app has checked by the first inbox it reads: what a test leaves apart later, only `check` mends.
    expect((await api.inbox(owner)).status).toBe(200);
    const topic = await api.send(owner, channel, { content: "Reviewer?" });
    thread = `${channel}:${(topic.body as { message: MessageDto }).message.conv_seq}`;
  });

  const rowOf = (causeId: string) => and(eq(obligations.debtorId, owner.id), eq(obligations.causeId, causeId));
  const howSettled = async (causeId: string): Promise<string | null | undefined> =>
    (await database.db.select({ how: obligations.settledHow }).from(obligations).where(rowOf(causeId)))[0]?.how;
  /** As the server before left it when it could not record what a message settled. */
  const leaveOpen = (causeId: string, tx: DbTx | Database["db"] = database.db) =>
    tx.update(obligations).set({ settledAt: null, settledHow: null, settledRunId: null }).where(rowOf(causeId));
  const ask = async (runtime: string): Promise<MessageDto> => {
    const result = await api.call<{ message: MessageDto }>(admin.token, "POST", `/api/conversations/${encodeURIComponent(thread)}/requests`, {
      body: { action: { kind: "create_agent", runtime, runner: `laptop-${owner.handle}`, handle: "keel-check" } },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body.message;
  };
  /** A Task of the agent's that waits for the owner's approval. */
  const askedByTask = async (): Promise<{ readonly ref: string; readonly workroom: string; readonly question: string }> => {
    const task = (await api.createTask(owner, { title: "Test", home: channel, assignee: agent.handle })).body.task!;
    await api.updateTask(agent, task.ref, { status: "in_progress" });
    const asked = await api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_for: owner.handle, waiting_note: "May I?" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    return { ref: task.ref, workroom: task.workroom_conversation_id, question: asked.body.task!.waiting_event_id! };
  };
  const cursorIn = (conversationId: string) =>
    and(eq(readStates.actorId, owner.id), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId));
  const decline = (request: MessageDto) => api.call(owner.token, "POST", `/api/messages/${request.id}/decline`, { body: {} });
  const waiting = async (from: ApiClient = api) => {
    const { body, status } = await from.inbox(owner);
    expect(status).toBe(200);
    return { requests: (body.requests ?? []).map((request) => request.message.id), tasks: body.board?.needs_me, badge: inboxAttentionCount(body) };
  };

  describe(`people's rows as a server starts, ${where}`, () => {
    it("a request decided or asked again waits no more, though its row was left open", async () => {
      const first = await ask("claude");
      const second = await ask("codex");
      await leaveOpen(first.id);
      expect((await waiting()).badge).toBe(2);
      await check();
      expect(await howSettled(first.id)).toBe("replaced");
      expect(await waiting()).toEqual({ requests: [second.id], tasks: 0, badge: 1 });

      expect((await decline(second)).status).toBe(200);
      await leaveOpen(second.id);
      expect((await waiting()).badge).toBe(1);
      await check();
      expect(await howSettled(second.id)).toBe("answered");
      expect(await waiting()).toEqual({ requests: [], tasks: 0, badge: 0 });
    });

    it("a request and a Task's question still asked are owed, with no row or one settled, and one no longer asked is not", async () => {
      const request = await ask("claude");
      await inTx((tx) => tx.delete(obligations).where(rowOf(request.id)));
      const task = (await api.createTask(owner, { title: "Test", home: channel, assignee: agent.handle })).body.task!;
      const wants = async (note: string): Promise<string> => {
        expect((await api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: note })).status).toBe(200);
        const [row] = await database.db.select({ causeId: obligations.causeId }).from(obligations)
          .where(and(eq(obligations.debtorId, owner.id), sql`${obligations.taskId} IS NOT NULL AND ${obligations.settledAt} IS NULL`));
        return row!.causeId;
      };
      await api.updateTask(agent, task.ref, { status: "in_progress" });
      const before = await wants("Which one?");
      const now = await wants("Which of the two?");
      // Left open by a server from before a question's event said what it asks for (tasks/asks.ts).
      await leaveOpen(before);
      await database.db.update(messages).set({ metadata: sql`${messages.metadata} - 'waiting_on' - 'waiting_note'` }).where(eq(messages.id, before));
      await database.db.update(obligations).set({ settledAt: sql`now()`, settledHow: "answered" }).where(rowOf(now));
      await check();
      expect(await waiting()).toEqual({ requests: [request.id], tasks: 1, badge: 2 });
      expect([await howSettled(before), await howSettled(now)]).toEqual(["withdrawn", null]);

      expect((await api.updateTask(owner, task.ref, { status: "in_progress" })).status).toBe(200);
      await leaveOpen(now);
      await check();
      expect(await waiting()).toEqual({ requests: [request.id], tasks: 0, badge: 1 });
    });

    it("reads no inbox and sends no push until it is done, and is tried again after a failure", async () => {
      const request = await ask("claude");
      expect((await decline(request)).status).toBe(200);
      await leaveOpen(request.id);
      await database.db.execute(sql.raw(`CREATE FUNCTION t1254_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`));
      await database.db.execute(sql.raw("CREATE TRIGGER t1254_fail BEFORE UPDATE ON obligations FOR EACH ROW EXECUTE FUNCTION t1254_fail()"));
      const started = apiClient(createApp({ db: database.db, isDraining: () => false }));
      const refused = await started.inbox(owner);
      expect([refused.status, refused.body]).toEqual([503, expect.objectContaining({ error: expect.objectContaining({ code: "NOT_READY" }) })]);
      expect((await started.send(agent, channel, { content: "Everything else goes on", force: true })).status).toBe(201);

      await database.db.execute(sql.raw("DROP TRIGGER t1254_fail ON obligations"));
      expect(await waiting(started)).toEqual({ requests: [], tasks: 0, badge: 0 });
    });

    it.each(["before it is done", "after it failed once"])("a mention in the workroom of a Task that asks them leaves it put off, %s", async (when) => {
      const { ref, workroom, question } = await askedByTask();
      await inTx((tx) => tx.delete(obligations).where(rowOf(question)));
      await database.db.update(readStates).set({ laterUntil: sql`now() + interval '1 day'`, laterSeq: 1 }).where(cursorIn(workroom));
      const started = apiClient(createApp({ db: database.db, isDraining: () => false }));
      if (when === "after it failed once") {
        await database.db.execute(sql.raw(`CREATE FUNCTION t1254_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`));
        await database.db.execute(sql.raw("CREATE TRIGGER t1254_fail BEFORE INSERT ON obligations FOR EACH ROW WHEN (NEW.kind = 'answer') EXECUTE FUNCTION t1254_fail()"));
        expect((await started.inbox(owner)).status).toBe(503);
        await database.db.execute(sql.raw("DROP TRIGGER t1254_fail ON obligations"));
      }
      expect((await started.send(agent, ref, { content: `@${owner.handle} one more detail`, force: true })).status).toBe(201);

      expect(await waiting(started)).toEqual({ requests: [], tasks: 0, badge: 0 });
      expect(await howSettled(question)).toBeNull();
      const [state] = await database.db.select({ later: readStates.laterUntil }).from(readStates).where(cursorIn(workroom));
      expect(state?.later).not.toBeNull();
    });

    it("a Task that has waited since before the event that asked was kept still waits on them, until it no longer does", async () => {
      const { ref, question } = await askedByTask();
      await inTx(async (tx) => {
        await tx.delete(obligations).where(rowOf(question));
        await tx.update(tasks).set({ waitingEventId: null }).where(eq(tasks.waitingEventId, question));
      });
      await check();
      expect(await waiting()).toEqual({ requests: [], tasks: 1, badge: 1 });
      expect((await api.updateTask(owner, ref, { status: "in_progress" })).status).toBe(200);
      expect(await waiting()).toEqual({ requests: [], tasks: 0, badge: 0 });
    });

    it("brings back nothing put off, and so sends nothing, while it is not done", async () => {
      await api.send(agent, `@${owner.handle}`, { content: "Still here?" });
      await database.db.insert(readStates).values({ actorId: owner.id, targetKind: "conv", targetId: ws.channelId, laterUntil: sql`now() - interval '1 second'`, laterSeq: 1 })
        .onConflictDoUpdate({ target: [readStates.actorId, readStates.targetKind, readStates.targetId], set: { laterUntil: sql`now() - interval '1 second'`, laterSeq: 1 } });
      const returned: string[] = [];
      const oncePolled = async (ready: boolean) => {
        const stop = startPushDelivery(database.db, { ready: async () => ready, onLaterReturned: (rows) => returned.push(...rows.map((row) => row.actorId)) });
        await stop();
      };
      await oncePolled(false);
      expect(returned).toEqual([]);
      await oncePolled(true);
      expect(returned).toContain(owner.id);
    });
  });

  afterEach(async () => {
    await database.db.execute(sql.raw("DROP TRIGGER IF EXISTS t1254_fail ON obligations"));
    await database.db.execute(sql.raw("DROP FUNCTION IF EXISTS t1254_fail()"));
  });

  describe.runIf(concurrent)(`a request decided at the moment a server starts, ${where}`, () => {
    it("is waited for when its decision is being stored, even if what it settles was lost", async () => {
      const request = await ask("claude");
      let checked: Promise<void> | undefined;
      await inTx(async (tx) => {
        await appendMessage(tx, {
          conversationId: request.conversation_id,
          senderId: owner.id,
          kind: "event",
          content: "declined",
          metadata: { request_decision: { request_id: request.id, decision: "declined" } },
          mentions: [admin.id],
          wakeDepth: 0,
          countsUnread: false,
          breaksFreshness: false,
        });
        await leaveOpen(request.id, tx);
        checked = check();
        expect(await heldBack(checked)).toBe(true);
      });
      await checked;
      expect(await howSettled(request.id)).toBe("answered");
    });

    it("waits for the check when it comes later, and then finds the row the check made", async () => {
      const request = await ask("claude");
      await inTx((tx) => tx.delete(obligations).where(rowOf(request.id)));
      let declined: ReturnType<typeof decline> | undefined;
      await inTx(async (tx) => {
        await correctPeopleRows(tx);
        declined = decline(request);
        expect(await heldBack(declined)).toBe(true);
      });
      expect((await declined!).status).toBe(200);
      expect(await howSettled(request.id)).toBe("answered");
      expect(await waiting()).toEqual({ requests: [], tasks: 0, badge: 0 });
    });
  });

  describe(`what was said before there were rows for people, ${where}`, () => {
    it("gets its row where it is unread and for them, once, however long ago it was said and whatever hides it now", async () => {
      const one = async (statement: SQL): Promise<string> => (await query<{ id: string }>(statement))[0]!.id;
      const [person, other] = await inTx(async (tx) => [(await createActor(tx, "human")).id, agent.id]);
      const conversation = (kind: string, extra: { readonly parent?: string; readonly on?: string; readonly archived?: boolean } = {}) =>
        one(sql`INSERT INTO "conversations" ("kind", "name", "dm_key", "parent_conversation_id", "parent_message_id", "archived_at")
          VALUES (${kind}, ${kind === "channel" ? `c-${Math.random().toString(36).slice(2)}` : null}, ${kind === "dm" ? `${person}:${other}` : null},
            ${extra.parent ?? null}, ${extra.on ?? null}, ${extra.archived === true ? sql`now()` : null}) RETURNING "id"`);
      const say = (room: string, content: string, options: { readonly kind?: string; readonly names?: boolean; readonly by?: string; readonly metadata?: object } = {}) =>
        one(sql`WITH "next" AS (UPDATE "conversations" SET "last_seq" = "last_seq" + 1, "last_chat_seq" = "last_seq" + 1 WHERE "id" = ${room} RETURNING "last_seq")
          INSERT INTO "messages" ("conversation_id", "conv_seq", "sender_id", "kind", "content", "mentions", "metadata", "created_at")
          SELECT ${room}, "last_seq", ${options.by ?? other}, ${options.kind ?? "chat"}, ${content},
            ${options.names === true ? sql`ARRAY[${person}]::uuid[]` : sql`'{}'::uuid[]`}, ${JSON.stringify(options.metadata ?? {})}::jsonb, now() - interval '40 days'
          FROM "next" RETURNING "id"`);
      const cursor = (target: string, kind: "conv" | "doc", read: number, following: boolean) =>
        query(sql`INSERT INTO "read_states" ("actor_id", "target_kind", "target_id", "last_read_seq", "following") VALUES (${person}, ${kind}, ${target}, ${read}, ${following})`);

      const room = await conversation("channel");
      await say(room, "read mention", { names: true });
      await cursor(room, "conv", 1, true);
      await say(room, "unread mention", { names: true });
      await say(room, "names nobody");
      await say(room, "their own words", { names: true, by: person });
      await say(room, "the server's, in their name", { kind: "event", names: true, by: person, metadata: { by_server: true } });
      await say(await conversation("channel", { archived: true }), "in an archived channel", { names: true });

      const dm = await conversation("dm");
      await query(sql`INSERT INTO "conversation_members" ("conversation_id", "actor_id") VALUES (${dm}, ${person}), (${dm}, ${other})`);
      const topic = await say(dm, "direct message, 40 days old");
      await say(dm, "an event for nobody", { kind: "event" });
      await say(dm, "an event naming them", { kind: "event", names: true });
      const followed = await conversation("thread", { parent: dm, on: topic });
      await cursor(followed, "conv", 0, true);
      await say(followed, "in a thread under it they follow");

      const doc = async (title: string, seenOnPage: number) => {
        const discussion = await conversation("doc");
        const id = await one(sql`INSERT INTO "docs" ("conversation_id", "title", "created_by") VALUES (${discussion}, ${title}, ${person}) RETURNING "id"`);
        await cursor(discussion, "conv", 0, false);
        if (seenOnPage > 0) await cursor(id, "doc", seenOnPage, false);
        return discussion;
      };
      const unseen = await doc("Unseen", 0);
      await say(unseen, "a review for them, the Doc unfollowed", { names: true, metadata: { doc_review: "D-1", direct_for: [person] } });
      await say(unseen, "a review quoting them", { names: true, metadata: { doc_review: "D-1", direct_for: [] } });
      await say(await doc("Seen", 1), "a review seen on the Doc's page", { names: true, metadata: { doc_review: "D-2", direct_for: [person] } });

      // Read and decided or asked again: only the last, still undecided, is owed. A request is no message to look at.
      const request = { waiting_action: { kind: "create_agent" }, request_for: person };
      const asks = await conversation("channel");
      const decided = await say(asks, "a request decided", { names: true, metadata: request });
      await say(asks, "decided", { kind: "event", by: person, metadata: { request_decision: { request_id: decided, decision: "approved" } } });
      await say(asks, "a request asked again", { names: true, metadata: request });
      await say(asks, "the request asked last", { names: true, metadata: request });
      await cursor(asks, "conv", 4, false);

      // One already on record is left as it is.
      const recorded = await say(room, "on record, and done with", { names: true });
      await query(sql`INSERT INTO "obligations" ("debtor_id", "conversation_id", "cause_id", "cause_seq", "kind", "reason", "depth", "settled_at", "settled_how")
        VALUES (${person}, ${room}, ${recorded}, 6, 'turn', 'mention', 0, now(), 'read')`);

      await check();
      const rows = () =>
        database.db
          .select({ name: messages.content, kind: obligations.kind, reason: obligations.reason, how: obligations.settledHow })
          .from(obligations)
          .innerJoin(messages, eq(messages.id, obligations.causeId))
          .where(eq(obligations.debtorId, person))
          .orderBy(messages.content);
      const made = await rows();
      expect(byName(made)).toEqual(
        byName([
          openTurn("a review for them, the Doc unfollowed", "mention"),
          openTurn("an event naming them", "mention"),
          openTurn("direct message, 40 days old", "dm"),
          openTurn("in a thread under it they follow", "follower"),
          openTurn("in an archived channel", "mention"),
          openTurn("the server's, in their name", "mention"),
          openTurn("unread mention", "mention"),
          { name: "on record, and done with", kind: "turn", reason: "mention", how: "read" },
          { name: "the request asked last", kind: "answer", reason: "question", how: null },
        ]),
      );
      await check();
      expect(await rows()).toEqual(made);
    });
  });
}
