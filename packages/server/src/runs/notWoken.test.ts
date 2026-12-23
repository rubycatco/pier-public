import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { RUN_ID_HEADER, type MessageDto, type ObligationSettlement, type RunDeliverFrame, type RunStartFrame, type ServerFrame, type TaskResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, messages, obligations, runs, wakeTraces } from "../db/schema.ts";
import {
  createActor,
  createPgliteDatabase,
  emptyDatabase,
  joinConversation,
  messagesOf,
  seedWorkspace,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { DEFAULT_WAKE_LIMITS } from "../wakes/wakes.ts";
import { agentsWokenBy } from "./notWoken.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";
import { acknowledgeDeliveries } from "./runLifecycle.ts";
import { SELF_WAKE } from "./wake.ts";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;
let sent: ServerFrame[];
let channel: string;
/** A second agent in the channel: the one that is, or is not, woken. */
let other: TestActor;
/** Credentials of a Run of the workspace's agent that is one hop short of the limit: what it sends is at the limit. */
let atTheLimit: { token: string; runId: string };

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  channel = `#${workspace.channelName}`;
  sent = [];
  orchestrator = createOrchestrator({ db: database.db, send: (_runnerId, frame) => sent.push(frame) > 0 });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: () => orchestrator.taskChanged(),
      wakeLimits: DEFAULT_WAKE_LIMITS,
    }),
  );
  await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
  other = await database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
  atTheLimit = await runOfDepth(3);
});
afterEach(async () => {
  await orchestrator.stop();
});

/**
 * A Run of the workspace's agent in the channel, woken that many hops from a person's message, or of another agent
 * elsewhere. Replaces the one before.
 */
async function runOfDepth(
  wakeDepth: number,
  where: { agentId?: string; conversationId?: string; taskId?: string } = {},
): Promise<{ token: string; runId: string }> {
  await database.db.delete(runs);
  const [run] = await database.db
    .insert(runs)
    .values({
      agentId: where.agentId ?? workspace.agentId,
      targetConversationId: where.conversationId ?? workspace.channelId,
      taskId: where.taskId ?? null,
      runnerId: workspace.runnerId,
      status: "running",
      wakeDepth,
    })
    .returning({ id: runs.id });
  return { token: workspace.runnerToken, runId: run?.id ?? "" };
}

const lines = async (conversationId: string) =>
  (await messagesOf(database.db, conversationId)).map((message) => `[${message.seq}] @${message.sender} (${message.kind}, depth ${message.wakeDepth}) ${message.content}`);
const startsFor = (agent: TestActor) => sent.filter((frame): frame is RunStartFrame => frame.type === "run:start" && frame.agent_handle === agent.handle);
const deliveries = () => sent.filter((frame): frame is RunDeliverFrame => frame.type === "run:deliver" && frame.mode === "inline");
/** The text of the first delivery to the agent's Run that was started. */
const deliveryTo = (agent: TestActor): string | undefined => {
  const started = new Set(startsFor(agent).map((start) => start.run_id));
  return deliveries().find((frame) => started.has(frame.run_id))?.text;
};
/** What was recorded of the agents a message did not wake for the hops. */
const tracesOfNotWoken = async () =>
  (await database.db.select({ detail: wakeTraces.detail }).from(wakeTraces).where(eq(wakeTraces.step, "not_woken"))).map((row) => row.detail);
/** What is said after "it is hop n since a person's message, and": chat held at hop 4, a Task's change at hop 16. */
const CHAT_HELD = "from hop 4 on what agents say wakes no agents; changes to Tasks (giving one, asking, answering, reopening) still do below hop 16";
const ALL_HELD = "from hop 16 on nothing agents do wakes an agent, changes to Tasks included";

