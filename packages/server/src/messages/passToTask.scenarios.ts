import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, conversations, messages, readStates } from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";
import { passToTask, reportAbove, ReportMovedError, retryWhenReportMoves } from "./passToTask.ts";

/**
 * A person's reply in a thread where a Task reports, passed to that Task (T-1097, passToTask.ts), through the API as
 * the server wires it: on PGlite with the other unit tests, and on a real Postgres server with `pnpm test:pg`.
 */
export function describePassToTask(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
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

  /** The events that carried replies into the Task's workroom, oldest first. */
  const carried = (task: TaskDto) =>
    database.db
      .select({ id: messages.id, convSeq: messages.convSeq, content: messages.content, metadata: messages.metadata, senderId: messages.senderId, wakeDepth: messages.wakeDepth })
      .from(messages)
      .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`${messages.metadata} ? 'passed_reply'`))
      .orderBy(asc(messages.convSeq));

  /** The `conv_seq`s that need the agent in the conversation, and the Task whose Run serves them. */
  async function needing(agentId: string, conversationId: string): Promise<{ readonly seqs: number[]; readonly taskId: string | null }> {
    const need = (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).find((found) => found.agentId === agentId && found.conversationId === conversationId);
    return { seqs: need?.causes.map((cause) => cause.convSeq) ?? [], taskId: need?.taskId ?? null };
  }

  const passedTo = async (messageId: string): Promise<unknown> => {
    const [row] = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, messageId));
    return row?.metadata.passed_to_task;
  };

  async function following(actorId: string, conversationId: string): Promise<boolean | undefined> {
    const [state] = await database.db
      .select({ following: readStates.following })
      .from(readStates)
      .where(and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId)));
    return state?.following;
  }

  describe(`a person's reply where a Task reports, ${where}`, () => {
    let world: Workspace;
    let channel: string;
    /** The channel's message the Tasks are made from, and the thread their reports go to. */
    let topicSeq: number;
    let thread: string;
    let threadId: string;

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
      topicSeq = (await api.send(world.owner, channel, "Deploy it if no issues")).body.message.conv_seq;
      thread = `${channel}:${topicSeq}`;
    });

    /** A Task made from the topic for `assignee`, with a Run of its own, at work on it. */
    async function taskFromTopic(title: string, assignee: { readonly handle: string } = world.agent) {
      const task = (await api.createTask(world.owner, { title, assignee: assignee.handle, from_message: { target: channel, seq: topicSeq } })).body.task;
      const [made] = await database.db
        .select({ id: conversations.id })
        .from(conversations)
        .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
        .where(and(eq(conversations.kind, "thread"), eq(messages.conversationId, world.channelId), eq(messages.convSeq, topicSeq)));
      threadId = made?.id ?? "";
      const run = await inTx((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      if (assignee.handle === world.agent.handle) expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
      return { task, run };
    }

    const ask = async (task: TaskDto, run: { readonly asRun: { readonly token: string; readonly runId: string } }) =>
      expect(
        (await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "Merge as is?" }))
          .status,
      ).toBe(200);

    const reply = async (content: string, options: { readonly key?: string } = {}) => {
      const sent = await api.send(world.owner, thread, { content, ...(options.key === undefined ? {} : { idempotency_key: options.key }) });
      expect(sent.status).toBe(201);
      return sent.body.message;
    };

    const otherAgent = (): Promise<TestActor> =>
      inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude" });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });

    it("goes to the Task whose question it answers, as said in its workroom, and wakes nobody in the thread, then or later", async () => {
      const { task, run } = await taskFromTopic("Deploy #4691");
      await ask(task, run);

      const answer = await reply("too long, just merge it and deploy plz");
      expect(answer.receipts).toEqual([expect.objectContaining({ actor_id: world.agentId, state: "pending" })]);
      expect(await passedTo(answer.id)).toBe(task.id);
      const [event, ...more] = await carried(task);
      expect(more).toEqual([]);
      expect(event).toMatchObject({ senderId: world.ownerId, wakeDepth: 0, metadata: { by_server: true, passed_reply: answer.id } });
      expect(event?.content).toContain(`@${world.owner.handle} replied in ${thread}:${answer.conv_seq}, under this Task's question there`);
      expect(event?.content).toContain("> too long, just merge it and deploy plz");

      // Its Task's Run hears it, once, as what a person said in its workroom: the T-397 line says it is no answer yet.
      expect(await needing(world.agentId, task.workroom_conversation_id)).toEqual({ seqs: [event?.convSeq], taskId: task.id });
      expect(await needing(world.agentId, threadId)).toEqual({ seqs: [], taskId: null });
      const delivery = await composeDelivery(database.db, { id: world.agentId, handle: world.agent.handle }, task.workroom_conversation_id, {
        wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT,
        firstOfRun: false,
      });
      expect(delivery?.text).toContain("Woken by: a person's reply where your Task reports.");
      expect(delivery?.text).toContain(`@${world.owner.handle} wrote [${event?.convSeq}] after ${task.ref} asked them. A message is not an answer`);
      expect(delivery?.causes).toEqual([event?.id, answer.id]);

      // The Task's Run answers in the thread, which makes the agent follow it: the reply passed on still wakes nothing there.
      expect((await api.send(run.asRun, thread, { content: "Merging now.", force: true })).status).toBe(201);
      expect(await following(world.agentId, threadId)).toBe(true);
      expect(await needing(world.agentId, threadId)).toEqual({ seqs: [], taskId: null });

      // A turn that was given the event in full and ended well has read the reply too.
      await inTx((tx) =>
        acknowledgeDeliveries(tx, world.agentId, { [task.workroom_conversation_id]: { delivered: event?.convSeq ?? 0, read: { from: 0, to: event?.convSeq ?? 0 } } }, { markRead: true, receipts: new Set() }),
      );
      const shown = (await api.read(world.owner, thread)).body.messages.find((message) => message.id === answer.id);
      expect(shown?.receipts).toEqual([expect.objectContaining({ actor_id: world.agentId, state: "read" })]);
    });

    it("goes to the Task asking it over the thread's followers, who keep it unread, unless another agent spoke since the question", async () => {
      const { task, run } = await taskFromTopic("Deploy #4691");
      const helper = await otherAgent();
      expect((await api.send(helper, thread, { content: "CI is slow today.", force: true })).status).toBe(201);
      await ask(task, run);
      // Whoever has the Task adds a word from elsewhere: still its question.
      expect((await api.send(world.agent, thread, { content: "Details are in the Task.", force: true })).status).toBe(201);

      const answer = await reply("merge as is");
      expect(await passedTo(answer.id)).toBe(task.id);
      expect(await needing(helper.id, threadId)).toEqual({ seqs: [], taskId: null });
      expect(await needing(world.agentId, threadId)).toEqual({ seqs: [], taskId: null });
      expect((await needing(world.agentId, task.workroom_conversation_id)).taskId).toBe(task.id);

      // Another agent speaks after the question: the next reply is for the thread again.
      const helperSaid = await api.send(helper, thread, { content: "I can merge it.", force: true });
      expect(helperSaid.status).toBe(201);
      const next = await reply("ok, thanks");
      expect(await passedTo(next.id)).toBeUndefined();
      expect(await carried(task)).toHaveLength(1);
      expect((await needing(world.agentId, threadId)).seqs).toEqual([next.conv_seq]);
    });

    it("falls back to the Task that reported last when it would wake no agent, open or closed, and not when one follows", async () => {
      const { task } = await taskFromTopic("Deploy #4691");
      const holdOn = await reply("Hold on");
      expect(await passedTo(holdOn.id)).toBe(task.id);
      const [first] = await carried(task);
      expect(first?.content).toContain("under this Task's report there");

      expect((await api.updateTask(world.owner, task.ref, { status: "done", result: "Deployed." })).status).toBe(200);
      const deployed = await reply("deployed ？");
      expect(await passedTo(deployed.id)).toBe(task.id);
      const [, second] = await carried(task);
      expect((await needing(world.agentId, task.workroom_conversation_id)).seqs).toContain(second?.convSeq);

      // The agent follows the thread once it speaks there from elsewhere: then it hears replies there, as before.
      expect((await api.send(world.agent, thread, { content: "It is live.", force: true })).status).toBe(201);
      const thanks = await reply("thanks");
      expect(await passedTo(thanks.id)).toBeUndefined();
      expect((await needing(world.agentId, threadId)).seqs).toEqual([thanks.conv_seq]);
    });

    it("is not passed when it names someone, or when whoever has the Task may not hear it", async () => {
      const { task } = await taskFromTopic("Deploy #4691");
      const named = await reply(`@${world.agent.handle} go ahead`);
      expect(await passedTo(named.id)).toBeUndefined();
      expect((await needing(world.agentId, threadId)).seqs).toEqual([named.conv_seq]);

      await database.db.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, world.agentId));
      expect(await passedTo((await reply("anyone?")).id)).toBeUndefined();
      await database.db.update(actors).set({ archivedAt: null }).where(eq(actors.id, world.agentId));

      await taskFromTopic("My own follow-up", world.owner);
      const toMyself = await reply("noted");
      expect(await passedTo(toMyself.id)).toBeUndefined();
      expect(await carried(task)).toEqual([]);
    });

    it("goes to the Task that reported last when two report in one thread, and once for a message sent again", async () => {
      const first = await taskFromTopic("Fix the cap");
      const second = await taskFromTopic("Deploy #4691");
      expect(await passedTo((await reply("which one first?")).id)).toBe(second.task.id);

      await ask(first.task, first.run);
      const again = await reply("merge as is", { key: "answer-1" });
      const resent = await api.send(world.owner, thread, { content: "merge as is", idempotency_key: "answer-1" });
      expect([resent.status, resent.body.message.id]).toEqual([200, again.id]);
      expect(await carried(first.task)).toHaveLength(1);
      expect(await carried(second.task)).toHaveLength(1);
    });

    it("is sent again from the start when another Task reported while it was being sent", async () => {
      const { task } = await taskFromTopic("Deploy #4691");
      const place = { id: threadId, kind: "thread" as const, rootKind: "channel", target: thread };
      const before = await inTx((tx) => reportAbove(tx, place));
      expect(before?.task.id).toBe(task.id);
      await taskFromTopic("Fix the cap");
      const said = { id: "00000000-0000-4000-8000-000000000000", convSeq: 99, content: "hm", mentions: [], metadata: {}, wakeDepth: 0 };
      await expect(inTx((tx) => passToTask(tx, world.owner, place, said, before))).rejects.toBeInstanceOf(ReportMovedError);

      let tries = 0;
      const sent = await retryWhenReportMoves(async () => {
        tries += 1;
        if (tries < 2) throw new ReportMovedError();
        return "sent";
      });
      expect([sent, tries]).toEqual(["sent", 2]);
      await expect(retryWhenReportMoves(() => Promise.reject(new ReportMovedError()))).rejects.toBeInstanceOf(ReportMovedError);
    });
  });
}
