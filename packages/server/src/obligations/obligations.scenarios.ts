import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { estimateTokens, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { MIGRATIONS_FOLDER } from "../db/migrations.ts";
import { conversations, messages, obligations, runs } from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { recordFailure, waitsAfterFailures } from "../runs/failures.ts";
import { acknowledgeDeliveries, endRun, keepForRetry, pendingOf } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

/**
 * Who owes whom a response (T-1136), and what Pier hands agents from it: through the API as the server wires it, on
 * PGlite with the other unit tests and on a real Postgres server with `pnpm test:pg`. Each case replays a kind of
 * message that went unheard or was heard twice before (D-69, T-1097), or one tibo set before the switch (T-1136:38):
 * a turn that read what woke it and failed, a turn handed more than it was shown, a question asked again.
 */

/** Text of about `tokens` tokens, as deliveries measure it. */
const textOf = (tokens: number, word = "lorem "): string => {
  let text = "";
  while (estimateTokens(text) < tokens) text += word.repeat(100);
  return text;
};

export function describeObligations(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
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
  /** This test's agents: the database holds every test's worlds. */
  let ours: ReadonlySet<string> = new Set();
  /** What Pier would hand this test's agents now: where, for which Task's Run, and the messages that bring it. */
  const handed = async () =>
    (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT))
      .filter((need) => ours.has(need.agentId))
      .map((need) => ({ agentId: need.agentId, conversationId: need.conversationId, taskId: need.taskId, causes: need.causes.map((cause) => cause.id) }));

  /** The rows still open for the actor, oldest first: why each is owed, and where. */
  const owing = (actorId: string) =>
    database.db
      .select({
        reason: obligations.reason,
        kind: obligations.kind,
        conversationId: obligations.conversationId,
        causeId: obligations.causeId,
        causeSeq: obligations.causeSeq,
        given: obligations.givenAt,
      })
      .from(obligations)
      .where(and(eq(obligations.debtorId, actorId), isNull(obligations.settledAt)))
      .orderBy(asc(obligations.createdAt), asc(obligations.causeSeq));

  const settlementOf = async (actorId: string, causeId: string) => {
    const [row] = await database.db
      .select({ how: obligations.settledHow })
      .from(obligations)
      .where(and(eq(obligations.debtorId, actorId), eq(obligations.causeId, causeId)));
    return row?.how;
  };

  const lastSeq = async (conversationId: string): Promise<number> => {
    const [row] = await database.db.select({ seq: conversations.lastSeq }).from(conversations).where(eq(conversations.id, conversationId));
    return row?.seq ?? 0;
  };

  /** A turn of the agent's that was shown the conversation up to `seq`, all of it, ended well. */
  const turnEnded = async (agentId: string, conversationId: string, seq: number, runId?: string) => {
    const shown = (
      await database.db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), lte(messages.convSeq, seq)))
    ).map(({ id }) => ({ id, delivery: seq }));
    await inTx((tx) =>
      acknowledgeDeliveries(tx, agentId, { [conversationId]: { delivered: seq, read: { from: 0, to: seq }, shown } }, { markRead: true, ...(runId === undefined ? {} : { runId }) }),
    );
  };

  /** A turn of the agent's given what Pier delivers it in the conversation now, as the orchestrator records it: `ended` well or not. */
  const deliverTurn = async (agent: { readonly id: string; readonly handle: string }, conversationId: string, ended: boolean) => {
    const delivery = await composeDelivery(database.db, agent, conversationId, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
    if (delivery === undefined) throw new Error("nothing to deliver");
    await inTx((tx) => acknowledgeDeliveries(tx, agent.id, { [conversationId]: pendingOf(delivery) }, { markRead: ended }));
    return delivery;
  };

  describe(`who owes whom a response, and what Pier hands agents, ${where}`, () => {
    let world: Workspace;
    let channel: string;
    let second: TestActor;

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
      second = await inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });
      ours = new Set([world.agentId, second.id]);
    });

    /** A Task for `assignee`, with a Run of its own at work on it. */
    async function taskFor(assignee: TestActor, title = "Ship the importer"): Promise<{ readonly task: TaskDto; readonly run: { readonly id: string; readonly asRun: { readonly token: string; readonly runId: string } } }> {
      const task = (await api.createTask(world.owner, { title, assignee: assignee.handle, brief: "Ship it." })).body.task;
      const run = await inTx((tx) => startRun(tx, world, { agentId: assignee.id, taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
      return { task, run };
    }

    it("hands an agent a mention, and lets go of it once a turn shown it ended", async () => {
      const sent = (await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`)).body.message;
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "mention", kind: "turn", causeId: sent.id })]);
      expect(await handed()).toEqual([{ agentId: world.agentId, conversationId: world.channelId, taskId: null, causes: [sent.id] }]);

      await turnEnded(world.agentId, world.channelId, sent.conv_seq);
      expect(await owing(world.agentId)).toEqual([]);
      expect(await settlementOf(world.agentId, sent.id)).toBe("given");
      expect(await handed()).toEqual([]);
    });

    it("hands a watched channel's topic and a followed thread's reply, and a broadcast to nobody", async () => {
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const topic = (await api.send(world.owner, channel, "Deploy when the checks pass")).body.message;
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "watched", causeId: topic.id })]);
      expect(await owing(second.id)).toEqual([]);
      expect((await handed()).map((need) => need.causes)).toEqual([[topic.id]]);

      const answer = (await api.send(world.agent, `${channel}:${topic.conv_seq}`, { content: "Will do.", force: true })).body.message;
      expect(await settlementOf(world.agentId, topic.id)).toBe("answered");
      expect(await handed()).toEqual([]);
      const reply = (await api.send(world.owner, `${channel}:${topic.conv_seq}`, "thanks")).body.message;
      expect(answer.conv_seq).toBeLessThan(reply.conv_seq);
      expect((await owing(world.agentId)).map((row) => row.reason)).toEqual(["follower"]);
      expect((await handed()).map((need) => need.causes)).toEqual([[reply.id]]);
    });

    it("answers a mention in its thread alone: a new topic in the channel answers nothing the agent saw (T-1136:39, 4)", async () => {
      const first = (await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`)).body.message;
      const other = (await api.send(world.owner, channel, `@${world.agent.handle} and the exporter?`)).body.message;
      expect((await api.read(world.agent, channel)).status).toBe(200);
      expect((await api.send(world.agent, channel, { content: "Release notes are up.", force: true })).status).toBe(201);
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ causeId: first.id }), expect.objectContaining({ causeId: other.id })]);

      expect((await api.send(world.agent, `${channel}:${first.conv_seq}`, { content: "On it.", force: true })).status).toBe(201);
      expect(await settlementOf(world.agentId, first.id)).toBe("answered");
      expect(await handed()).toEqual([{ agentId: world.agentId, conversationId: world.channelId, taskId: null, causes: [other.id] }]);

      // Read from a Run at work elsewhere, the mention still owed holds the read position before it, wherever it was.
      const dm = (await api.send(world.owner, `@${world.agent.handle}`, "hi")).body.message;
      const away = await inTx((tx) => startRun(tx, world, { targetConversationId: dm.conversation_id }));
      expect((await api.read(away.asRun, channel)).status).toBe(200);
      const delivery = await deliverTurn(world.agent, world.channelId, true);
      expect(delivery.seen.flatMap((place) => place.messages.map((message) => message.id))).toContain(other.id);
      expect(await settlementOf(world.agentId, other.id)).toBe("given");
    });

    it("keeps a question to an agent handed to it when it reads it from elsewhere, to its Run outside Tasks (D-69)", async () => {
      const { task, run } = await taskFor(world.agent);
      expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" })).status).toBe(200);
      const asked = await owing(second.id);
      expect(asked).toEqual([expect.objectContaining({ reason: "question", kind: "answer", conversationId: task.workroom_conversation_id, given: null })]);
      // The asked agent has no Task here: its Run outside Tasks answers, with the question alone as what brings it.
      const toSecond = { agentId: second.id, conversationId: task.workroom_conversation_id, taskId: null, causes: [asked[0]?.causeId] };
      expect(await handed()).toEqual([toSecond]);

      // The asked agent looks at the Task from a Run of its own elsewhere: the question is still owed and handed.
      const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: world.channelId }));
      expect((await api.read(elsewhere.asRun, task.ref)).status).toBe(200);
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["question"]);
      expect(await handed()).toEqual([toSecond]);

      // Given in a turn of that session, it is no longer handed over, but owed until answered.
      await turnEnded(second.id, task.workroom_conversation_id, await lastSeq(task.workroom_conversation_id), elsewhere.id);
      expect(await owing(second.id)).toEqual([expect.objectContaining({ reason: "question", given: expect.any(Date) })]);
      expect(await handed()).toEqual([]);

      const seen = { upToSeq: await lastSeq(task.workroom_conversation_id) };
      expect((await api.answerTask(elsewhere.asRun, task.ref, { answer: "The v2 schema." }, seen)).status).toBe(200);
      expect(await owing(second.id)).toEqual([]);
      expect(await settlementOf(second.id, asked[0]?.causeId ?? "")).toBe("answered");
      // The answer is for whoever has the Task to hear of, in the Task's own Run.
      expect((await owing(world.agentId)).map((row) => row.reason)).toContain("task_change");
      expect(await handed()).toEqual([expect.objectContaining({ agentId: world.agentId, conversationId: task.workroom_conversation_id, taskId: task.id })]);
    });

    it("lets go of a question that one to someone else takes the place of, and of what was said there for the one no longer asked", async () => {
      const { task, run } = await taskFor(world.agent);
      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" });
      const [question] = await owing(second.id);
      const said = (await api.send(world.owner, task.ref, "Second, the v1 schema is gone.")).body.message;
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["question", "asked_chat"]);
      expect((await handed()).filter((need) => need.agentId === second.id).map((need) => need.causes)).toEqual([[question?.causeId, said.id]]);

      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "OK to drop v1?", waiting_replaces: question?.causeId });
      expect(await owing(second.id)).toEqual([]);
      expect(await settlementOf(second.id, question?.causeId ?? "")).toBe("replaced");
      expect(await owing(world.ownerId)).toEqual([expect.objectContaining({ reason: "question", kind: "answer" })]);
      expect((await handed()).filter((need) => need.agentId === second.id)).toEqual([]);
    });

    it("keeps what names the agent asked when a question to someone else takes the place of its own, and hands it as a mention (T-1779)", async () => {
      const { task, run } = await taskFor(world.agent);
      const ask = (whom: string, instead?: string) => api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: whom, waiting_note: "Which schema?", waiting_replaces: instead });
      await ask(second.handle);
      const [question] = await owing(second.id);
      const plain = (await api.send(world.owner, task.ref, "The v1 schema is gone.")).body.message;
      const named = (await api.send(world.owner, task.ref, `@${second.handle} have a look at the exporter too.`)).body.message;
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["question", "asked_chat", "mention"]);
      // While it is asked, that is what it is told it was woken for, and all of it is one delivery.
      const deliver = () => composeDelivery(database.db, second, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
      const asked = await deliver();
      expect(asked?.causesHere).toEqual([question?.causeId, plain.id, named.id]);
      expect(asked?.text).toContain("Woken by: a Task that waits for your answer.");

      await ask(world.owner.handle, question?.causeId);
      expect(await settlementOf(second.id, plain.id)).toBe("replaced");
      expect(await owing(second.id)).toEqual([expect.objectContaining({ reason: "mention", causeId: named.id })]);
      expect((await handed()).filter((need) => need.agentId === second.id).map((need) => need.causes)).toEqual([[named.id]]);
      const after = await deliver();
      expect(after?.causesHere).toEqual([named.id]);
      expect(after?.text).toContain("Woken by: a mention.");
    });

    it("hands the agent asked no more of a message that names it once the turn that was given it and answered ended well (T-1779)", async () => {
      const { task, run } = await taskFor(world.agent);
      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" });
      const named = (await api.send(world.owner, task.ref, `@${second.handle} have a look at the exporter too.`)).body.message;
      const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: task.workroom_conversation_id }));
      const delivery = await composeDelivery(database.db, second, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
      if (delivery === undefined) throw new Error("nothing to deliver");
      const answered = await api.answerTask(elsewhere.asRun, task.ref, { answer: "v2." }, { upToSeq: named.conv_seq });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(await owing(second.id)).toEqual([expect.objectContaining({ reason: "mention", causeId: named.id })]);

      await inTx((tx) => acknowledgeDeliveries(tx, second.id, { [task.workroom_conversation_id]: pendingOf(delivery) }, { markRead: true, runId: elsewhere.id }));
      expect(await owing(second.id)).toEqual([]);
      expect((await handed()).filter((need) => need.agentId === second.id)).toEqual([]);
    });

    it("moves what the Task's assignee owed to whoever has it next, and lets go of its changes once it is closed", async () => {
      const { task } = await taskFor(world.agent);
      await api.send(world.owner, task.ref, "Use the staging bucket.");
      // Being given the Task and its brief, then what the owner said there.
      expect((await owing(world.agentId)).map((row) => row.reason)).toEqual(["task_change", "task_change", "workroom"]);
      expect((await handed()).map((need) => need.taskId)).toEqual([task.id]);

      // What the first owed, and being given the Task.
      expect((await api.updateTask(world.owner, task.ref, { assignee: second.handle })).status).toBe(200);
      expect(await owing(world.agentId)).toEqual([]);
      expect((await owing(second.id)).map((row) => row.reason).toSorted()).toEqual(["task_change", "task_change", "task_change", "workroom"]);
      expect(await handed()).toEqual([expect.objectContaining({ agentId: second.id, taskId: task.id })]);

      expect((await api.updateTask(world.owner, task.ref, { status: "canceled" })).status).toBe(200);
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["workroom"]);
    });

    it("gives back what was handed on when the Task comes back to whoever had it, and keeps settled what was done", async () => {
      const { task, run } = await taskFor(world.agent);
      // A turn was given the Task and its brief; what the owner says next is still owed.
      const given = await owing(world.agentId);
      await turnEnded(world.agentId, task.workroom_conversation_id, await lastSeq(task.workroom_conversation_id), run.id);
      const said = (await api.send(world.owner, task.ref, "Use the staging bucket.")).body.message;

      // To the other agent and back, neither having had a turn there.
      expect((await api.updateTask(world.owner, task.ref, { assignee: second.handle })).status).toBe(200);
      expect((await api.updateTask(world.owner, task.ref, { assignee: world.agent.handle })).status).toBe(200);
      expect(await owing(second.id)).toEqual([]);
      const back = await owing(world.agentId);
      expect(back.filter((row) => row.reason === "workroom")).toEqual([expect.objectContaining({ causeId: said.id })]);
      // Being given the Task, by each handover.
      expect(back.filter((row) => row.reason === "task_change")).toHaveLength(2);
      for (const row of given) expect(await settlementOf(world.agentId, row.causeId)).toBe("given");
    });

    it("hands an agent another agent's mention it read from elsewhere: reading settles nothing", async () => {
      const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: world.channelId }));
      const named = (await api.send(elsewhere.asRun, channel, { content: `@${world.agent.handle} the importer is yours`, force: true })).body.message;

      const dm = (await api.send(world.owner, `@${world.agent.handle}`, "hi")).body.message;
      const away = await inTx((tx) => startRun(tx, world, { targetConversationId: dm.conversation_id }));
      expect((await api.read(away.asRun, channel)).status).toBe(200);
      expect(await handed()).toEqual(expect.arrayContaining([{ agentId: world.agentId, conversationId: world.channelId, taskId: null, causes: [named.id] }]));

      // Its delivery starts at the mention, though the agent's read position is past it.
      const delivery = await deliverTurn(world.agent, world.channelId, true);
      expect(delivery.seen.flatMap((place) => place.messages.map((message) => message.id))).toContain(named.id);
      expect(await settlementOf(world.agentId, named.id)).toBe("given");
    });

    it("hands again what a turn read where it serves and failed before it ended (T-1136:38, 1)", async () => {
      const sent = (await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`)).body.message;
      const serving = await inTx((tx) => startRun(tx, world, { targetConversationId: world.channelId }));
      expect((await api.read(serving.asRun, channel)).status).toBe(200);
      // Not handed to the turn that has it, while it is in flight.
      expect(await handed()).toEqual([]);
      // The Run crashed with no turn ended: nothing settled the mention.
      await database.db.update(runs).set({ status: "failed", endedAt: new Date() }).where(eq(runs.id, serving.id));
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "mention", causeId: sent.id })]);
      expect(await handed()).toEqual([expect.objectContaining({ conversationId: world.channelId, causes: [sent.id] })]);

      // Given up on, or stopped: what it was handed counts as given, so one message cannot wake the agent forever.
      await deliverTurn(world.agent, world.channelId, false);
      expect(await settlementOf(world.agentId, sent.id)).toBe("given");
      expect(await handed()).toEqual([]);
    });

    it("lets a turn go of what its Run read where it serves once the turn ends well, not before", async () => {
      const serving = await inTx((tx) => startRun(tx, world, { targetConversationId: world.channelId }));
      const first = (await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`)).body.message;
      expect((await api.read(serving.asRun, channel)).status).toBe(200);
      // Said while the turn is under way, and read by it: not handed to it again, and still owed until the turn ends well,
      // never shown it in a delivery.
      expect(await handed()).toEqual([]);
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ causeId: first.id })]);
      await inTx((tx) => acknowledgeDeliveries(tx, world.agentId, {}, { markRead: true, runId: serving.id }));
      expect(await settlementOf(world.agentId, first.id)).toBe("read");
      expect(await handed()).toEqual([]);
    });

    it("lets a turn go only of what it was shown: what did not fit is handed again (T-1136:38, 2)", async () => {
      const dm = (await api.send(world.owner, `@${world.agent.handle}`, textOf(3_500))).body.message;
      const middle = (await api.send(world.owner, `@${world.agent.handle}`, textOf(3_500, "ipsum "))).body.message;
      const third = (await api.send(world.owner, `@${world.agent.handle}`, textOf(3_500, "dolor "))).body.message;
      const first = await deliverTurn(world.agent, dm.conversation_id, true);
      expect(first.seen.flatMap((place) => place.messages.map((message) => message.id))).toEqual([dm.id, middle.id]);
      // Given only up to what it was shown, though the scan went past it (T-1136:44, 2).
      expect(first.pending.delivered).toBe(middle.conv_seq);
      expect(await settlementOf(world.agentId, dm.id)).toBe("given");
      expect(await settlementOf(world.agentId, third.id)).toBeNull();
      expect(await handed()).toEqual([expect.objectContaining({ conversationId: dm.conversation_id, causes: [third.id] })]);

      // The next delivery starts at it.
      const next = await deliverTurn(world.agent, dm.conversation_id, true);
      expect(next.seen.flatMap((place) => place.messages.map((message) => message.id))).toEqual([third.id]);
      expect(await handed()).toEqual([]);
    });

    it("lets a turn go of a message too long for any delivery, which it was told where to read", async () => {
      const long = (await api.send(world.owner, `@${world.agent.handle}`, textOf(5_000))).body.message;
      const delivery = await deliverTurn(world.agent, long.conversation_id, true);
      expect(delivery.seen.flatMap((place) => place.messages)).toEqual([]);
      expect(delivery.text).toContain(`pier read`);
      expect(delivery.pending.announced).toEqual([{ id: long.id, delivery: long.conv_seq }]);
      expect(await settlementOf(world.agentId, long.id)).toBe("given");
      expect(await handed()).toEqual([]);
    });

    it("hands nobody what lies past the limit on hops, and stores it", async () => {
      const deep = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: world.channelId, wakeDepth: DEFAULT_WAKE_DEPTH_LIMIT - 1 }));
      const named = (await api.send(deep.asRun, channel, { content: `@${world.agent.handle} over to you`, force: true })).body.message;
      const [stored] = await database.db.select({ depth: messages.wakeDepth }).from(messages).where(eq(messages.id, named.id));
      expect(stored?.depth).toBe(DEFAULT_WAKE_DEPTH_LIMIT);
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "mention", causeId: named.id })]);
      expect(await handed()).toEqual([]);
    });

    it("stores no message whose record of who owes a response to it fails, nor the reverse (T-1136:38, 1)", async () => {
      await database.db.execute(sql.raw(`CREATE OR REPLACE FUNCTION obligations_fail_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'recording failed for the test'; END $$`));
      await database.db.execute(
        sql.raw(`CREATE TRIGGER obligations_fail_for_test BEFORE INSERT ON obligations FOR EACH ROW
          WHEN (NEW.debtor_id = '${world.agentId}') EXECUTE FUNCTION obligations_fail_for_test()`),
      );
      try {
        const before = await lastSeq(world.channelId);
        const sent = await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`);
        expect(sent.status).toBe(500);
        expect(await lastSeq(world.channelId)).toBe(before);
      } finally {
        await database.db.execute(sql.raw("DROP TRIGGER obligations_fail_for_test ON obligations"));
        await database.db.execute(sql.raw("DROP FUNCTION obligations_fail_for_test()"));
      }
    });

    it("hands a person's reply where a Task reports to that Task, once, however often the reply is sent (T-1097)", async () => {
      const topic = (await api.send(world.owner, channel, "Deploy it if no issues")).body.message;
      const task = (await api.createTask(world.owner, { title: "Deploy #4691", assignee: world.agent.handle, from_message: { target: channel, seq: topic.conv_seq } })).body.task;
      const run = await inTx((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      // The other agent follows the thread, and has said nothing there since the question.
      await api.send(second, `${channel}:${topic.conv_seq}`, { content: "I can review it.", force: true });
      await api.updateTask(run.asRun, task.ref, { status: "in_progress" });
      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "Merge as is?" });

      const reply = (await api.send(world.owner, `${channel}:${topic.conv_seq}`, { content: "just merge it", idempotency_key: "answer-1" })).body.message;
      const again = (await api.send(world.owner, `${channel}:${topic.conv_seq}`, { content: "just merge it", idempotency_key: "answer-1" })).body.message;
      expect(again.id).toBe(reply.id);
      const carried = await database.db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
        .orderBy(asc(messages.convSeq));
      const owed = await owing(world.agentId);
      expect(owed.filter((row) => row.reason === "report_reply")).toEqual([
        expect.objectContaining({ conversationId: task.workroom_conversation_id, causeId: carried.at(-1)?.id }),
      ]);
      expect(await owing(second.id)).toEqual([]);
      expect((await handed()).filter((need) => need.agentId === second.id)).toEqual([]);
    });

    it("puts the questions Tasks wait on when it is deployed on record, given when a turn was given them", async () => {
      const { task, run } = await taskFor(world.agent);
      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" });
      const [question] = await owing(second.id);
      const backfill = (await readFile(join(MIGRATIONS_FOLDER, "0056_obligations.sql"), "utf8")).split("--> statement-breakpoint").at(-1) ?? "";
      expect(backfill).toContain('INSERT INTO "obligations"');
      const replay = async () => {
        await database.db.delete(obligations).where(eq(obligations.taskId, task.id));
        await database.db.execute(sql.raw(backfill));
        return owing(second.id);
      };

      expect(await replay()).toEqual([expect.objectContaining({ reason: "question", kind: "answer", causeId: question?.causeId, given: null })]);
      await turnEnded(second.id, task.workroom_conversation_id, await lastSeq(task.workroom_conversation_id));
      expect(await replay()).toEqual([expect.objectContaining({ reason: "question", causeId: question?.causeId, given: expect.any(Date) })]);
    });

    it("shows a thread's first reply that calls on the agent, however many came after it or however long it is (T-1136:44, 1)", async () => {
      for (const later of [6, 0]) {
        const topic = (await api.send(world.owner, channel, `Root with ${later} replies after the mention`)).body.message;
        const target = `${channel}:${topic.conv_seq}`;
        const mention = `@${world.agent.handle} first ${later === 0 ? textOf(5_000) : "short"}`;
        const first = (await api.send(world.owner, target, { content: mention, force: true })).body.message;
        for (let reply = 0; reply < later; reply += 1) await api.send(second, target, { content: `context ${reply}`, force: true });

        const delivery = await deliverTurn(world.agent, first.conversation_id, true);
        const shown = delivery.seen.flatMap((place) => place.messages.map((message) => message.id));
        const announced = (delivery.pending.announced ?? []).map((each) => each.id);
        expect([...shown, ...announced]).toContain(first.id);
        expect(await settlementOf(world.agentId, first.id)).toBe("given");
        expect((await handed()).filter((need) => need.conversationId === first.conversation_id)).toEqual([]);
      }
    });

    it("gives a turn only what it was shown, so a turn that fails on what did not fit waits and gives up as any (T-1136:44, 2)", async () => {
      const said: { id: string; conv_seq: number; conversation_id: string }[] = [];
      for (const word of ["lorem ", "ipsum ", "dolor "]) said.push((await api.send(world.owner, `@${world.agent.handle}`, textOf(3_500, word))).body.message);
      const [, middle, third] = said;
      if (middle === undefined || third === undefined) throw new Error("three messages were sent");
      const dm = third.conversation_id;
      const firstTurn = await deliverTurn(world.agent, dm, true);
      expect(firstTurn.pending.delivered).toBe(middle.conv_seq);
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ causeId: third.id })]);
      // The report of that turn's end, repeated, does not settle what the next one is given.
      await inTx((tx) => acknowledgeDeliveries(tx, world.agentId, { [dm]: pendingOf(firstTurn) }, { markRead: true }));
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ causeId: third.id })]);

      const now = new Date();
      const policy = { giveUpAfterFailures: 5, backoffBaseMs: 15_000, backoffMaxMs: 600_000, wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT };
      for (let failure = 1; failure <= 5; failure += 1) {
        const need = (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).find((each) => each.agentId === world.agentId && each.conversationId === dm);
        if (need === undefined) throw new Error(`nothing handed before failure ${failure}`);
        const delivery = await composeDelivery(database.db, world.agent, dm, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true, ...(need.retry === undefined ? {} : { retry: need.retry }) });
        if (delivery === undefined) throw new Error(`nothing delivered at failure ${failure}`);
        expect(delivery.seen.flatMap((place) => place.messages.map((message) => message.id))).toContain(third.id);
        const run = await inTx((tx) => startRun(tx, world, { targetConversationId: dm, turnFrom: delivery.from, pendingDeliveries: { [dm]: pendingOf(delivery) } }));
        const ended = await inTx((tx) => endRun(tx, run.id, "failed", now));
        if (ended === undefined) throw new Error("the Run ended");
        await inTx(async (tx) => {
          await keepForRetry(tx, ended, "failed");
          await recordFailure(tx, ended, "failed", policy, now);
        });
        if (failure === 1) expect((await waitsAfterFailures(database.db, now, DEFAULT_WAKE_DEPTH_LIMIT))(need)).toEqual(new Date(now.getTime() + 15_000));
      }
      // Given up: what the turns were given counts as given, and the owner is told.
      expect(await settlementOf(world.agentId, third.id)).toBe("given");
      expect(await handed()).toEqual([]);
      const [told] = await database.db
        .select({ content: messages.content, mentions: messages.mentions })
        .from(messages)
        .where(and(eq(messages.conversationId, dm), eq(messages.kind, "event")))
        .orderBy(sql`${messages.convSeq} DESC`)
        .limit(1);
      expect(told?.content).toContain("Run failed 5 times in a row");
      expect(told?.mentions).toContain(world.owner.id);
    });

    it("withdraws what watching or following alone brought once the agent stops, and keeps what names it (T-1136:44, 5)", async () => {
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const topic = (await api.send(world.owner, channel, "Deploy when the checks pass")).body.message;
      const named = (await api.send(world.owner, channel, `@${world.agent.handle} and you look at the importer`)).body.message;
      expect((await api.watch(world.agent, channel, false)).status).toBe(200);
      expect(await settlementOf(world.agentId, topic.id)).toBe("withdrawn");
      expect(await handed()).toEqual([expect.objectContaining({ conversationId: world.channelId, causes: [named.id] })]);
      // Watching again brings what is said from then on, not what was withdrawn.
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      expect(await handed()).toEqual([expect.objectContaining({ conversationId: world.channelId, causes: [named.id] })]);

      const other = (await api.send(world.owner, channel, "Another topic")).body.message;
      const target = `${channel}:${other.conv_seq}`;
      expect((await api.send(world.agent, target, { content: "I'll follow this.", force: true })).status).toBe(201);
      const reply = (await api.send(world.owner, target, "New reply")).body.message;
      expect(await owing(world.agentId)).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "follower", causeId: reply.id })]));
      expect((await api.watch(world.agent, target, false)).status).toBe(200);
      expect(await settlementOf(world.agentId, reply.id)).toBe("withdrawn");
      expect((await handed()).filter((need) => need.conversationId === reply.conversation_id)).toEqual([]);
    });

    it("withdraws what watching alone brought once the agent is taken out of the channel, and keeps what names it", async () => {
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const topic = (await api.send(world.owner, channel, "Deploy when the checks pass")).body.message;
      const named = (await api.send(world.owner, channel, `@${world.agent.handle} and you look at the importer`)).body.message;
      const removal = await api.call(world.owner.token, "DELETE", `/api/channels/${encodeURIComponent(world.channelName)}/members/${world.agent.handle}`);
      expect(removal.status).toBe(200);
      expect(await settlementOf(world.agentId, topic.id)).toBe("withdrawn");
      // A public channel is still seen from outside it: what names the agent is still its to answer.
      expect(await settlementOf(world.agentId, named.id)).toBeNull();
      expect(await handed()).toEqual([expect.objectContaining({ conversationId: world.channelId, causes: [named.id] })]);
    });
  });
}