describe("a message at the limit on agents waking agents", () => {
  it("tells its sender whom it did not wake, leaves a line the people there can read, and wakes nobody", async () => {
    const result = await api.send(atTheLimit, channel, { content: `@${other.handle} your turn`, force: true });
    await orchestrator.reconcile();

    expect(result.status).toBe(201);
    expect(result.body.not_woken).toEqual({ handles: [other.handle], hop: 4, limit: 4, task_limit: 16 });
    expect(await lines(workspace.channelId)).toEqual([
      `[1] @${workspace.agent.handle} (chat, depth 4) @${other.handle} your turn`,
      `[2] @${workspace.agent.handle} (event, depth 4) did not wake @${other.handle} with [1]: it is hop 4 since a person's message, ` +
        `and ${CHAT_HELD}. A person's message starts the count over.`,
    ]);
    expect(startsFor(other)).toEqual([]);
    // The message is the other agent's unread, and the owner's. The line about it is nobody's. Since nothing wakes
    // the agent for it, its own inbox leaves it out, and only all=true lists it (T-1262).
    expect((await api.inbox(other, "?all=true")).body.entries).toMatchObject([{ unread: 1, mentioned: true }]);
    expect((await api.inbox(other)).body.entries).toEqual([]);
    expect((await api.inbox(workspace.owner)).body.entries).toMatchObject([{ unread: 1 }]);
  });

  it("says nothing about a message that still wakes: one hop earlier", async () => {
    const result = await api.send(await runOfDepth(2), channel, { content: `@${other.handle} your turn`, force: true });
    await orchestrator.reconcile();

    expect(result.body.not_woken).toBeUndefined();
    expect(await lines(workspace.channelId)).toHaveLength(1);
    expect(startsFor(other)).toHaveLength(1);
  });

  it("says nothing where nobody would have been woken anyway", async () => {
    const said = await api.send(atTheLimit, channel, { content: "nobody in particular", force: true });
    const toAPerson = await api.send(atTheLimit, channel, { content: `@${workspace.owner.handle} done`, force: true });
    const toItself = await api.send(atTheLimit, channel, { content: `@${workspace.agent.handle} note to self`, force: true });

    expect([said.body.not_woken, toAPerson.body.not_woken, toItself.body.not_woken]).toEqual([undefined, undefined, undefined]);
    expect(await lines(workspace.channelId)).toHaveLength(3);
  });

  it("is answered for once: sent again with the same key, it leaves no second line", async () => {
    const body = { content: `@${other.handle} your turn`, force: true, idempotency_key: "k" };
    await api.send(atTheLimit, channel, body);

    const again = await api.send(atTheLimit, channel, body);

    expect(again.body).toMatchObject({ replayed: true });
    expect(again.body.not_woken).toBeUndefined();
    expect(await lines(workspace.channelId)).toHaveLength(2);
  });

  it("counts for a direct message to an agent too", async () => {
    const result = await api.send(atTheLimit, `@${other.handle}`, { content: "over to you", force: true });

    expect(result.body.not_woken).toEqual({ handles: [other.handle], hop: 4, limit: 4, task_limit: 16 });
  });

  it("is not said of a person's message, whatever the Run before it was", async () => {
    const result = await api.send(workspace.owner, channel, `@${other.handle} your turn`);
    await orchestrator.reconcile();

    expect(result.body.not_woken).toBeUndefined();
    expect(startsFor(other)).toHaveLength(1);
  });

  it("leaves a line that an agent woken there later is shown, and that wakes nobody itself", async () => {
    await api.send(atTheLimit, `@${other.handle}`, { content: "over to you", force: true });
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);

    // A person cannot write into the two agents' conversation. The other agent is woken there by a message under the limit.
    await api.send(await runOfDepth(0), `@${other.handle}`, { content: "are you there?", force: true });
    await orchestrator.reconcile();

    const [delivery] = deliveries();
    expect(delivery?.text).toContain("over to you");
    expect(delivery?.text).toContain(`did not wake @${other.handle} with [1]`);
    expect(delivery?.text).toContain("are you there?");
  });
});

const calledOn = async (messageId: string) => (await agentsWokenBy(database.db, messageId)).map((agent) => [agent.handle, agent.reason]);

describe("whom a message calls on, as receipts and notices say it", () => {
  it("is who is on record as owing it a response, or gave one: not whom it calls on no more, nor an archived agent", async () => {
    const { message } = (await api.send(workspace.owner, channel, { content: `@${other.handle} your turn` })).body as { message: MessageDto };
    const row = and(eq(obligations.causeId, message.id), eq(obligations.debtorId, other.id));
    const settle = (settledHow: ObligationSettlement) => database.db.update(obligations).set({ settledAt: new Date(), settledHow }).where(row);
    expect(await calledOn(message.id)).toEqual([[other.handle, "mention"]]);
    for (const how of ["given", "read", "answered"] as const) {
      await settle(how);
      expect(await calledOn(message.id), how).toEqual([[other.handle, "mention"]]);
    }
    for (const how of ["passed", "withdrawn", "handed_on"] as const) {
      await settle(how);
      expect(await calledOn(message.id), how).toEqual([]);
    }
    await settle("read");
    await database.db.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, other.id));
    expect(await calledOn(message.id)).toEqual([]);
  });

  it("is not an agent's own wake, which no limit holds back", async () => {
    const event = await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: workspace.channelId,
        senderId: other.id,
        kind: "event",
        content: "is back",
        metadata: SELF_WAKE,
        mentions: [],
        wakeDepth: 20,
        countsUnread: false,
        breaksFreshness: false,
      }),
    );
    expect(await database.db.select({ reason: obligations.reason }).from(obligations).where(eq(obligations.causeId, event.id))).toEqual([{ reason: "own_wake" }]);
    expect(await calledOn(event.id)).toEqual([]);
  });
});

