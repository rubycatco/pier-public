import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { MIGRATIONS_FOLDER } from "../db/migrations.ts";
import { conversations, messages, obligations } from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../runs/wake.ts";
import { quietly } from "./settle.ts";
import { compareInSnapshot, createObligationShadow, type Diff } from "./shadow.ts";

/**
 * Who owes whom a response (T-1136), recorded beside the wake rules and compared with them: through the API as the
 * server wires it, on PGlite with the other unit tests and on a real Postgres server with `pnpm test:pg`. Each case
 * replays a kind of message that went unheard or was heard twice before (D-69, T-1097), and checks both ways agree on
 * whom to hand it to, or differ only as meant: a message an agent read from elsewhere is still owed.
 */
/** The one difference meant for an agent asked a question in a workroom: the old rules count what was said there before it. */
const beforeQuestion = (conversationId: string) => expect.objectContaining({ side: "old_only", cls: "before_question", conversationId, sameTurn: true });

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
  /** The differences about this test's agents: the database holds every test's worlds. */
  let ours: ReadonlySet<string> = new Set();
  const differences = async (): Promise<Diff[]> =>
    (await inTx((tx) => compareInSnapshot(tx, DEFAULT_WAKE_DEPTH_LIMIT))).filter((diff) => ours.has(diff.agentId));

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

  /** A turn of the agent's that was given the conversation up to `seq` ended well. */
  const turnEnded = (agentId: string, conversationId: string, seq: number, runId?: string) =>
    inTx((tx) =>
      acknowledgeDeliveries(tx, agentId, { [conversationId]: { delivered: seq, read: { from: 0, to: seq } } }, { markRead: true, ...(runId === undefined ? {} : { runId }) }),
    );

  describe(`who owes whom a response, beside the wake rules, ${where}`, () => {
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

    it("agrees on a mention, and both let go of it once a turn was given it", async () => {
      const sent = (await api.send(world.owner, channel, `@${world.agent.handle} can you look at the importer?`)).body.message;
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "mention", kind: "turn", causeId: sent.id })]);
      expect(await differences()).toEqual([]);

      await turnEnded(world.agentId, world.channelId, sent.conv_seq);
      expect(await owing(world.agentId)).toEqual([]);
      expect(await settlementOf(world.agentId, sent.id)).toBe("given");
      expect(await differences()).toEqual([]);
    });

    it("agrees on a watched channel and a followed thread, and on nobody for a broadcast", async () => {
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const topic = (await api.send(world.owner, channel, "Deploy when the checks pass")).body.message;
      expect(await owing(world.agentId)).toEqual([expect.objectContaining({ reason: "watched", causeId: topic.id })]);
      expect(await owing(second.id)).toEqual([]);
      expect(await differences()).toEqual([]);

      const answer = (await api.send(world.agent, `${channel}:${topic.conv_seq}`, { content: "Will do.", force: true })).body.message;
      const reply = (await api.send(world.owner, `${channel}:${topic.conv_seq}`, "thanks")).body.message;
      expect((await owing(world.agentId)).map((row) => row.reason)).toEqual(["follower"]);
      expect(await settlementOf(world.agentId, topic.id)).toBe("answered");
      expect(answer.conv_seq).toBeLessThan(reply.conv_seq);
      // Answered in its thread, the topic is settled at once; the old rules let go of it when the turn that answered ends.
      expect(await differences()).toEqual([expect.objectContaining({ side: "old_only", cls: "settled:answered", causeId: topic.id, sameTurn: false })]);
      await turnEnded(world.agentId, world.channelId, topic.conv_seq);
      expect(await differences()).toEqual([]);
    });

    it("keeps a question to an agent owed when the agent reads it from elsewhere, as the wake rules have since T-467 (D-69)", async () => {
      const { task, run } = await taskFor(world.agent);
      expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" })).status).toBe(200);
      const asked = await owing(second.id);
      expect(asked).toEqual([expect.objectContaining({ reason: "question", kind: "answer", conversationId: task.workroom_conversation_id, given: null })]);
      // The old rules call the asked agent for the brief too; the record, for the question. Both hand it the workroom.
      expect(await differences()).toEqual([beforeQuestion(task.workroom_conversation_id)]);

      // The asked agent looks at the Task from a Run of its own elsewhere: the question is still owed, both ways.
      const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: world.channelId }));
      expect((await api.read(elsewhere.asRun, task.ref)).status).toBe(200);
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["question"]);
      expect(await differences()).toEqual([beforeQuestion(task.workroom_conversation_id)]);

      // Given in a turn of that session, it is no longer handed over, but owed until answered.
      await turnEnded(second.id, task.workroom_conversation_id, await lastSeq(task.workroom_conversation_id), elsewhere.id);
      expect(await owing(second.id)).toEqual([expect.objectContaining({ reason: "question", given: expect.any(Date) })]);
      expect(await differences()).toEqual([]);

      const seen = { upToSeq: await lastSeq(task.workroom_conversation_id) };
      expect((await api.answerTask(elsewhere.asRun, task.ref, { answer: "The v2 schema." }, seen)).status).toBe(200);
      expect(await owing(second.id)).toEqual([]);
      expect(await settlementOf(second.id, asked[0]?.causeId ?? "")).toBe("answered");
      // The answer is for whoever has the Task to hear of.
      expect((await owing(world.agentId)).map((row) => row.reason)).toContain("task_change");
      expect(await differences()).toEqual([]);
    });

    it("lets go of a question asked anew of someone else, and of what was said there for the one no longer asked", async () => {
      const { task, run } = await taskFor(world.agent);
      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: second.handle, waiting_note: "Which schema?" });
      const [question] = await owing(second.id);
      await api.send(world.owner, task.ref, "Second, the v1 schema is gone.");
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["question", "asked_chat"]);
      expect(await differences()).toEqual([beforeQuestion(task.workroom_conversation_id)]);

      await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "OK to drop v1?" });
      expect(await owing(second.id)).toEqual([]);
      expect(await settlementOf(second.id, question?.causeId ?? "")).toBe("replaced");
      expect(await owing(world.ownerId)).toEqual([expect.objectContaining({ reason: "question", kind: "answer" })]);
      expect(await differences()).toEqual([]);
    });

    it("moves what the Task's assignee owed to whoever has it next, and lets go of its changes once it is closed", async () => {
      const { task } = await taskFor(world.agent);
      await api.send(world.owner, task.ref, "Use the staging bucket.");
      // Being given the Task and its brief, then what the owner said there.
      expect((await owing(world.agentId)).map((row) => row.reason)).toEqual(["task_change", "task_change", "workroom"]);
      expect(await differences()).toEqual([]);

      // What the first owed, and being given the Task.
      expect((await api.updateTask(world.owner, task.ref, { assignee: second.handle })).status).toBe(200);
      expect(await owing(world.agentId)).toEqual([]);
      expect((await owing(second.id)).map((row) => row.reason).toSorted()).toEqual(["task_change", "task_change", "task_change", "workroom"]);
      expect(await differences()).toEqual([]);

      expect((await api.updateTask(world.owner, task.ref, { status: "canceled" })).status).toBe(200);
      expect((await owing(second.id)).map((row) => row.reason)).toEqual(["workroom"]);
      expect(await differences()).toEqual([]);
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
      expect(await differences()).toEqual([]);
    });

    it("differs only as meant when an agent reads another agent's mention from elsewhere: it is still owed", async () => {
      const elsewhere = await inTx((tx) => startRun(tx, world, { agentId: second.id, targetConversationId: world.channelId }));
      const named = (await api.send(elsewhere.asRun, channel, { content: `@${world.agent.handle} the importer is yours`, force: true })).body.message;
      expect(await differences()).toEqual([]);

      const dm = (await api.send(world.owner, `@${world.agent.handle}`, "hi")).body.message;
      const away = await inTx((tx) => startRun(tx, world, { targetConversationId: dm.conversation_id }));
      expect((await api.read(away.asRun, channel)).status).toBe(200);
      expect(await differences()).toEqual(
        expect.arrayContaining([expect.objectContaining({ side: "new_only", cls: "read_elsewhere", agentId: world.agentId, causeId: named.id })]),
      );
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
      expect(await differences()).toEqual([]);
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

    it("logs a difference once when it appears and once when it is gone, with ids and codes only", async () => {
      const lines: Record<string, unknown>[] = [];
      const shadow = createObligationShadow({ db: database.db, wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, write: (line) => lines.push(line) });
      const ourLines = () => lines.filter((line) => ours.has(String(line.agent_id)));
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const topic = (await api.send(world.owner, channel, "Deploy when the checks pass")).body.message;
      await api.send(world.agent, `${channel}:${topic.conv_seq}`, { content: "Will do.", force: true });

      await shadow.compareNow();
      await shadow.compareNow();
      const appeared = expect.objectContaining({ event: "obligation_diff", side: "old_only", class: "settled:answered", conversation_id: world.channelId, cause_id: topic.id, same_turn: false });
      expect(ourLines()).toEqual([appeared]);

      await turnEnded(world.agentId, world.channelId, topic.conv_seq);
      await shadow.compareNow();
      expect(ourLines()).toEqual([appeared, expect.objectContaining({ event: "obligation_diff_gone", class: "settled:answered", cause_id: topic.id, comparisons: 2 })]);
      expect(JSON.stringify(ourLines())).not.toMatch(/Deploy|Will do/);
    });

    it("leaves the write that records to go on when recording fails", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const after = await inTx(async (tx) => {
          await quietly(tx, "a failing test", async (savepoint) => {
            await savepoint.execute(sql`SELECT 1 / 0`);
          });
          return ((await tx.execute(sql`SELECT 1 AS "one"`)) as { readonly rows: readonly { readonly one: number }[] }).rows;
        });
        expect(after).toEqual([{ one: 1 }]);
        expect(logged).toHaveBeenCalledOnce();
      } finally {
        logged.mockRestore();
      }
    });
  });
}
