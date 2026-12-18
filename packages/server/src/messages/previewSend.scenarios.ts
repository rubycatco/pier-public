import { count, eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SendPreviewResponse, TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import {
  actors,
  conversationMembers,
  conversations,
  messageReceipts,
  messages,
  obligations,
  pushDeliveries,
  readStates,
} from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, watchFromStart, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

/**
 * Whom a person's draft would be for (T-1137, previewSend.ts), through the API as the server wires it: on PGlite with
 * the other unit tests, and on a real Postgres server with `pnpm test:pg`. Every case previews a message, then sends
 * it, and holds the preview to the receipts the send recorded and to the agents the wake rules in force call on.
 */
export function describePreviewSend(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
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

  /** What a send writes, counted: a preview must leave every one of these as it was. */
  async function written(): Promise<Record<string, number>> {
    const rows = async (table: typeof messages | typeof messageReceipts | typeof obligations | typeof conversations | typeof conversationMembers | typeof readStates | typeof pushDeliveries) =>
      (await database.db.select({ n: count() }).from(table))[0]?.n ?? 0;
    const [seqs] = await database.db.select({ sum: sql<number>`coalesce(sum(${conversations.lastSeq}), 0)`.mapWith(Number) }).from(conversations);
    return {
      messages: await rows(messages),
      receipts: await rows(messageReceipts),
      obligations: await rows(obligations),
      conversations: await rows(conversations),
      lastSeqs: seqs?.sum ?? 0,
      members: await rows(conversationMembers),
      readStates: await rows(readStates),
      pushes: await rows(pushDeliveries),
    };
  }

  /** The agents the wake rules in force call on for the message, there or in the workroom a reply was carried to. */
  async function wokenBy(messageId: string): Promise<string[]> {
    const needs = await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT);
    return needs
      .filter((need) => need.causes.some((cause) => cause.id === messageId || cause.carries === messageId))
      .map((need) => need.agentId)
      .toSorted();
  }

  /**
   * Previews `content`, sends it, and checks that the preview stored nothing, named whom the receipts name but for
   * archived agents, and named the very agents that are called on. Returns the preview.
   */
  async function previewThenSend(caller: { readonly token: string }, target: string, content: string): Promise<SendPreviewResponse> {
    const before = await written();
    const previewed = await api.previewSend(caller, target, content);
    expect(previewed.status).toBe(200);
    expect(await written()).toEqual(before);

    const sent = await api.send(caller, target, content);
    expect(sent.status).toBe(201);
    const archived = new Set((await database.db.select({ id: actors.id }).from(actors).where(isNotNull(actors.archivedAt))).map((row) => row.id));
    const receipts = (sent.body.message.receipts ?? [])
      .filter((receipt) => !archived.has(receipt.actor_id))
      .map(({ actor_id, handle, kind }) => ({ actor_id, handle, kind }));
    expect(previewed.body.recipients).toEqual(receipts);
    const agents = previewed.body.recipients.filter((recipient) => recipient.kind === "agent").map((recipient) => recipient.actor_id);
    expect(await wokenBy(sent.body.message.id)).toEqual(agents.toSorted());
    return previewed.body;
  }

  describe(`whom a person's draft is for, ${where}`, () => {
    let world: Workspace;
    let channel: string;

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
    });

    const ask = async (task: TaskDto, run: { readonly asRun: { readonly token: string; readonly runId: string } }) =>
      expect(
        (await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.owner.handle, waiting_note: "Merge as is?" })).status,
      ).toBe(200);
    /** What the preview of a reply passed to the Task says: its agent, in that Task. */
    const passedTo = (task: TaskDto) => ({ recipients: [{ actor_id: world.agentId, handle: world.agent.handle, kind: "agent" }], task_ref: task.ref });

    describe("the seven replies T-1097 found calling on nobody (T-1097:24), each where it was said", () => {
      let topicSeq: number;
      let thread: string;

      beforeEach(async () => {
        topicSeq = (await api.send(world.owner, channel, "Deploy it if no issues")).body.message.conv_seq;
        thread = `${channel}:${topicSeq}`;
      });

      /** A Task made from the topic, reported in its thread, with a Run of its own at work on it. */
      async function taskFromTopic(title: string) {
        const task = (await api.createTask(world.owner, { title, assignee: world.agent.handle, from_message: { target: channel, seq: topicSeq } })).body.task;
        const run = await inTx((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
        expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
        return { task, run };
      }

      it("#heymoney:99:2: under the report of a Task in progress", async () => {
        const { task } = await taskFromTopic("Deploy #4691");
        expect(await previewThenSend(world.owner, thread, "Hold on")).toMatchObject(passedTo(task));
      });

      it("#heymoney:99:5 and 99:6: under a question its Task no longer waits on", async () => {
        const { task, run } = await taskFromTopic("Deploy #4691");
        await ask(task, run);
        expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
        expect(await previewThenSend(world.owner, thread, "too long, just merge it and deploy plz")).toMatchObject(passedTo(task));
        expect(await previewThenSend(world.owner, thread, "then plz investigate CI to see why it is so slow")).toMatchObject(passedTo(task));
      });

      it("#heymoney:84:3: to the Task waiting on its answer", async () => {
        const { task, run } = await taskFromTopic("Deploy #4652");
        await ask(task, run);
        expect(await previewThenSend(world.owner, thread, "then deploy it")).toMatchObject(passedTo(task));
      });

      it("goes to the Task that reported last, as soon as it has reported", async () => {
        const first = await taskFromTopic("Deploy #4691");
        expect(await previewThenSend(world.owner, thread, "Hold on")).toMatchObject(passedTo(first.task));
        const second = await taskFromTopic("Fix the cap");
        expect(await previewThenSend(world.owner, thread, "Hold on")).toMatchObject(passedTo(second.task));
      });

      it("#heymoney:85:6: to the last of three Tasks just made from the topic", async () => {
        await taskFromTopic("Plan the import");
        await taskFromTopic("Plan the export");
        const { task } = await taskFromTopic("Plan the sync");
        expect(await previewThenSend(world.owner, thread, "show me the plan before work on it")).toMatchObject(passedTo(task));
      });

      it("#heymoney:85:8 and 78:5: under the report of a Task that is done", async () => {
        const { task } = await taskFromTopic("Ship the plan");
        expect((await api.updateTask(world.owner, task.ref, { status: "done", result: "Shipped." })).status).toBe(200);
        expect(await previewThenSend(world.owner, thread, "let's have a doc to have the plan and arch")).toMatchObject(passedTo(task));
        expect(await previewThenSend(world.owner, thread, "deployed ？")).toMatchObject(passedTo(task));
      });
    });

    it("is for nobody in a channel nobody watches, until the draft names someone (#heymoney:51)", async () => {
      expect(await previewThenSend(world.owner, channel, "since CI budget is over, let's move all to selfhost aws runner")).toEqual({
        recipients: [],
        conversation_id: world.channelId,
      });
      const named = await previewThenSend(world.owner, channel, `@${world.agent.handle} since CI budget is over, move all to selfhost`);
      expect(named.recipients.map((recipient) => recipient.handle)).toEqual([world.agent.handle]);
    });

    it("is for whoever watches the channel, and in a thread there for whoever follows it, not for those watching", async () => {
      await watchFromStart(database.db, world.channelId, world.agentId);
      const watched = await previewThenSend(world.owner, channel, "Anything on fire?");
      expect(watched.recipients.map((recipient) => recipient.actor_id)).toEqual([world.agentId]);

      const listener = await inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude" });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });
      const topic = (await api.send(world.owner, channel, "Where does the deploy stand?")).body.message.conv_seq;
      expect((await api.send(listener, `${channel}:${topic}`, { content: "Halfway.", force: true })).status).toBe(201);
      const followed = await previewThenSend(world.owner, `${channel}:${topic}`, "Thanks, keep going");
      expect(followed.recipients.map((recipient) => recipient.actor_id)).toEqual([listener.id]);
      expect(followed.task_ref).toBeUndefined();
    });

    it("tells the pages when a follower stops following, an agent watches by itself, or one joins or leaves (Codex on df24e43, T-1137:57)", async () => {
      const told: string[] = [];
      const watching = apiClient(createApp({ db: database.db, isDraining: () => false, onReachChanged: (id) => told.push(id) }));
      const follower = await inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude" });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });
      const topic = (await api.send(world.owner, channel, "Who runs the backup?")).body.message.conv_seq;
      const thread = `${channel}:${topic}`;
      expect((await api.send(follower, thread, { content: "I do.", force: true })).status).toBe(201);
      const followed = (await api.previewSend(world.owner, thread, "Is it done?")).body;
      expect(followed.recipients.map((recipient) => recipient.actor_id)).toEqual([follower.id]);
      expect(followed.parent_conversation_id).toBe(world.channelId);

      expect((await watching.watch(follower, thread, false)).status).toBe(200);
      expect(told).toEqual([followed.conversation_id]);
      expect((await api.previewSend(world.owner, thread, "Is it done?")).body.recipients).toEqual([]);

      expect((await watching.watch(follower, channel, true)).status).toBe(200);
      expect(told).toEqual([followed.conversation_id, world.channelId]);

      // Joining or leaving the channel: its event is said in the channel, not in its threads (tibo, T-1137:57).
      told.length = 0;
      const members = `/api/channels/${encodeURIComponent(world.channelName)}/members`;
      const newcomer = await inTx((tx) => createActor(tx, "agent", { runtime: "codex" }));
      expect((await watching.call(world.owner.token, "POST", members, { body: { handles: [newcomer.handle] } })).status).toBe(200);
      expect((await watching.call(world.owner.token, "DELETE", `${members}/${encodeURIComponent(newcomer.handle)}`)).status).toBe(200);
      expect(told).toEqual([world.channelId, world.channelId]);
    });

    it("is for the other one in a direct conversation, made by the send and not by the preview", async () => {
      const first = await previewThenSend(world.owner, `@${world.agent.handle}`, "Can you look at the logs?");
      expect(first.recipients.map((recipient) => recipient.actor_id)).toEqual([world.agentId]);
      // Not there before the send: anything said anywhere may change it, as far as the page can tell.
      expect(first.conversation_id).toBeUndefined();
      const next = await previewThenSend(world.owner, `@${world.agent.handle}`, "And the day before?");
      expect(next.conversation_id).toEqual(expect.any(String));
    });

    it("leaves out an archived agent, which the receipt names and nothing wakes", async () => {
      const old = await inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude" });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });
      await database.db.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, old.id));
      const handle = (await database.db.select({ handle: actors.handle }).from(actors).where(eq(actors.id, old.id)))[0]?.handle ?? "";
      expect((await previewThenSend(world.owner, channel, `@${handle} are you there?`)).recipients).toEqual([]);
      const mixed = await previewThenSend(world.owner, channel, `@${handle} @${world.agent.handle} are you there?`);
      expect(mixed.recipients.map((recipient) => recipient.actor_id)).toEqual([world.agentId]);
    });

    it("is for whoever has the Task, in its workroom", async () => {
      const task = (await api.createTask(world.owner, { title: "Look at the logs", assignee: world.agent.handle })).body.task;
      const run = await inTx((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
      const workroom = await previewThenSend(world.owner, task.ref, "Start with yesterday's");
      expect(workroom.recipients.map((recipient) => recipient.actor_id)).toEqual([world.agentId]);
    });

    it("is for people only to ask, and refused where a send would be", async () => {
      const refused = await api.previewSend(world.agent, channel, "hello");
      expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
      await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, world.channelId));
      const previewed = await api.previewSend(world.owner, channel, "hello");
      const sent = await api.send(world.owner, channel, "hello");
      expect(previewed.status).toBeGreaterThanOrEqual(400);
      expect([previewed.status, previewed.error?.code]).toEqual([sent.status, sent.error?.code]);
    });
  });
}