describe("what happens to a Task, which goes further than chat", () => {
  it("giving one to an agent wakes it past the limit for chat, and from hop 16 on the answer and the workroom say that it was not", async () => {
    const woken = await api.createTask(atTheLimit, { title: "Review the fix", assignee: other.handle });
    await orchestrator.reconcile();
    expect(woken.body.not_woken).toBeUndefined();
    expect(startsFor(other)).toHaveLength(1);

    const created = await api.createTask(await runOfDepth(15), { title: "Review the fix again", assignee: other.handle });
    await orchestrator.reconcile();

    expect(created.status).toBe(201);
    expect(created.body.not_woken).toEqual({ handles: [other.handle], hop: 16, limit: 16, task_limit: 16 });
    expect(await lines(created.body.task.workroom_conversation_id)).toEqual([
      `[1] @${workspace.agent.handle} (event, depth 16) Created this Task for @${other.handle}: Review the fix again`,
      `[2] @${workspace.agent.handle} (event, depth 16) did not wake @${other.handle} with [1]: it is hop 16 since a person's message, ` +
        `and ${ALL_HELD}. A person's message starts the count over.`,
    ]);
    // Started for the first Task only (once more: the Runs were replaced), never for the second.
    expect(new Set(startsFor(other).map((start) => start.task_ref))).toEqual(new Set([woken.body.task.ref]));
  });

  it("is not said of a Task nobody has to start yet", async () => {
    const atTheEnd = await runOfDepth(15);
    const later = await api.createTask(atTheEnd, { title: "Later", assignee: other.handle, backlog: true });
    const forNobody = await api.createTask(atTheEnd, { title: "For whoever takes it" });

    expect([later.body.not_woken, forNobody.body.not_woken]).toEqual([undefined, undefined]);
    expect(await lines(later.body.task.workroom_conversation_id)).toHaveLength(1);
  });

  it("handing one on, and closing one that another agent's Task waited for", async () => {
    // Both made by the owner, so that making them wakes as usual.
    const first = (await api.createTask(workspace.owner, { title: "First", assignee: workspace.agent.handle })).body.task;
    const second = (await api.createTask(workspace.owner, { title: "Second", assignee: other.handle, depends_on: [first.ref] })).body.task;
    const mine = (await api.createTask(workspace.owner, { title: "To hand on", assignee: workspace.agent.handle })).body.task;
    const atTheEnd = await runOfDepth(15);

    const handedOn = await api.updateTask(atTheEnd, mine.ref, { assignee: other.handle });
    expect(handedOn.status, JSON.stringify(handedOn.body)).toBe(200);
    expect(handedOn.body.not_woken).toEqual({ handles: [other.handle], hop: 16, limit: 16, task_limit: 16 });

    expect((await api.updateTask(atTheEnd, first.ref, { status: "in_progress" })).status).toBe(200);
    const done = await api.updateTask(atTheEnd, first.ref, { status: "done", result: "merged" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.not_woken).toEqual({ handles: [other.handle], hop: 16, limit: 16, task_limit: 16 });
    expect((await lines(second.workroom_conversation_id)).slice(1)).toEqual([
      `[2] @${workspace.agent.handle} (event, depth 16) ${first.ref}, which this needed first, is done. Nothing holds this up now.`,
      `[3] @${workspace.agent.handle} (event, depth 16) did not wake @${other.handle} with [2]: it is hop 16 since a person's message, ` +
        `and ${ALL_HELD}. A person's message starts the count over.`,
    ]);
  });

  it("an agent's own Task, changed from another session of its: the Task's session is not woken either from hop 16 on, and that is said", async () => {
    const task = (await api.createTask(workspace.owner, { title: "Mine", assignee: workspace.agent.handle, backlog: true })).body.task;

    // Not the Task's own Run: the agent's Run in the channel releases the Task to its Task session.
    const released = await api.updateTask(await runOfDepth(15), task.ref, { status: "todo" });

    expect(released.body.not_woken).toEqual({ handles: [workspace.agent.handle], hop: 16, limit: 16, task_limit: 16 });
    expect((await lines(task.workroom_conversation_id)).at(-1)).toContain(`did not wake @${workspace.agent.handle} with [2]`);
  });

  it("a Task an agent makes for itself past the limit for chat: its session is given the brief, and the agent the brief names is not woken", async () => {
    const created = await api.createTask(await runOfDepth(4), {
      title: "Look into it",
      assignee: workspace.agent.handle,
      brief: `Start with the logs. @${other.handle} has the rest.`,
    });
    await orchestrator.reconcile();

    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Said of the agent named in the brief only: whoever has the Task is woken.
    expect(created.body.not_woken).toEqual({ handles: [other.handle], hop: 5, limit: 4, task_limit: 16 });
    expect((await lines(created.body.task.workroom_conversation_id)).slice(1)).toEqual([
      `[2] @${workspace.agent.handle} (chat, depth 5) Start with the logs. @${other.handle} has the rest.`,
      `[3] @${workspace.agent.handle} (event, depth 5) did not wake @${other.handle} with [2]: it is hop 5 since a person's message, ` +
        `and ${CHAT_HELD}. A person's message starts the count over.`,
    ]);
    expect(startsFor(other)).toEqual([]);
    expect(startsFor(workspace.agent).map((start) => start.task_ref)).toEqual([created.body.task.ref]);
    expect(deliveryTo(workspace.agent)).toContain("Start with the logs.");
    expect(deliveryTo(workspace.agent)).toContain(
      "Woken by: your Task. Hops since a person's message: 5 of 4. What you say now wakes no agent; " +
        "changes to Tasks (giving one, asking with --for, answering, reopening) and pier wake still wake whoever they are for until hop 16: yours now are hop 6.\n",
    );
  });

  it("a Task an agent reopens for itself past the limit for chat: its session is given what is asked now", async () => {
    const task = (await api.createTask(workspace.owner, { title: "Mine", assignee: workspace.agent.handle, backlog: true })).body.task;
    expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled" })).status).toBe(200);

    const reopened = await api.call<TaskResponse>(atTheLimit.token, "POST", `/api/tasks/${task.ref}/reopen`, {
      body: { note: `Do it after all, and tell @${other.handle}.` },
      headers: { [RUN_ID_HEADER]: atTheLimit.runId },
    });
    await orchestrator.reconcile();

    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect(reopened.body.not_woken).toEqual({ handles: [other.handle], hop: 4, limit: 4, task_limit: 16 });
    expect(startsFor(other)).toEqual([]);
    expect(startsFor(workspace.agent).map((start) => start.task_ref)).toEqual([task.ref]);
    expect(deliveryTo(workspace.agent)).toContain("Do it after all");
  });

  it("asking at hop 15 wakes the agent asked, whose answer at hop 16 wakes nobody, and each is told the limit that holds", async () => {
    const task = (await api.createTask(workspace.owner, { title: "Ship it", assignee: workspace.agent.handle })).body.task;
    const asker = await runOfDepth(14, { taskId: task.id, conversationId: task.workroom_conversation_id });
    expect((await api.updateTask(asker, task.ref, { status: "in_progress" })).status).toBe(200);
    // A turn of the Task's session was shown its workroom so far and ended well: only what comes later could wake it.
    const shown = (await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id))).map(
      ({ id }) => ({ id, delivery: 0 }),
    );
    const readTo = shown.length;
    await database.db.transaction((tx) =>
      acknowledgeDeliveries(tx, workspace.agentId, { [task.workroom_conversation_id]: { delivered: readTo, shown } }, { markRead: true }),
    );

    const asked = await api.updateTask(asker, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: other.handle, waiting_note: "Agreed?" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.not_woken).toBeUndefined();
    await orchestrator.reconcile();

    expect(startsFor(other)).toHaveLength(1);
    // After how the Task stands.
    expect(deliveryTo(other)).toContain(
      "Woken by: a Task that waits for your answer. Hops since a person's message: 15 of 4, and of 16 for changes to Tasks. " +
        "What you send or do now wakes no agent, and pier wake and pier bg --wake are refused.\n",
    );

    const question = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1);
    const answerer = await runOfDepth(15, { agentId: other.id, conversationId: task.workroom_conversation_id });
    const answered = await api.answerTask(answerer, task.ref, { answer: "Agreed." }, { upToSeq: question?.seq ?? 0 });
    await orchestrator.reconcile();

    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.not_woken).toEqual({ handles: [workspace.agent.handle], hop: 16, limit: 16, task_limit: 16 });
    expect(startsFor(workspace.agent)).toEqual([]);
    expect(await tracesOfNotWoken()).toEqual([{ hop: 16, limit: 16, task_limit: 16 }]);
  });
});

describe("a comment on a Doc at the limit", () => {
  it("tells the commenter that whoever wrote the text was not woken", async () => {
    const doc = (await api.createDoc(other, { title: "Plan", content: "One paragraph.\n" })).body.doc;

    const comment = await api.comment(atTheLimit, doc.ref, { body: "Is this still the plan?" });
    await orchestrator.reconcile();

    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect(comment.body.not_woken).toEqual({ handles: [other.handle], hop: 4, limit: 4, task_limit: 16 });
    expect(startsFor(other)).toEqual([]);

    const woken = await api.comment(await runOfDepth(2), doc.ref, { body: "And this?" });
    expect(woken.body.not_woken).toBeUndefined();
  });
});
