import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readDiscussed, type MessageDto, type TaskDto } from "@pier/shared/protocol";

import { and, eq, like, or, sql } from "drizzle-orm";

import type { Database, DbTx } from "../db/client.ts";
import { conversationMembers, conversations, messages } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  messagesOf,
  seedWorkspace,
  setRunStatus,
  startRun,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import { workspaceSettled, workspacesToSettle } from "./workspaces.ts";

let database: Database;
let api: ApiClient;
const changed: string[] = [];
/** Messages the server announced as sent. */
const announced: MessageDto[] = [];
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onTaskChanged: ({ task }) => changed.push(task.ref),
      onMessageSent: (message) => announced.push(message),
    }),
  );
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = (): Promise<Workspace> => inTx(seedWorkspace);
type Caller = Parameters<ApiClient["createTask"]>[0];

/** Creates a Task and returns it; fails the test when the server refuses. */
async function make(caller: Caller, body: Record<string, unknown> = {}): Promise<TaskDto> {
  const created = await api.createTask(caller, { title: "Fix the flaky test", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task;
}

/** Changes a Task and returns it; fails the test when the server refuses. */
async function change(caller: Caller, ref: string, body: Record<string, unknown>): Promise<TaskDto> {
  const updated = await api.updateTask(caller, ref, body);
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  return updated.body.task;
}

const refused = async (caller: Caller, ref: string, body: Record<string, unknown>) => {
  const updated = await api.updateTask(caller, ref, body);
  return [updated.status, updated.error?.code];
};

const refs = (tasks: readonly { ref: string }[]) => tasks.map((task) => task.ref);
const events = async (task: TaskDto) =>
  (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => [message.kind, message.content]);

/** What an answer or a decision that ends a Task's wait is kept as (taskChange.ts), beside how it settled what was asked. */
const backToWork = { status: { from: "waiting", to: "in_progress" }, asks_ended: [expect.any(Number) as number] };

describe("a new Task", () => {
  it("gets the next number, starts as todo with nobody on it, and is seen by everyone when it has no Home", async () => {
    const { owner, agent } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));

    changed.length = 0;
    const first = await make(owner);
    const second = await make(agent, { title: "  Another  " });
    expect(changed).toEqual([first.ref, second.ref]);

    expect(first).toMatchObject({
      ref: expect.stringMatching(/^T-\d+$/),
      title: "Fix the flaky test",
      status: "todo",
      waiting_on: null,
      assignee: null,
      created_by: owner.handle,
      home: null,
      origin_message_id: null,
      labels: {},
      result: null,
      depends_on: [],
      blocked: false,
    });
    expect(Number(second.ref.slice(2))).toBe(Number(first.ref.slice(2)) + 1);
    expect([second.title, second.created_by]).toEqual(["Another", agent.handle]);
    expect((await api.task(outsider, first.ref)).body.task).toEqual(first);
    // Its id names it as well as its number does, in either case.
    expect((await api.task(owner, first.id)).body.task.ref).toBe(first.ref);
    expect((await api.task(owner, first.ref.toLowerCase())).body.task.ref).toBe(first.ref);
    // A Task has one number, written one way.
    expect((await api.task(owner, `T-0${first.ref.slice(2)}`)).error?.code).toBe("TASK_NOT_FOUND");
  });

  it("shares the audience of its Home: whoever cannot see that cannot see the Task, by any name", async () => {
    const { owner } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));

    const task = await make(owner, { home: `#${secret.name}` });

    expect(task.home).toMatchObject({ id: secret.id, kind: "private", target: `#${secret.name}` });
    for (const name of [task.ref, task.id]) {
      expect([(await api.task(outsider, name)).status, (await api.task(outsider, name)).error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    }
    expect(await refused(outsider, task.ref, { title: "Mine now" })).toEqual([404, "TASK_NOT_FOUND"]);
    expect(refs((await api.tasks(outsider, "?status=all")).body.tasks)).not.toContain(task.ref);
    expect(refs((await api.tasks(owner)).body.tasks)).toContain(task.ref);
    // A Home one cannot see is a Home that does not exist.
    expect((await api.createTask(outsider, { title: "x", home: `#${secret.name}` })).error?.code).toBe("CONVERSATION_NOT_FOUND");
  });

  it("checks visibility again on a retry and never recreates a hidden Task in a wider Home", async () => {
    const { owner, agent } = await seed();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const key = "a-private-task";
    const task = await make(agent, { home: secret.id, idempotency_key: key });
    await database.db.delete(conversationMembers).where(and(eq(conversationMembers.conversationId, secret.id), eq(conversationMembers.actorId, agent.id)));
    changed.length = 0;
    const retry = await api.createTask(agent, { title: "Retry", home: null, idempotency_key: key });
    expect(retry.error?.code).toBe("TASK_NOT_FOUND");
    expect(changed).toEqual([]);
    expect((await api.task(owner, task.ref)).body.task.home?.id).toBe(secret.id);
  });

  it("made from a message has that message's conversation as its Home, a thread's being its channel", async () => {
    const { owner, channelId, channelName } = await seed();
    const sent = (await api.send(owner, `#${channelName}`, "the build is red again")).body.message;
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: channelId, parentMessageId: sent.id }),
    );
    await api.send(owner, thread.id, "here are the logs");

    const fromChannel = await make(owner, { from_message: { target: `#${channelName}`, seq: sent.conv_seq } });
    const fromThread = await make(owner, { from_message: { target: thread.id, seq: 1 } });

    expect([fromChannel.origin_message_id, fromChannel.home?.id]).toEqual([sent.id, channelId]);
    expect(fromThread.home?.id).toBe(channelId);
    const elsewhere = await api.createTask(owner, {
      title: "x",
      home: `@${(await inTx((tx) => createActor(tx, "human"))).handle}`,
      from_message: { target: `#${channelName}`, seq: sent.conv_seq },
    });
    expect(elsewhere.error?.code).toBe("INVALID_REQUEST");
    expect((await api.createTask(owner, { title: "x", from_message: { target: `#${channelName}`, seq: 99 } })).error?.code).toBe(
      "INVALID_REQUEST",
    );

    // A message in the workroom of a Task: the new Task goes where that one is, or nowhere when that one is nowhere.
    await api.send(owner, fromChannel.ref, "this needs a follow-up");
    const homeless = await make(owner);
    await api.send(owner, homeless.ref, "so does this");
    expect((await make(owner, { from_message: { target: fromChannel.ref, seq: 2 } })).home?.id).toBe(channelId);
    expect((await make(owner, { from_message: { target: homeless.ref, seq: 2 } })).home).toBeNull();
  });

  it("has a channel or a direct conversation for a Home, and one that is still in use", async () => {
    const { owner, channelId, channelName } = await seed();
    const sent = (await api.send(owner, `#${channelName}`, "a message with a thread")).body.message;
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: channelId, parentMessageId: sent.id }),
    );
    const other = await make(owner);
    const friend = await inTx((tx) => createActor(tx, "human"));
    const old = await inTx((tx) => createConversation(tx, { kind: "channel" }));
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, old.id));

    for (const home of [thread.id, other.ref, other.workroom_conversation_id]) {
      expect((await api.createTask(owner, { title: "x", home })).error?.code).toBe("INVALID_REQUEST");
    }
    expect((await api.createTask(owner, { title: "x", home: old.id })).error?.code).toBe("CONVERSATION_ARCHIVED");
    // Between two people, even before they have spoken.
    const between = await make(owner, { home: `@${friend.handle}` });
    expect(between.home).toMatchObject({ kind: "dm", target: `@${friend.handle}` });
    expect((await api.task(friend, between.ref)).body.task.home?.target).toBe(`@${owner.handle}`);
  });

  it("can be given to someone who sees it, start in the backlog, and carry labels", async () => {
    const { owner, agent } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));

    const task = await make(owner, { assignee: `@${agent.handle}`, backlog: true, labels: { area: "ci", "p.1": "yes" } });

    expect(task).toMatchObject({ assignee: agent.handle, status: "backlog", labels: { area: "ci", "p.1": "yes" } });
    const hidden = await api.createTask(owner, { title: "x", home: `#${secret.name}`, assignee: outsider.handle });
    expect(hidden.error).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringContaining("cannot see") });
    expect((await api.createTask(owner, { title: "x", assignee: "nobody-here" })).error?.code).toBe("INVALID_REQUEST");
  });

  it("is refused when it is not well formed, and leaves nothing behind", async () => {
    const { owner } = await seed();
    const before = refs((await api.tasks(owner, "?status=all&limit=200")).body.tasks);

    for (const body of [
      {},
      { title: "   " },
      { title: "x".repeat(301) },
      { title: "x", depends_on: ["42"] },
      { title: "x", labels: { "Bad Name": "v" } },
      { title: "x", status: "done" },
      { title: "x", depends_on: ["T-999999999"] },
    ]) {
      const created = await api.createTask(owner, body);
      expect([JSON.stringify(body).slice(0, 40), created.status >= 400]).toEqual([JSON.stringify(body).slice(0, 40), true]);
    }
    expect((await api.createTask(owner, { title: "x", depends_on: ["T-999999999"] })).error?.code).toBe("TASK_NOT_FOUND");
    expect(refs((await api.tasks(owner, "?status=all&limit=200")).body.tasks)).toEqual(before);
  });

  it("has a workroom, addressed by the Task's number, that records what happens to it", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });

    await api.send(owner, task.ref, "start with the logs");
    await change(agent, task.ref, { status: "in_progress" });

    const page = (await api.read(agent, task.ref)).body;
    expect(page.conversation).toEqual({ id: task.workroom_conversation_id, kind: "task", name: null, target: task.ref });
    expect(await events(task)).toEqual([
      ["event", `Created this Task for @${agent.handle}: Fix the flaky test`],
      ["chat", "start with the logs"],
      ["event", "todo → in progress"],
    ]);
  });

  it("puts news from its workroom in the inbox of who made it and who has it, and of nobody else", async () => {
    const { owner, agent } = await seed();
    const bystander = await inTx((tx) => createActor(tx, "human"));
    const task = await make(owner, { assignee: agent.handle });
    const inboxOf = async (actor: TestActor) =>
      (await api.inbox(actor)).body.entries.filter((entry) => entry.conversation.target === task.ref).map((entry) => entry.unread);

    // What the Task's record says is not news.
    expect([await inboxOf(owner), await inboxOf(agent)]).toEqual([[], []]);

    await api.send(bystander, task.ref, "I looked at this last week");

    expect([await inboxOf(owner), await inboxOf(agent), await inboxOf(bystander)]).toEqual([[1], [1], []]);
  });

  it("is followed by whoever speaks in its workroom, is named there, or is given the Task; reading alone follows nothing", async () => {
    const { owner, agent } = await seed();
    const [reader, speaker, named, heir] = await inTx(async (tx) => [
      await createActor(tx, "human"),
      await createActor(tx, "human"),
      await createActor(tx, "human"),
      await createActor(tx, "human"),
    ]);
    const task = await make(owner, { assignee: agent.handle });
    const unread = async (actor: TestActor) =>
      (await api.inbox(actor)).body.entries.find((entry) => entry.conversation.target === task.ref)?.unread ?? 0;

    await api.send(speaker, task.ref, `I can help. @${named.handle} knows the history.`);
    expect((await api.read(reader, task.ref)).status).toBe(200);
    await change(owner, task.ref, { assignee: heir.handle });
    await api.send(owner, task.ref, "thanks, all");

    // Whoever is given the Task has what was said before to catch up on.
    expect([await unread(reader), await unread(speaker), await unread(named), await unread(heir)]).toEqual([0, 1, 2, 2]);
  });
});

describe("the status of a Task", () => {
  it("follows the allowed steps and no others", async () => {
    const { owner } = await seed();
    const task = await make(owner, { backlog: true });

    expect(await refused(owner, task.ref, { status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(owner, task.ref, { status: "done" })).toEqual([409, "TASK_CONFLICT"]);
    await change(owner, task.ref, { status: "todo" });
    // Nothing is done that was never started.
    expect(await refused(owner, task.ref, { status: "done" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(owner, task.ref, { status: "waiting", waiting_on: "answer" })).toEqual([409, "TASK_CONFLICT"]);
    for (const [status, extra] of [
      ["in_progress", {}],
      ["waiting", { waiting_on: "external" }],
      ["in_progress", {}],
      ["done", {}],
    ] as const) {
      expect((await change(owner, task.ref, { status, ...extra })).status).toBe(status);
    }
    expect(await refused(owner, task.ref, { status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(owner, task.ref, { status: "canceled" })).toEqual([409, "TASK_CONFLICT"]);
    expect((await change(owner, task.ref, { status: "todo" })).status).toBe("todo");
    expect((await change(owner, task.ref, { status: "canceled" })).status).toBe("canceled");
    expect(await refused(owner, task.ref, { status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect((await change(owner, task.ref, { status: "todo" })).status).toBe("todo");
  });

  it("started by whoever takes it makes them responsible; an agent takes only what is nobody's or its own", async () => {
    const { owner, agent } = await seed();
    const other = await inTx((tx) => createActor(tx, "agent"));
    const [free, assigned] = [await make(owner), await make(owner, { assignee: other.handle })];

    expect(await change(agent, free.ref, { status: "in_progress" })).toMatchObject({ status: "in_progress", assignee: agent.handle });
    // Someone else's before it is started: not to start, not to take, not to put away, in one step or in two.
    expect(await refused(agent, assigned.ref, { status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(agent, assigned.ref, { assignee: agent.handle })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(agent, assigned.ref, { assignee: agent.handle, status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(agent, assigned.ref, { status: "canceled" })).toEqual([409, "TASK_CONFLICT"]);
    // Nor does an agent start for someone else what it hands them.
    expect(await refused(agent, (await make(owner)).ref, { assignee: other.handle, status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect((await api.task(owner, assigned.ref)).body.task).toMatchObject({ status: "todo", assignee: other.handle });
    await change(other, assigned.ref, { status: "in_progress" });
    expect(await refused(agent, assigned.ref, { status: "done" })).toEqual([409, "TASK_CONFLICT"]);
    // Starting what another has already started is not "nothing to do": it is not the agent's.
    expect(await refused(agent, assigned.ref, { status: "in_progress" })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(agent, assigned.ref, { assignee: agent.handle })).toEqual([409, "TASK_CONFLICT"]);
    expect(await refused(agent, assigned.ref, { status: "todo", assignee: null })).toEqual([409, "TASK_CONFLICT"]);
    expect((await api.task(owner, assigned.ref)).body.task).toMatchObject({ status: "in_progress", assignee: other.handle });

    // A person starts what is someone else's without taking it, and hands it over;
    // what else the agent does to it was never refused.
    const forOther = await make(owner, { assignee: other.handle });
    expect(await change(owner, forOther.ref, { status: "in_progress" })).toMatchObject({ status: "in_progress", assignee: other.handle });
    expect(await change(agent, assigned.ref, { labels: { seen: "yes" } })).toMatchObject({ labels: { seen: "yes" } });
    expect(await change(owner, assigned.ref, { assignee: agent.handle })).toMatchObject({ status: "in_progress", assignee: agent.handle });
    expect((await change(agent, assigned.ref, { status: "done", result: "It was the clock." })).result).toEqual({
      summary: "It was the clock.",
    });
  });

  it("acts as the Run's agent for a Run, and not at all once the Run has ended", async () => {
    const workspace = await seed();
    const run = await inTx((tx) => startRun(tx, workspace));
    const task = await make(run.asRun);

    expect(task.created_by).toBe(workspace.agent.handle);
    expect((await change(run.asRun, task.ref, { status: "in_progress" })).assignee).toBe(workspace.agent.handle);

    await setRunStatus(database.db, run.id, "fenced");
    expect(await refused(run.asRun, task.ref, { status: "done" })).toEqual([409, "LEASE_FENCED"]);
    expect((await api.createTask(run.asRun, { title: "too late" })).error?.code).toBe("LEASE_FENCED");
  });

  it("while someone has it cannot be left to nobody; putting it back releases it", async () => {
    const { owner } = await seed();
    const task = await make(owner);
    await change(owner, task.ref, { status: "in_progress" });

    expect(await refused(owner, task.ref, { assignee: null })).toEqual([409, "TASK_CONFLICT"]);
    await change(owner, task.ref, { status: "waiting", waiting_on: "external" });
    expect(await refused(owner, task.ref, { assignee: null })).toEqual([409, "TASK_CONFLICT"]);
    expect(await change(owner, task.ref, { status: "todo", assignee: null })).toMatchObject({ status: "todo", assignee: null });
  });

  it("is given only to someone who sees the Task", async () => {
    const { owner } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const task = await make(owner, { home: `#${secret.name}` });

    const given = await api.updateTask(owner, task.ref, { assignee: outsider.handle });

    expect(given.error).toMatchObject({ code: "INVALID_REQUEST", message: expect.stringContaining("cannot see") });
    expect((await api.task(owner, task.ref)).body.task.assignee).toBeNull();
  });

  it("says what it waits for exactly while it waits", async () => {
    const { owner } = await seed();
    const task = await make(owner);
    await change(owner, task.ref, { status: "in_progress" });

    expect(await refused(owner, task.ref, { status: "waiting" })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(owner, task.ref, { waiting_on: "answer" })).toEqual([400, "INVALID_REQUEST"]);
    expect(await change(owner, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which branch?" })).toMatchObject({
      status: "waiting",
      waiting_on: "answer",
      waiting_note: "Which branch?",
    });
    // A question still open is not dropped for something outside Pier.
    expect(await refused(owner, task.ref, { waiting_on: "external" })).toEqual([400, "INVALID_REQUEST"]);
    await change(owner, task.ref, { status: "in_progress" });
    // Waiting for something else: the old note went with the old reason.
    expect(await change(owner, task.ref, { status: "waiting", waiting_on: "external" })).toMatchObject({ waiting_on: "external", waiting_note: null });
    expect(await change(owner, task.ref, { waiting_note: "CI run 812" })).toMatchObject({ waiting_on: "external", waiting_note: "CI run 812" });
    expect(await change(owner, task.ref, { status: "in_progress" })).toMatchObject({ waiting_on: null, waiting_note: null });
  });

  it("closed has a result that reopening drops, and only then", async () => {
    const { owner } = await seed();
    const task = await make(owner);

    expect(await refused(owner, task.ref, { result: "early" })).toEqual([400, "INVALID_REQUEST"]);
    await change(owner, task.ref, { status: "in_progress" });
    expect((await change(owner, task.ref, { status: "done", result: "Fixed in a3a7d45." })).result).toEqual({ summary: "Fixed in a3a7d45." });
    expect((await change(owner, task.ref, { title: "Fix the flaky clock test" })).result).toEqual({ summary: "Fixed in a3a7d45." });
    expect((await change(owner, task.ref, { result: "Fixed, and backported." })).result).toEqual({ summary: "Fixed, and backported." });
    expect(await change(owner, task.ref, { status: "todo" })).toMatchObject({ status: "todo", result: null });
    // Giving up has a conclusion too.
    expect(await change(owner, task.ref, { status: "canceled", result: "Not worth it." })).toMatchObject({
      status: "canceled",
      result: { summary: "Not worth it." },
    });
  });

  it("is news in the workroom when the Task starts to wait or is closed, and a record otherwise", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    const unread = async () =>
      (await api.inbox(owner)).body.entries.find((entry) => entry.conversation.target === task.ref)?.unread ?? 0;

    await change(agent, task.ref, { status: "in_progress", labels: { area: "ci" } });
    expect(await unread()).toBe(0);
    await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "Force-push to main?" });
    expect(await unread()).toBe(1);
    // It goes on waiting: what changes meanwhile is not news again.
    await change(agent, task.ref, { title: "Fix the flaky clock test" });
    expect(await unread()).toBe(1);
    await change(agent, task.ref, { status: "in_progress" });
    await change(agent, task.ref, { status: "done", result: "Done without the push." });
    expect(await unread()).toBe(2);

    expect((await events(task)).slice(1).map(([, content]) => content)).toEqual([
      "todo → in progress; changed its labels",
      `in progress → waiting; waits for a person's approval from @${owner.handle}: Force-push to main?`,
      "renamed to: Fix the flaky clock test",
      "waiting → in progress",
      "in progress → done; result: Done without the push.",
    ]);
  });

  it("changed to what it already is changes nothing and records nothing", async () => {
    const { owner } = await seed();
    const [first, never] = [await make(owner), await make(owner)];
    const task = await make(owner, { labels: { area: "ci" }, depends_on: [first.ref] });
    changed.length = 0;

    const same = await change(owner, task.ref, {
      status: "todo",
      title: task.title,
      labels: { area: "ci" },
      assignee: null,
      add_dependencies: [first.ref],
      remove_dependencies: [never.ref],
    });

    expect(same).toEqual(task);
    expect((await events(task)).length).toBe(1);
    // The hook still fires: its listeners fetch, and find nothing new.
    expect(changed).toEqual([task.ref]);
  });
});

describe("whom a Task waits for, and approving or declining it", () => {
  it("waits for the owner for every approval, and for an answer unless another is named, and is listed for them", async () => {
    const { owner, agent } = await seed();
    const helper = await inTx((tx) => createActor(tx, "agent"));
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id, helper.id]));
    const here = { home: `#${room.name}`, assignee: agent.handle };
    const wait = async (task: TaskDto, body: Record<string, unknown>) => {
      await change(agent, task.ref, { status: "in_progress" });
      return change(agent, task.ref, { status: "waiting", ...body });
    };

    const approval = await wait(await make(agent, here), { waiting_on: "approval", waiting_note: "Drop the table?" });
    const answer = await wait(await make(agent, here), { waiting_on: "answer", waiting_note: "Which branch?" });
    const named = await wait(await make(owner, here), { waiting_on: "answer", waiting_note: "Which test?", waiting_for: `@${helper.handle}` });
    // Naming the owner for an approval, as older CLIs do, is the same as naming nobody.
    const ownerNamed = await wait(await make(owner, here), { waiting_on: "approval", waiting_note: "Deploy?", waiting_for: owner.handle });
    const outside = await wait(await make(owner, here), { waiting_on: "external" });
    // The owner of this workspace, who sees the room, not older ones outside it.
    expect([approval, answer, named, ownerNamed, outside].map((task) => [task.waiting_for, task.waiting_for_kind])).toEqual([
      [owner.handle, "human"],
      [owner.handle, "human"],
      [helper.handle, "agent"],
      [owner.handle, "human"],
      [null, null],
    ]);

    const waitingFor = async (actor: TestActor) =>
      refs((await api.tasks(actor, "?waiting_for=me")).body.tasks.filter((task) => task.home?.id === room.id));
    expect(await waitingFor(owner)).toEqual([ownerNamed.ref, answer.ref, approval.ref]);
    expect(await waitingFor(helper)).toEqual([named.ref]);
    expect(await waitingFor(agent)).toEqual([]);

    // An approval is the owner's alone: not an agent's, nor another person's.
    expect(await refused(agent, approval.ref, { waiting_for: helper.handle })).toEqual([400, "INVALID_REQUEST"]);
    const person = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    await inTx((tx) => tx.insert(conversationMembers).values({ conversationId: room.id, actorId: person.id }));
    expect(await refused(agent, approval.ref, { waiting_for: person.handle })).toEqual([400, "INVALID_REQUEST"]);
    // An answer is not asked of the agent that has the Task, of one that cannot see it, nor with nothing to answer.
    expect(await refused(agent, answer.ref, { waiting_for: agent.handle })).toEqual([400, "INVALID_REQUEST"]);
    const outsider = await inTx((tx) => createActor(tx, "agent"));
    expect(await refused(agent, answer.ref, { waiting_for: outsider.handle })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, outside.ref, { waiting_for: helper.handle })).toEqual([400, "INVALID_REQUEST"]);

    // Asked for an approval in place of that, it waits for the owner, not the agent; asked for an answer again, still for the owner.
    expect((await change(agent, named.ref, { waiting_on: "approval", waiting_note: "Merge it?", waiting_replaces: named.waiting_event_id })).waiting_for).toBe(owner.handle);
    expect((await change(agent, named.ref, { waiting_on: "answer", waiting_note: "Squash it?" })).waiting_for).toBe(owner.handle);
    expect((await change(agent, named.ref, { status: "in_progress" })).waiting_for).toBeNull();
    expect(await waitingFor(helper)).toEqual([]);
  });

  it("asks for someone to be named when the owner cannot see it, refuses an approval, and tells whoever it waits for anew", async () => {
    const { owner, agent } = await seed();
    const [helper, second] = await inTx(async (tx) => [await createActor(tx, "agent"), await createActor(tx, "agent")]);
    // The owner is not in this room: nobody can approve, and an answer must name who gives it.
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [agent.id, helper.id, second.id]));
    const task = await make(agent, { home: `#${room.name}`, assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const approval = { status: "waiting", waiting_on: "approval", waiting_note: "Deploy?" };
    expect(await refused(agent, task.ref, approval)).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, { ...approval, waiting_for: owner.handle })).toEqual([400, "INVALID_REQUEST"]);
    const answer = { status: "waiting", waiting_on: "answer", waiting_note: "Which branch?" };
    expect(await refused(agent, task.ref, answer)).toEqual([400, "INVALID_REQUEST"]);
    expect((await change(agent, task.ref, { ...answer, waiting_for: helper.handle })).waiting_for).toBe(helper.handle);

    // Read, then the question goes to someone else and comes back: that it waits for them again is news.
    const asked = await make(owner, { assignee: agent.handle });
    await change(agent, asked.ref, { status: "in_progress" });
    expect((await change(agent, asked.ref, answer)).waiting_for).toBe(owner.handle);
    const unread = async () => (await api.inbox(owner)).body.entries.find((entry) => entry.conversation.target === asked.ref)?.unread ?? 0;
    const seen = (await messagesOf(database.db, asked.workroom_conversation_id)).length;
    await api.markRead(owner, asked.ref, { up_to_seq: seen });
    expect(await unread()).toBe(0);
    await change(agent, asked.ref, { waiting_for: second.handle });
    await api.markRead(owner, asked.ref, { up_to_seq: seen + 1 });
    await change(agent, asked.ref, { waiting_for: owner.handle });
    expect(await unread()).toBe(1);
  });

  it("records who approved or declined which request and when, and puts the Task back to work for its assignee", async () => {
    const { owner, agent } = await seed();
    const helper = await inTx((tx) => createActor(tx, "agent"));
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const decide = async (caller: Caller, verb: "approve" | "decline", body: Record<string, unknown> = {}) => {
      const answer = await api.decideTask(caller, task.ref, verb, body);
      return answer.status === 200 ? answer.body.task : [answer.status, answer.error?.code];
    };
    const ask = (request: string, waitingFor?: string) =>
      change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: request, ...(waitingFor === undefined ? {} : { waiting_for: waitingFor }) });

    expect(await decide(owner, "approve")).toEqual([409, "TASK_CONFLICT"]);
    const question = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which branch?", waiting_for: helper.handle });
    expect(await decide(owner, "approve")).toEqual([409, "TASK_CONFLICT"]);
    expect(await decide(owner, "decline")).toEqual([409, "TASK_CONFLICT"]);
    await change(agent, task.ref, { waiting_on: "approval", waiting_note: "Force-push to main?", waiting_replaces: question.waiting_event_id });

    // Not an agent, either way: not the one that has the Task, nor the one it asked before.
    for (const verb of ["approve", "decline"] as const) {
      expect(await decide(agent, verb)).toEqual([403, "FORBIDDEN"]);
      expect(await decide(helper, verb)).toEqual([403, "FORBIDDEN"]);
    }
    const before = Date.now();
    const declined = (await decide(owner, "decline", { note: "Rebase instead." })) as TaskDto;
    expect(declined).toMatchObject({ status: "in_progress", waiting_on: null, waiting_note: null, waiting_for: null });
    expect(declined.decisions).toEqual([
      {
        decision: "declined",
        request: "Force-push to main?",
        requested_by: agent.handle,
        decided_by: owner.handle,
        decided_at: expect.any(String),
        note: "Rebase instead.",
      },
    ]);
    expect(Date.parse(declined.decisions[0]?.decided_at ?? "")).toBeGreaterThanOrEqual(before - 1_000);
    // Once decided it waits for nothing: deciding again is refused, and recorded nowhere.
    expect(await decide(owner, "approve")).toEqual([409, "TASK_CONFLICT"]);

    // The owner approves the next requests, named or not; everything stays on record, oldest first.
    await ask("Rebase and force-push the branch?", owner.handle);
    const approved = (await decide(owner, "approve", { note: "Only this once." })) as TaskDto;
    await ask("Tag the release?");
    const last = (await decide(owner, "approve")) as TaskDto;
    expect(approved.status).toBe("in_progress");
    expect(last.decisions.map((each) => [each.decision, each.request, each.decided_by, each.note])).toEqual([
      ["declined", "Force-push to main?", owner.handle, "Rebase instead."],
      ["approved", "Rebase and force-push the branch?", owner.handle, "Only this once."],
      ["approved", "Tag the release?", owner.handle, null],
    ]);

    const workroom = await messagesOf(database.db, task.workroom_conversation_id);
    const decisions = workroom.filter((message) => /^(approved|declined)/.test(message.content));
    expect(decisions.map((message) => [message.sender, message.content])).toEqual([
      [owner.handle, "declined: Force-push to main? (reason: Rebase instead.); waiting → in progress"],
      [owner.handle, "approved: Rebase and force-push the branch? (note: Only this once.); waiting → in progress"],
      [owner.handle, "approved: Tag the release?; waiting → in progress"],
    ]);
    // Each wakes whoever has the Task: to go on, or to find another way.
    const metadata = await database.db
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.conversationId, task.workroom_conversation_id), or(like(messages.content, "approved%"), like(messages.content, "declined%"))));
    expect(metadata.map((row) => row.metadata)).toEqual(
      [{ as: "declined", words: "Rebase instead." }, { as: "approved", words: "Only this once." }, { as: "approved" }].map((settled) => ({
        wakes_assignee: true,
        answers: expect.any(String) as string,
        task_change: { ...backToWork, settled },
      })),
    );
  });

  it("is answered in words by the owner to discuss it first: nothing approved, no decision, and only the request named", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const request = "Merge PR #12 and deploy?\nIt adds a migration.";
    const asked = await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: request });
    const answer = (caller: Caller, body: Record<string, unknown>) =>
      api.answerTask(caller, task.ref, { answer: "Why a migration? Let's talk first.", ...body }).then((each) => [each.status, each.error?.code]);

    // A plain message in the workroom first is a follow-up question: the Task still waits for the owner.
    expect((await api.send(owner, task.ref, "Hmm, what does the migration change?")).status).toBe(201);
    expect((await api.task(owner, task.ref)).body.task.status).toBe("waiting");
    // Only the owner, only naming the request: an answer written for an earlier question never withdraws it.
    expect(await answer(agent, { waiting_event_id: asked.waiting_event_id })).toEqual([403, "FORBIDDEN"]);
    expect(await answer(owner, {})).toEqual([409, "TASK_CONFLICT"]);
    // Asked again with the same words after a change of state, the old card's answer is refused.
    await change(agent, task.ref, { status: "in_progress" });
    const again = await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: request });
    expect(again.waiting_event_id).not.toBe(asked.waiting_event_id);
    expect(await answer(owner, { waiting_event_id: asked.waiting_event_id })).toEqual([409, "TASK_CONFLICT"]);

    const discussed = await api.answerTask(owner, task.ref, { answer: "Why a migration? Let's talk first.", waiting_event_id: again.waiting_event_id });
    expect(discussed.status).toBe(200);
    expect(discussed.body.task).toMatchObject({ status: "in_progress", waiting_on: null, waiting_note: null, decisions: [] });
    const workroom = await messagesOf(database.db, task.workroom_conversation_id);
    const [{ seq: requestSeq } = { seq: 0 }] = await database.db.select({ seq: messages.convSeq }).from(messages).where(eq(messages.id, again.waiting_event_id!));
    const said = workroom.at(-1)!.content;
    expect(said).toBe(
      `answered: Why a migration? Let's talk first.\n\nNot approved: the owner wants to discuss ${task.ref}:${requestSeq} first ("Merge PR #12 and deploy?"). Reply here, and ask for approval again if it is still needed.; waiting → in progress`,
    );
    expect(readDiscussed(said.slice("answered: ".length, -"; waiting → in progress".length))).toEqual({
      words: "Why a migration? Let's talk first.",
      request: `${task.ref}:${requestSeq}`,
    });
    const [wakes] = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.content, said));
    expect(wakes?.metadata).toEqual({
      wakes_assignee: true,
      answers: expect.any(String) as string,
      task_change: { ...backToWork, settled: { as: "answered", words: "Why a migration? Let's talk first." } },
    });
    // Nothing waits any more: neither approving nor answering again finds a request.
    expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: again.waiting_event_id })).status).toBe(409);
    expect(await answer(owner, { waiting_event_id: again.waiting_event_id })).toEqual([409, "TASK_CONFLICT"]);
  });
});

const offering = (waitingOn: string, options: unknown) => ({ status: "waiting", waiting_on: waitingOn, waiting_note: "Well?", waiting_options: options });

describe("ready answers offered with what a Task waits for", () => {
  const merge = [
    { text: "Merge now", decision: "approved" },
    { text: "Not yet", decision: "declined" },
  ];

  it("approves or declines with the option's text as the note, for the request shown and no later one", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const request = "May I merge PR #123 (https://example.test/pull/123) now?";
    const asked = await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: request, waiting_options: merge });
    expect(asked.waiting_options).toEqual(merge);
    expect((await api.task(owner, task.ref)).body.task.waiting_options).toEqual(merge);

    // Renamed while it waits, the question stands, and so do its options.
    const renamed = await change(owner, task.ref, { title: "Ship the options" });
    expect([renamed.waiting_event_id, renamed.waiting_options]).toEqual([asked.waiting_event_id, merge]);

    // The same request with other options is asked anew: a tap on the old card decides nothing.
    const other = [{ text: "Merge and deploy", decision: "approved" }, merge[1]];
    const again = await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: request, waiting_options: other });
    expect(again.waiting_event_id).not.toBe(asked.waiting_event_id);
    expect(again.waiting_options).toEqual(other);
    const stale = await api.decideTask(owner, task.ref, "approve", { note: "Merge now", waiting_event_id: asked.waiting_event_id });
    expect([stale.status, stale.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    expect((await api.task(owner, task.ref)).body.task.status).toBe("waiting");

    const decided = await api.decideTask(owner, task.ref, "decline", { note: "Not yet", waiting_event_id: again.waiting_event_id });
    expect(decided.status).toBe(200);
    expect(decided.body.task).toMatchObject({ status: "in_progress", waiting_options: [] });
    expect(decided.body.task.decisions.map((each) => [each.decision, each.request, each.note])).toEqual([["declined", request, "Not yet"]]);

    // What was offered stays with the events that asked it.
    const askingEvents = await database.db
      .select({ id: messages.id, metadata: messages.metadata })
      .from(messages)
      .where(or(eq(messages.id, asked.waiting_event_id ?? ""), eq(messages.id, again.waiting_event_id ?? "")));
    expect(Object.fromEntries(askingEvents.map((row) => [row.id, row.metadata.waiting_options]))).toEqual({
      [asked.waiting_event_id ?? ""]: merge,
      [again.waiting_event_id ?? ""]: other,
    });
  });

  it("answers with the option's text like a written answer, and offers none unless given when asked anew", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const choices = [{ text: "A first" }, { text: "B first" }, { text: "Both at once" }];
    const asked = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which first?", waiting_options: choices });
    expect(asked.waiting_options).toEqual(choices);
    // Said anew without options, it offers none; the same question with them again is asked anew once more.
    const plain = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which first?" });
    expect([plain.waiting_options, plain.waiting_event_id === asked.waiting_event_id]).toEqual([[], false]);
    const offered = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which first?", waiting_options: choices });

    const answered = await api.answerTask(owner, task.ref, { answer: "B first", waiting_event_id: offered.waiting_event_id });
    expect([answered.status, answered.body.task?.waiting_options]).toEqual([200, []]);
    expect((await events(task)).at(-1)).toEqual(["event", "answered: B first; waiting → in progress"]);
  });

  it("are refused where they do not fit what the Task waits for", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    // Not without waiting, not with something outside Pier.
    expect(await refused(agent, task.ref, { waiting_options: [{ text: "Yes" }] })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("external", [{ text: "Yes" }]))).toEqual([400, "INVALID_REQUEST"]);
    // An answer's options decide nothing; an approval's each approve or decline, one of each at most.
    expect(await refused(agent, task.ref, offering("answer", [merge[0]]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("approval", [{ text: "Yes" }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("approval", [merge[0], { text: "Merge later", decision: "approved" }]))).toEqual([400, "INVALID_REQUEST"]);
    // Blank, repeated, too long or too many.
    expect(await refused(agent, task.ref, offering("answer", [{ text: " " }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("answer", [{ text: "A" }, { text: "A" }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("answer", [{ text: "x".repeat(81) }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, offering("answer", ["1", "2", "3", "4", "5", "6", "7"].map((text) => ({ text }))))).toEqual([400, "INVALID_REQUEST"]);
    expect((await api.task(owner, task.ref)).body.task.status).toBe("in_progress");

    // Approving alone is fine: declining stays with Other.
    expect((await change(agent, task.ref, offering("approval", [merge[0]]))).waiting_options).toEqual([merge[0]]);
    // Asked for an answer instead, the approval's options go.
    expect((await change(agent, task.ref, { waiting_on: "answer" })).waiting_options).toEqual([]);
  });
});

describe("a question listing answers to pick from, with no buttons (T-697)", () => {
  const listed = "Which layout? 回 A、B 或 C";
  const listing = (body: Record<string, unknown> = {}) => ({ status: "waiting", waiting_on: "answer", waiting_note: listed, ...body });

  it("is refused when a person is asked, with how to ask it with buttons, and the earlier question still stands", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const earlier = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "What is the ticket number?" });

    // Asked of the owner by default, or by name.
    const refusal = await api.updateTask(agent, task.ref, listing());
    expect([refusal.status, refusal.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(refusal.error?.message).toContain(`pier task block ${task.ref} --on answer`);
    expect(await refused(agent, task.ref, listing({ waiting_for: owner.handle }))).toEqual([400, "INVALID_REQUEST"]);
    const still = (await api.task(owner, task.ref)).body.task;
    expect([still.status, still.waiting_note, still.waiting_event_id]).toEqual(["waiting", "What is the ticket number?", earlier.waiting_event_id]);
    expect((await api.answerTask(owner, task.ref, { answer: "23109", waiting_event_id: earlier.waiting_event_id })).status).toBe(200);

    // With buttons, or as an open question, it is asked.
    const options = [{ text: "A" }, { text: "B" }, { text: "C" }];
    expect((await change(agent, task.ref, listing({ waiting_options: options }))).waiting_options).toEqual(options);
    const cards = [{ text: "Which layout?", options }];
    expect((await change(agent, task.ref, listing({ waiting_note: "Two things", waiting_questions: cards }))).waiting_questions).toEqual(cards);
    expect((await change(agent, task.ref, listing({ waiting_note: "发版后回 'released'" }))).status).toBe("waiting");
    // Renamed while it waits, the question stands and is not judged again.
    expect((await change(owner, task.ref, { title: "Pick a layout" })).waiting_note).toBe("发版后回 'released'");
  });

  it("is refused when the question moves from an agent to a person, and not refused when an agent is asked", async () => {
    const { owner, agent } = await seed();
    const reviewer = await inTx((tx) => createActor(tx, "agent"));
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const toAgent = await change(agent, task.ref, listing({ waiting_for: reviewer.handle }));
    expect(toAgent.waiting_for_kind).toBe("agent");
    expect(await refused(agent, task.ref, { status: "waiting", waiting_for: owner.handle })).toEqual([400, "INVALID_REQUEST"]);
    // An approval has its own buttons, and is not judged.
    expect((await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: listed })).waiting_on).toBe("approval");
  });
});

describe("a question offering \"it is merged\" as an answer (T-1710)", () => {
  const merged = [{ text: "已合并" }, { text: "先不合" }];
  const offeringMerged = (body: Record<string, unknown> = {}) => ({ status: "waiting", waiting_on: "answer", waiting_note: "请合并 PR #81", waiting_options: merged, ...body });

  it("is refused with buttons or without, with how to ask for an approval, and the earlier question still stands", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const choice = [{ text: "现在合" }, { text: "先补截图" }];
    const earlier = await change(agent, task.ref, offeringMerged({ waiting_note: "PR #81：现在合，还是先补截图？", waiting_options: choice }));

    const refusal = await api.updateTask(agent, task.ref, offeringMerged());
    expect([refusal.status, refusal.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(refusal.error?.message).toContain(`pier task block ${task.ref} --on approval --reason "May I merge`);
    expect(await refused(agent, task.ref, offeringMerged({ waiting_note: "请合并 PR #81；合并后回「merged」，或回「merge it」", waiting_options: [] }))).toEqual([400, "INVALID_REQUEST"]);
    const questions = [{ text: "PR #81?", options: merged }];
    expect(await refused(agent, task.ref, offeringMerged({ waiting_options: [], waiting_questions: questions }))).toEqual([400, "INVALID_REQUEST"]);

    const still = (await api.task(owner, task.ref)).body.task;
    expect([still.waiting_options, still.waiting_event_id]).toEqual([choice, earlier.waiting_event_id]);
    expect((await api.answerTask(owner, task.ref, { answer: "现在合", waiting_event_id: earlier.waiting_event_id })).status).toBe(200);
  });

  it("is not refused when an agent is asked, nor is an approval", async () => {
    const { owner, agent } = await seed();
    const reviewer = await inTx((tx) => createActor(tx, "agent"));
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    expect((await change(agent, task.ref, offeringMerged({ waiting_for: reviewer.handle }))).waiting_for_kind).toBe("agent");
    // The same question moved to a person is a new one.
    expect(await refused(agent, task.ref, { status: "waiting", waiting_for: owner.handle })).toEqual([400, "INVALID_REQUEST"]);
    const approval = { status: "waiting", waiting_on: "approval", waiting_note: "May I merge PR #81? Or merge it and answer 'merged'.", waiting_options: [] };
    expect((await change(agent, task.ref, approval)).waiting_on).toBe("approval");
  });

  it("is judged again when the buttons change as the Task is handed on, not when it is only handed on", async () => {
    const { owner, agent } = await seed();
    const next = await inTx((tx) => createActor(tx, "agent"));
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const choice = [{ text: "现在合" }, { text: "先补截图" }];
    const asked = await change(agent, task.ref, offeringMerged({ waiting_options: choice }));
    // A question asked before this rule was there.
    await database.db.update(messages).set({ metadata: sql`jsonb_set(${messages.metadata}, '{waiting_options}', ${JSON.stringify(merged)}::jsonb)` }).where(eq(messages.id, asked.waiting_event_id!));

    expect(await refused(owner, task.ref, { assignee: next.handle, waiting_options: [{ text: "merged" }] })).toEqual([400, "INVALID_REQUEST"]);
    const handed = await change(owner, task.ref, { assignee: next.handle });
    expect([handed.assignee, handed.waiting_options]).toEqual([next.handle, merged]);
    expect((await api.answerTask(owner, task.ref, { answer: "先不合", waiting_event_id: handed.waiting_event_id! })).status).toBe(200);
  });
});

const questions = [
  { text: "Merge PR #312 now?", options: [{ text: "Merge now" }, { text: "After screenshots", detail: "I add them first" }] },
  { text: "Which docs change?", multi: true, options: [{ text: "pier manual" }, { text: "D-2" }, { text: "README" }] },
];
const asks = (asked: unknown) => ({ status: "waiting", waiting_on: "answer", waiting_note: "Two questions before I merge", waiting_questions: asked });
const draft = (detail: string) => asks([{ ...questions[0], detail }, questions[1]]);

describe("several questions asked at once (T-473)", () => {
  it("are kept with the event that asks them, said in it, and answered with one text", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const asked = await change(agent, task.ref, asks(questions));
    expect([asked.waiting_questions, asked.waiting_options]).toEqual([questions, []]);
    expect((await api.task(owner, task.ref)).body.task.waiting_questions).toEqual(questions);
    // Whoever reads the workroom rather than the Task reads them in the event that asks.
    expect((await events(task)).at(-1)?.[1]).toContain(
      'Two questions before I merge\n\nQuestions:\n1. Merge PR #312 now? (choose one)\n   - "Merge now"\n   - "After screenshots": I add them first\n2. Which docs change? (choose any)',
    );

    // Renamed while it waits, the questions stand.
    const renamed = await change(owner, task.ref, { title: "Ship the cards" });
    expect([renamed.waiting_event_id, renamed.waiting_questions]).toEqual([asked.waiting_event_id, questions]);

    const answer = '1. Merge PR #312 now? → "Merge now"\n2. Which docs change? → "pier manual", "D-2"';
    const answered = await api.answerTask(owner, task.ref, { answer, waiting_event_id: asked.waiting_event_id });
    expect([answered.status, answered.body.task?.waiting_questions]).toEqual([200, []]);
    expect((await events(task)).at(-1)).toEqual(["event", `answered: ${answer}; waiting → in progress`]);
  });

  it("keeps the draft in the workroom and rejects an answer to an earlier draft of the same question", async () => {
    const { owner, agent } = await seed();
    const dm = `@${agent.handle}`;
    const source = (await api.send(owner, dm, "Review a draft.")).body.message;
    const task = await make(owner, { assignee: agent.handle, from_message: { target: dm, seq: source.conv_seq } });
    await change(agent, task.ref, { status: "in_progress" });
    const detail = "    Draft\n\n正文".padEnd(2000, "正文");
    const first = await change(agent, task.ref, draft(detail));
    expect((await api.task(owner, task.ref)).body.task.waiting_questions).toEqual(draft(detail).waiting_questions);
    expect((await events(task)).at(-1)?.[1]).toContain("   |     Draft\n   | \n   | 正文");
    const projected = (await api.read(owner, dm)).body.messages.at(-1);
    expect(projected?.content).toBe(`${task.ref} waits for a person's answer: Fix the flaky test\nTwo questions before I merge\nIts conversation is ${task.ref}.`);
    expect((await change(agent, task.ref, draft(detail))).waiting_event_id).toBe(first.waiting_event_id);
    const revised = await change(agent, task.ref, draft("Updated draft"));
    expect(revised.waiting_event_id).not.toBe(first.waiting_event_id);
    const stale = await api.answerTask(owner, task.ref, { answer: "Yes", waiting_event_id: first.waiting_event_id });
    expect([stale.status, stale.error?.code]).toEqual([409, "TASK_CONFLICT"]);
  });

  it("are asked anew when only a detail or which allow several changes: an answer to the old card is refused", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const asked = await change(agent, task.ref, asks(questions));
    const [first, second] = questions;
    const otherDetail = await change(agent, task.ref, asks([{ ...first, options: [first!.options[0], { text: "After screenshots" }] }, second]));
    expect(otherDetail.waiting_event_id).not.toBe(asked.waiting_event_id);
    const single = await change(agent, task.ref, asks([first, { ...second, multi: undefined }]));
    expect(single.waiting_event_id).not.toBe(otherDetail.waiting_event_id);
    expect(single.waiting_questions?.[1]?.multi).toBeUndefined();
    // The same questions again, asked the same way, are still the same request.
    expect((await change(agent, task.ref, asks(single.waiting_questions))).waiting_event_id).toBe(single.waiting_event_id);

    const stale = await api.answerTask(owner, task.ref, { answer: "1. Merge PR #312 now? → \"Merge now\"", waiting_event_id: asked.waiting_event_id });
    expect([stale.status, stale.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    // Said anew without them, it asks none.
    expect((await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Anything else?" })).waiting_questions).toEqual([]);
  });

  it("are refused where they do not fit", async () => {
    const { owner, agent } = await seed();
    const task = await make(owner, { assignee: agent.handle });
    await change(agent, task.ref, { status: "in_progress" });
    const one = questions[0];
    // Only with an answer, and not with options of its own.
    expect(await refused(agent, task.ref, { waiting_questions: [one] })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, { ...asks([one]), waiting_on: "approval" })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, { ...asks([one]), waiting_on: "external" })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, { ...asks([one]), waiting_options: [{ text: "Yes" }] })).toEqual([400, "INVALID_REQUEST"]);
    // One to four questions, each with two to six different options that decide nothing.
    expect(await refused(agent, task.ref, asks([]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, asks([one, one, one, one, one]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, asks([{ text: "Sure?", options: [{ text: "Yes" }] }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, asks([{ text: "Sure?", options: [{ text: "Yes" }, { text: "Yes" }] }]))).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, asks([{ text: "Sure?", options: [{ text: "Yes", decision: "approved" }, { text: "No" }] }]))).toEqual([
      400,
      "INVALID_REQUEST",
    ]);
    expect(await refused(agent, task.ref, asks([{ text: "x".repeat(201), options: one!.options }]))).toEqual([400, "INVALID_REQUEST"]);
    for (const detail of [" \n ", "x".repeat(2001)]) {
      expect(await refused(agent, task.ref, asks([{ ...one, detail }]))).toEqual([400, "INVALID_REQUEST"]);
    }
    expect(await refused(agent, task.ref, asks([{ text: "Sure?", multi: false, options: one!.options }]))).toEqual([400, "INVALID_REQUEST"]);
    // A detail goes with an answer's option, not an approval's.
    expect(
      await refused(agent, task.ref, offering("approval", [{ text: "Merge now", decision: "approved", detail: "and deploy" }])),
    ).toEqual([400, "INVALID_REQUEST"]);
    expect((await api.task(owner, task.ref)).body.task.status).toBe("in_progress");
    // Three questions are fine; so is a detail on a single question's option.
    expect((await change(agent, task.ref, asks([one, questions[1], { ...one!, text: "And then?" }]))).waiting_questions).toHaveLength(3);
    expect((await change(agent, task.ref, offering("answer", [{ text: "Yes", detail: "and deploy" }]))).waiting_options).toEqual([{ text: "Yes", detail: "and deploy" }]);
  });
});

/** A Task the seeded agent has and is at work on, which everyone sees, and two other agents to ask. */
async function asking() {
  const workspace = await seed();
  const [reviewer, other] = await inTx(async (tx) => [await createActor(tx, "agent"), await createActor(tx, "agent")]);
  const task = await make(workspace.owner, { assignee: workspace.agent.handle });
  await change(workspace.agent, task.ref, { status: "in_progress" });
  const ask = (body: Record<string, unknown> = {}) =>
    change(workspace.agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Is the plan sound?", waiting_for: reviewer.handle, ...body });
  const answer = async (caller: Caller, body: Record<string, unknown>, seen?: { upToSeq: number; messageIds?: readonly string[] }) => {
    const answered = await api.answerTask(caller, task.ref, body, seen);
    return answered.status === 200 ? answered.body.task : [answered.status, answered.error?.code];
  };
  /** Everything in the workroom, as an agent's Run would have seen it after reading it all. */
  const seenAll = async () => ({ upToSeq: (await messagesOf(database.db, task.workroom_conversation_id)).length });
  return { ...workspace, reviewer, other, task, ask, answer, seenAll };
}

describe("an answer asked of another agent", () => {
  it("waits for an agent's answer, never its approval, and only from an agent that sees the Task and does not have it", async () => {
    const { owner, agent, reviewer, task, ask } = await asking();

    expect(await refused(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "Merge?", waiting_for: reviewer.handle })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Plan?", waiting_for: agent.handle })).toEqual([400, "INVALID_REQUEST"]);
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const hidden = await make(owner, { home: `#${room.name}`, assignee: agent.handle });
    await change(agent, hidden.ref, { status: "in_progress" });
    expect(await refused(agent, hidden.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Plan?", waiting_for: reviewer.handle })).toEqual([400, "INVALID_REQUEST"]);

    const waiting = await ask();
    expect(waiting).toMatchObject({ status: "waiting", waiting_on: "answer", waiting_for: reviewer.handle, waiting_for_kind: "agent" });
    expect(waiting.waiting_event_id).toEqual(expect.any(String));
    expect(waiting.waiting_since).toEqual(expect.any(String));
    // The question is the event that asked it, and the agent asked finds the Task as waiting on it.
    const question = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1);
    expect(question).toMatchObject({ sender: agent.handle, kind: "event", content: `in progress → waiting; waits for an answer from @${reviewer.handle}: Is the plan sound?` });
    expect(refs((await api.tasks(reviewer, "?waiting_for=me")).body.tasks)).toEqual([task.ref]);
    expect((await api.inbox(reviewer)).body.entries.map((entry) => entry.conversation.target)).toContain(task.ref);

    // An approval is not kept from an agent asked for an answer: it goes to a person.
    expect((await change(agent, task.ref, { waiting_on: "approval", waiting_note: "Merge?" })).waiting_for).toBe(owner.handle);
    expect((await change(agent, task.ref, { status: "in_progress" })).waiting_for_kind).toBeNull();
  });

  it("is answered by the agent asked alone, to the question asked now, and goes back to whoever has it", async () => {
    const { owner, agent, reviewer, other, task, ask, answer, seenAll } = await asking();
    const first = await ask();

    // Nobody else answers for it, not even an owner; and an answer is no approval.
    expect(await answer(owner, { answer: "Yes." })).toEqual([403, "FORBIDDEN"]);
    expect(await answer(other, { answer: "Yes." })).toEqual([403, "FORBIDDEN"]);
    expect(await api.decideTask(reviewer, task.ref, "approve").then((each) => each.status)).toBe(403);

    // An agent answers what its Run has seen: not having seen the question, it is shown it.
    const unseen = await api.answerTask(reviewer, task.ref, { answer: "Yes." }, { upToSeq: 0 });
    expect([unseen.status, unseen.error?.code, unseen.body.unseen?.map((message) => message.id)]).toEqual([409, "UNSEEN_MESSAGES", [first.waiting_event_id]]);
    expect(await answer(reviewer, { answer: "Yes." }, { upToSeq: 0, messageIds: [first.waiting_event_id ?? ""] })).toMatchObject({
      status: "in_progress",
      waiting_on: null,
      waiting_for: null,
      waiting_for_kind: null,
      waiting_event_id: null,
      waiting_since: null,
    });
    const answered = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1);
    expect(answered).toMatchObject({ sender: reviewer.handle, kind: "event", content: "answered: Yes.; waiting → in progress" });
    const [metadata] = await database.db
      .select({ metadata: messages.metadata })
      .from(messages)
      .where(and(eq(messages.conversationId, task.workroom_conversation_id), like(messages.content, "answered:%")));
    expect(metadata?.metadata).toEqual({ wakes_assignee: true, answers: expect.any(String) as string, task_change: { ...backToWork, settled: { as: "answered", words: "Yes." } } });
    // Answered once, it waits for nothing.
    expect(await answer(reviewer, { answer: "Yes." }, await seenAll())).toEqual([409, "TASK_CONFLICT"]);

    // The same question asked again is another question: an answer to the first does not answer it.
    const second = await ask();
    expect(second.waiting_event_id).not.toBe(first.waiting_event_id);
    expect(await answer(reviewer, { answer: "Yes.", waiting_event_id: first.waiting_event_id })).toEqual([409, "TASK_CONFLICT"]);

    // Asked of someone else meanwhile, the first agent's late answer is refused, and the other's taken.
    const third = await change(agent, task.ref, { waiting_for: other.handle });
    expect(third.waiting_event_id).not.toBe(second.waiting_event_id);
    expect(await answer(reviewer, { answer: "Yes.", waiting_event_id: second.waiting_event_id }, await seenAll())).toEqual([403, "FORBIDDEN"]);
    expect(await answer(other, { answer: "No: split it.", waiting_event_id: third.waiting_event_id })).toMatchObject({ status: "in_progress" });

    // Handed on while it waits, it asks what it asked, and the answer is for whoever has it by then.
    const fourth = await ask();
    const handedOn = await change(owner, task.ref, { assignee: other.handle });
    expect([handedOn.status, handedOn.waiting_event_id]).toEqual(["waiting", fourth.waiting_event_id]);
    expect(await answer(reviewer, { answer: "Yes.", waiting_event_id: fourth.waiting_event_id }, await seenAll())).toMatchObject({ status: "in_progress", assignee: other.handle });
  });

  it("is answered by a person asked from the Task's page, naming the question", async () => {
    const { owner, agent, task } = await asking();
    const member = await inTx((tx) => createActor(tx, "human", { role: "member" }));
    const waiting = await change(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which branch?", waiting_for: member.handle });
    expect(waiting.waiting_for_kind).toBe("human");

    expect(await api.answerTask(owner, task.ref, { answer: "main", waiting_event_id: waiting.waiting_event_id }).then((each) => each.status)).toBe(403);
    const answered = await api.answerTask(member, task.ref, { answer: "main", waiting_event_id: waiting.waiting_event_id });
    expect([answered.status, answered.body.task?.status]).toEqual([200, "in_progress"]);
  });
});

describe("the labels of a Task", () => {
  it("are changed one by one: a value sets a label, null takes it away, the rest stay", async () => {
    const { owner } = await seed();
    const task = await make(owner, { labels: { area: "ci", size: "s", owner: "infra" } });

    const changedLabels = await change(owner, task.ref, { labels: { size: "m", owner: null, since: "a=b" } });

    expect(changedLabels.labels).toEqual({ area: "ci", size: "m", since: "a=b" });
    // A value may itself hold the sign that separates it from its name.
    const found = (await api.tasks(owner, "?label=since%3Da%3Db")).body.tasks;
    expect(refs(found)).toContain(task.ref);
  });
});

describe("what a Task needs done first", () => {
  it("holds it up until every one of them is done, and says which", async () => {
    const { owner } = await seed();
    const [schema, api1] = [await make(owner, { title: "Schema" }), await make(owner, { title: "API" })];
    const ui = await make(owner, { title: "UI", depends_on: [api1.ref, schema.ref, schema.id] });

    expect(ui).toMatchObject({
      blocked: true,
      depends_on: [
        { ref: schema.ref, title: "Schema", status: "todo" },
        { ref: api1.ref, title: "API", status: "todo" },
      ],
    });
    const start = await api.updateTask(owner, ui.ref, { status: "in_progress" });
    expect([start.status, start.error?.code, refs(start.body.blocked_by ?? [])]).toEqual([409, "TASK_BLOCKED", [schema.ref, api1.ref]]);

    await change(owner, schema.ref, { status: "in_progress" });
    await change(owner, schema.ref, { status: "done" });
    // A canceled Task was not done: whoever depends on it decides what that means.
    await change(owner, api1.ref, { status: "canceled" });
    const still = await api.updateTask(owner, ui.ref, { status: "in_progress" });
    expect(refs(still.body.blocked_by ?? [])).toEqual([api1.ref]);
    expect((await api.task(owner, ui.ref)).body.task).toMatchObject({ status: "todo", blocked: true });

    expect(await change(owner, ui.ref, { status: "in_progress", remove_dependencies: [api1.ref] })).toMatchObject({
      status: "in_progress",
      blocked: false,
      depends_on: [{ ref: schema.ref, status: "done" }],
    });
  });

  it("lets a Task go back to work after waiting, held up again once there, and is dropped from one Task alone", async () => {
    const { owner } = await seed();
    const [first, waiting, bystander] = [await make(owner), await make(owner), await make(owner)];
    await change(owner, waiting.ref, { status: "in_progress" });
    // While it waits, it is on its wait, not held up.
    expect(await change(owner, waiting.ref, { status: "waiting", waiting_on: "external", add_dependencies: [first.ref] })).toMatchObject({ blocked: false });
    await change(owner, bystander.ref, { add_dependencies: [first.ref] });

    // It was started already: back in progress, what it needs first holds it up again.
    expect(await change(owner, waiting.ref, { status: "in_progress" })).toMatchObject({ status: "in_progress", blocked: true });
    // Put back to To do, it is a start again, and that is held up.
    await change(owner, waiting.ref, { status: "todo" });
    expect(await refused(owner, waiting.ref, { status: "in_progress" })).toEqual([409, "TASK_BLOCKED"]);

    expect((await change(owner, waiting.ref, { status: "in_progress", remove_dependencies: [first.ref] })).depends_on).toEqual([]);
    expect(refs((await api.task(owner, bystander.ref)).body.task.depends_on)).toEqual([first.ref]);
  });

  it("takes an answer or approval to a started Task whose earlier Task was reopened, and wakes whoever has it (T-1150)", async () => {
    const { owner, agent } = await seed();
    for (const waitingOn of ["answer", "approval"] as const) {
      const first = await make(owner);
      await change(owner, first.ref, { status: "in_progress" });
      await change(owner, first.ref, { status: "done" });
      const task = await make(owner, { assignee: agent.handle, depends_on: [first.ref] });
      await change(agent, task.ref, { status: "in_progress" });
      const asked = await change(agent, task.ref, { status: "waiting", waiting_on: waitingOn, waiting_note: "Merge PR #12?" });
      // Reopened while the Task waits, as one is to open its pull request.
      await change(owner, first.ref, { status: "todo" });
      expect((await api.task(owner, task.ref)).body.task).toMatchObject({ status: "waiting", blocked: false });

      const back =
        waitingOn === "answer"
          ? await api.answerTask(owner, task.ref, { answer: "Yes, merge it.", waiting_event_id: asked.waiting_event_id })
          : await api.decideTask(owner, task.ref, "approve", { waiting_event_id: asked.waiting_event_id });
      expect([back.status, back.error?.code]).toEqual([200, undefined]);
      expect(back.body.task).toMatchObject({ status: "in_progress", blocked: true, depends_on: [{ ref: first.ref, status: "todo" }] });
      expect(back.body.task.decisions.map((each) => [each.decision, each.request])).toEqual(waitingOn === "approval" ? [["approved", "Merge PR #12?"]] : []);
      const said = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1);
      expect([said?.sender, said?.content]).toEqual([
        owner.handle,
        waitingOn === "answer" ? "answered: Yes, merge it.; waiting → in progress" : "approved: Merge PR #12?; waiting → in progress",
      ]);
      const [record] = await database.db
        .select({ metadata: messages.metadata })
        .from(messages)
        .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.content, said?.content ?? "")));
      const settled = waitingOn === "answer" ? { as: "answered", words: "Yes, merge it." } : { as: "approved" };
      expect(record?.metadata).toEqual({ wakes_assignee: true, answers: asked.waiting_event_id, task_change: { ...backToWork, settled } });
      expect((await findNeeds(database.db, 4)).some((need) => need.agentId === agent.id && need.conversationId === task.workroom_conversation_id)).toBe(true);
      // The card is answered: it is not answered twice.
      const again =
        waitingOn === "answer"
          ? await api.answerTask(owner, task.ref, { answer: "Yes, merge it.", waiting_event_id: asked.waiting_event_id })
          : await api.decideTask(owner, task.ref, "approve", { waiting_event_id: asked.waiting_event_id });
      expect([again.status, again.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    }
  });

  it("lets no agent start a Task for someone else, also one back from waiting", async () => {
    const { owner, agent } = await seed();
    const helper = await inTx((tx) => createActor(tx, "agent"));
    const task = await make(owner, { assignee: agent.handle });
    expect(await refused(agent, task.ref, { status: "in_progress", assignee: helper.handle })).toEqual([409, "TASK_CONFLICT"]);
    await change(agent, task.ref, { status: "in_progress" });
    await change(agent, task.ref, { status: "waiting", waiting_on: "external" });

    expect(await refused(agent, task.ref, { status: "in_progress", assignee: helper.handle })).toEqual([409, "TASK_CONFLICT"]);
    expect((await api.task(owner, task.ref)).body.task).toMatchObject({ status: "waiting", assignee: agent.handle });
  });

  it("counts for a start in the request that adds it", async () => {
    const { owner } = await seed();
    const [first, second] = [await make(owner), await make(owner)];

    expect(await refused(owner, second.ref, { status: "in_progress", add_dependencies: [first.ref] })).toEqual([409, "TASK_BLOCKED"]);
    // Refused whole: the dependency was not added either.
    expect((await api.task(owner, second.ref)).body.task.depends_on).toEqual([]);
  });

  it("never closes a circle, however long", async () => {
    const { owner } = await seed();
    const [a, b, c] = [await make(owner), await make(owner), await make(owner)];
    await change(owner, b.ref, { add_dependencies: [a.ref] });
    await change(owner, c.ref, { add_dependencies: [b.ref] });

    expect(await refused(owner, a.ref, { add_dependencies: [c.ref] })).toEqual([409, "DEPENDENCY_CYCLE"]);
    expect(await refused(owner, a.ref, { add_dependencies: [b.ref] })).toEqual([409, "DEPENDENCY_CYCLE"]);
    expect(await refused(owner, a.ref, { add_dependencies: [a.ref] })).toEqual([400, "INVALID_REQUEST"]);
    expect(await refused(owner, b.ref, { add_dependencies: [a.ref], remove_dependencies: [a.id] })).toEqual([400, "INVALID_REQUEST"]);
    expect((await api.task(owner, a.ref)).body.task.depends_on).toEqual([]);

    // The same two Tasks the other way round, and a second path to the same Task, are no circle.
    expect(refs((await change(owner, c.ref, { add_dependencies: [a.ref, b.ref] })).depends_on)).toEqual([a.ref, b.ref]);
    // Once the path is gone, the dependency is allowed.
    await change(owner, c.ref, { remove_dependencies: [a.ref, b.ref] });
    expect(refs((await change(owner, a.ref, { add_dependencies: [c.ref] })).depends_on)).toEqual([c.ref]);
  });

  it("is shown without its title to someone who cannot see it, and cannot be named by them", async () => {
    const { owner, agent } = await seed();
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const hidden = await make(owner, { title: "Rotate the leaked key", home: `#${secret.name}` });
    const open = await make(owner, { depends_on: [hidden.ref] });

    expect((await api.task(agent, open.ref)).body.task).toMatchObject({
      blocked: true,
      depends_on: [{ ref: hidden.ref, title: null, status: "todo" }],
    });
    expect((await api.task(owner, open.ref)).body.task.depends_on).toEqual([{ ref: hidden.ref, title: "Rotate the leaked key", status: "todo" }]);
    expect((await api.createTask(agent, { title: "x", depends_on: [hidden.ref] })).error?.code).toBe("TASK_NOT_FOUND");
    expect(await refused(agent, open.ref, { remove_dependencies: [hidden.ref] })).toEqual([404, "TASK_NOT_FOUND"]);
  });
});

describe("listing Tasks", () => {
  it("shows open Tasks newest first unless asked otherwise, and filters by status, assignee and label", async () => {
    const { owner, agent } = await seed();
    // A Home of their own, so the list is this test's alone.
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const here = { home: `#${room.name}` };
    const todo = await make(owner, { ...here, labels: { area: "ci" } });
    const mine = await make(owner, { ...here, assignee: agent.handle, labels: { area: "ci", size: "s" } });
    const closed = await make(owner, here);
    await change(owner, closed.ref, { status: "canceled" });
    const backlog = await make(owner, { ...here, backlog: true });
    const waiting = await make(owner, here);
    await change(owner, waiting.ref, { status: "in_progress" });
    await change(owner, waiting.ref, { status: "waiting", waiting_on: "external" });
    const inRoom = async (actor: TestActor, query: string) =>
      refs((await api.tasks(actor, query)).body.tasks.filter((task) => task.home?.id === room.id));

    expect(await inRoom(owner, "")).toEqual([waiting.ref, backlog.ref, mine.ref, todo.ref]);
    expect(await inRoom(owner, "?status=all")).toEqual([waiting.ref, backlog.ref, closed.ref, mine.ref, todo.ref]);
    expect(await inRoom(owner, "?status=canceled,backlog")).toEqual([backlog.ref, closed.ref]);
    expect(await inRoom(owner, `?assignee=${agent.handle}`)).toEqual([mine.ref]);
    expect(await inRoom(agent, "?assignee=me")).toEqual([mine.ref]);
    expect(await inRoom(owner, "?assignee=me")).toEqual([waiting.ref]);
    expect(await inRoom(owner, "?label=area%3Dci")).toEqual([mine.ref, todo.ref]);
    expect(await inRoom(owner, "?label=size%3Ds")).toEqual([mine.ref]);
    expect(await inRoom(owner, "?label=size%3Dm")).toEqual([]);
    expect((await api.tasks(owner, "?status=sleeping")).error?.code).toBe("INVALID_REQUEST");
    expect((await api.tasks(owner, "?assignee=nobody-here")).error?.code).toBe("INVALID_REQUEST");
  });

  it("shows as ready what the caller could start now: todo, held up by nothing, and nobody else's", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const here = { home: `#${room.name}` };
    const free = await make(owner, here);
    const forAgent = await make(owner, { ...here, assignee: agent.handle });
    const forOwner = await make(owner, { ...here, assignee: owner.handle });
    const blocked = await make(owner, { ...here, depends_on: [free.ref] });
    await make(owner, { ...here, backlog: true });
    const started = await make(owner, here);
    await change(owner, started.ref, { status: "in_progress" });
    const ready = async (actor: TestActor) =>
      refs((await api.tasks(actor, "?ready=true")).body.tasks.filter((task) => task.home?.id === room.id));

    expect(await ready(agent)).toEqual([forAgent.ref, free.ref]);
    expect(await ready(owner)).toEqual([forOwner.ref, free.ref]);

    await change(owner, free.ref, { status: "in_progress" });
    await change(owner, free.ref, { status: "done" });
    expect(await ready(agent)).toEqual([blocked.ref, forAgent.ref]);

    // What was given up was not done: it still holds up what needs it.
    const givenUp = await make(owner, here);
    const needsIt = await make(owner, { ...here, depends_on: [givenUp.ref] });
    await change(owner, givenUp.ref, { status: "canceled" });
    expect(await ready(agent)).not.toContain(needsIt.ref);
  });

  it("narrows to one Home, matched by id, leaving out Tasks with another Home or none", async () => {
    const { owner, agent } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const other = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const here = await make(owner, { home: `#${room.name}` });
    await make(owner, { home: `#${other.name}` });
    await make(owner, { home: null });
    const direct = await make(owner, { home: `@${agent.handle}` });
    const listed = async (query: string) => refs((await api.tasks(owner, query)).body.tasks);

    expect(await listed(`?home=${encodeURIComponent(`#${room.name}`)}`)).toEqual([here.ref]);
    expect(await listed(`?home=${encodeURIComponent(`@${agent.handle}`)}`)).toEqual([direct.ref]);
    expect(await listed(`?home=${encodeURIComponent(`#${room.name}`)}&ready=true`)).toEqual([here.ref]);

    // An archived Home gives up its name but is still found by its id.
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, room.id));
    expect(await listed(`?home=${room.id}`)).toEqual([here.ref]);
    expect((await api.tasks(owner, `?home=${encodeURIComponent(`#${room.name}`)}`)).status).toBe(404);

    expect((await api.tasks(owner, `?home=${here.ref}`)).error?.code).toBe("INVALID_REQUEST");
    const outsider = await inTx((tx) => createActor(tx, "human"));
    expect((await api.tasks(outsider, `?home=${other.id}`)).status).toBe(404);
  });

  it("says when there are more than it shows", async () => {
    const { owner } = await seed();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    for (const title of ["one", "two", "three"]) await make(owner, { title, home: `#${room.name}`, labels: { batch: room.id.slice(0, 8) } });
    const label = `label=batch%3D${room.id.slice(0, 8)}`;

    const some = (await api.tasks(owner, `?${label}&limit=2`)).body;
    const all = (await api.tasks(owner, `?${label}&limit=3`)).body;

    expect([some.tasks.map((task) => task.title), some.truncated]).toEqual([["three", "two"], true]);
    expect([all.tasks.length, all.truncated]).toEqual([3, false]);
  });

  it("finds every Task from given origin messages or references, even past the newest closed ones, and hides unseen ones", async () => {
    const { owner, agent, channelName } = await seed();
    const outsider = await inTx((tx) => createActor(tx, "human"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const channel = `#${channelName}`;

    const firstRoot = (await api.send(owner, channel, "early request")).body.message;
    const oldTask = await make(agent, { title: "Early fix", from_message: { target: channel, seq: firstRoot.conv_seq } });
    const secondTask = await make(agent, { title: "Early follow-up", from_message: { target: channel, seq: firstRoot.conv_seq } });
    await change(agent, oldTask.ref, { status: "in_progress" });
    await change(agent, oldTask.ref, { status: "done", result: "Done long ago." });

    const secretRoot = (await api.send(owner, `#${secret.name}`, "private request")).body.message;
    const secretTask = await make(owner, { title: "Secret work", from_message: { target: `#${secret.name}`, seq: secretRoot.conv_seq } });

    // Close 35 newer Tasks so `oldTask` falls past the board's newest-30 closed window.
    for (let index = 0; index < 35; index += 1) {
      const filler = await make(owner, { title: `filler ${index}`, home: channel });
      await change(owner, filler.ref, { status: "canceled" });
    }
    expect((await api.tasks(owner, "?status=done,canceled&limit=30")).body.tasks.map((task) => task.ref)).not.toContain(oldTask.ref);

    const byOrigin = (await api.tasks(owner, `?status=all&origin_message_id=${firstRoot.id},${secretRoot.id}&limit=200`)).body.tasks;
    expect(byOrigin.map((task) => task.ref)).toEqual([secretTask.ref, secondTask.ref, oldTask.ref]);

    const forOutsider = (await api.tasks(outsider, `?status=all&origin_message_id=${firstRoot.id},${secretRoot.id}&limit=200`)).body.tasks;
    expect(forOutsider.map((task) => task.ref)).toEqual([secondTask.ref, oldTask.ref]);

    const byRef = (await api.tasks(outsider, `?status=all&ref=${oldTask.ref.toLowerCase()},${secretTask.ref}`)).body.tasks;
    expect(byRef.map((task) => task.ref)).toEqual([oldTask.ref]);

    const firstPage = (await api.tasks(owner, `?status=all&origin_message_id=${firstRoot.id}&limit=1`)).body;
    expect([firstPage.tasks.map((task) => task.ref), firstPage.truncated]).toEqual([[secondTask.ref], true]);
    const secondPage = (await api.tasks(owner, `?status=all&origin_message_id=${firstRoot.id}&limit=1&before=${secondTask.ref}`)).body;
    expect([secondPage.tasks.map((task) => task.ref), secondPage.truncated]).toEqual([[oldTask.ref], false]);
  });
});

/** A Task made by the agent from what the owner said in the channel, and the reports in that message's thread. */
async function fromTheChannel() {
  const workspace = await seed();
  const channel = `#${workspace.channelName}`;
  const asked = (await api.send(workspace.owner, channel, "the build is red again")).body.message;
  const thread = `${channel}:${asked.conv_seq}`;
  const task = await make(workspace.agent, { from_message: { target: channel, seq: asked.conv_seq } });
  const channelTail = async () =>
    (await messagesOf(database.db, workspace.channelId)).slice(1).map((message) => [message.kind, message.content]);
  const reports = async () => {
    const [row] = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, asked.id)));
    return row === undefined ? [] : (await messagesOf(database.db, row.id)).map((message) => [message.kind, message.content]);
  };
  return { ...workspace, channel, asked, thread, task, channelTail, reports };
}

describe("a Task that came from a message", () => {
  it("reports into the thread under a channel message when it is made, waits for a person or is closed, leaving the channel untouched", async () => {
    const { owner, agent, channel, channelId, asked, thread, task, channelTail, reports } = await fromTheChannel();
    const bystander = await inTx((tx) => createActor(tx, "human"));
    const watcher = await inTx((tx) => createActor(tx, "agent"));
    await inTx((tx) => tx.insert(conversationMembers).values({ conversationId: channelId, actorId: watcher.id, watchFromSeq: asked.conv_seq }));
    // Bystander already read the root message in the channel before the Task reported back.
    await api.markRead(bystander, channel, { up_to_seq: asked.conv_seq });
    announced.length = 0;

    const made = [["projection", `${task.ref} was created: Fix the flaky test`]];
    expect(await reports()).toEqual(made);
    await change(agent, task.ref, { status: "in_progress" });
    expect(await reports()).toEqual(made);
    await change(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: `May I force-push to main? cc @${watcher.handle}` });
    // The same wait, said again or renamed meanwhile, is not reported twice; a new question is.
    await change(agent, task.ref, { waiting_on: "approval", waiting_note: `May I force-push to main? cc @${watcher.handle}`, title: "Fix the build" });
    await change(agent, task.ref, { waiting_on: "answer", waiting_note: "Which branch, then?" });
    // Waiting for something outside Pier asks nothing of anyone here.
    await change(agent, task.ref, { status: "in_progress" });
    await change(agent, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "CI run 812" });
    // Nor does asking another agent: that is between them, in the workroom.
    const reviewer = await inTx((tx) => createActor(tx, "agent"));
    await change(agent, task.ref, { waiting_on: "answer", waiting_note: "Is the plan sound?", waiting_for: reviewer.handle });
    await change(agent, task.ref, { status: "in_progress" });
    await change(agent, task.ref, { status: "done", result: "Fixed in a3a7d45." });
    await change(agent, task.ref, { result: "Fixed in a3a7d45, and backported." });
    await change(owner, task.ref, { status: "todo" });
    await change(owner, task.ref, { status: "canceled" });

    expect(await channelTail()).toEqual([]);
    expect(await reports()).toEqual([
      ...made,
      ["projection", `${task.ref} waits for a person's approval: Fix the flaky test\nMay I force-push to main? cc @${watcher.handle}\nIts conversation is ${task.ref}.`],
      ["projection", `${task.ref} waits for a person's answer: Fix the build\nWhich branch, then?\nIts conversation is ${task.ref}.`],
      ["projection", `${task.ref} is done: Fix the build\nFixed in a3a7d45.`],
      ["projection", `${task.ref} was canceled: Fix the build`],
    ]);

    // Owner wrote the root message so follows the thread. Of the five, only that it was done is news: it was made as
    // asked, what it waited for is settled, and the owner canceled it (T-1051). None is unread in the channel.
    const ownerInbox = (await api.inbox(owner)).body.entries;
    expect(ownerInbox.find((entry) => entry.conversation.id === channelId)).toBeUndefined();
    expect(ownerInbox.find((entry) => entry.conversation.target === thread)?.unread).toBe(1);
    // A channel member who did not join the thread gets neither channel unread nor thread unread.
    const bystanderInbox = (await api.inbox(bystander)).body.entries;
    expect(bystanderInbox.find((entry) => entry.conversation.id === channelId)).toBeUndefined();
    expect(bystanderInbox.find((entry) => entry.conversation.target === thread)).toBeUndefined();

    const threadRead = (await api.read(owner, thread)).body;
    const threadId = threadRead.conversation.id;
    // Each is announced on the thread, by whoever did it; the parent channel's unread count does not grow, and no agent is woken.
    expect(announced.map((message) => [message.conversation_id, message.kind, message.sender_handle, message.task_ref])).toEqual([
      [threadId, "projection", agent.handle, task.ref],
      [threadId, "projection", agent.handle, task.ref],
      [threadId, "projection", agent.handle, task.ref],
      [threadId, "projection", owner.handle, task.ref],
    ]);
    // Projections wake nobody, even when they start a thread in a watched channel and mention an agent.
    const needsInChannelOrThread = (await findNeeds(database.db, 4)).filter(
      (need) => need.conversationId === channelId || need.conversationId === threadId,
    );
    expect(needsInChannelOrThread).toEqual([]);
    // Read back, the channel's root message shows 5 replies in its thread, and each projection in the thread names its Task.
    const channelPage = (await api.read(owner, channel)).body.messages;
    expect(channelPage.map((message) => [message.conv_seq, message.thread_replies, message.task_ref])).toEqual([[1, 5, undefined]]);
    expect(threadRead.messages.map((message) => message.task_ref)).toEqual([task.ref, task.ref, task.ref, task.ref, task.ref]);
    expect(threadRead.messages.map((message) => typeof message.waiting_event_id === "string")).toEqual([false, true, true, false, false]);
  });

  it("records who asked the current question on the Task and ties each waiting projection to its waiting event", async () => {
    const { owner, agent, thread, task } = await fromTheChannel();
    const helper = await inTx((tx) => createActor(tx, "human"));

    await change(agent, task.ref, { status: "in_progress" });
    const askedByAgent = await change(agent, task.ref, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: owner.handle,
      waiting_note: "Merge PR #81?",
    });
    expect(askedByAgent.waiting_by).toBe(agent.handle);
    expect(askedByAgent.waiting_event_id).toEqual(expect.any(String));

    // A person may ask on behalf of the Task's assignee: waiting_by names the sender of the waiting event, not assignee.
    const askedByHelper = await change(helper, task.ref, {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: owner.handle,
      waiting_note: "Merge PR #81 after rebase?",
    });
    expect(askedByHelper.assignee).toBe(agent.handle);
    expect(askedByHelper.waiting_by).toBe(helper.handle);
    expect(askedByHelper.waiting_event_id).not.toBe(askedByAgent.waiting_event_id);

    // Reassigning a waiting Task leaves its question as it was asked, and reports nothing again.
    const secondAgent = await inTx((tx) => createActor(tx, "agent"));
    const handedOn = await change(helper, task.ref, { assignee: secondAgent.handle });
    expect(handedOn.assignee).toBe(secondAgent.handle);
    expect(handedOn.waiting_by).toBe(helper.handle);
    expect(handedOn.waiting_event_id).toBe(askedByHelper.waiting_event_id);

    const projections = (await api.read(owner, thread)).body.messages;
    expect(projections.map((message) => [message.sender_handle, message.waiting_event_id])).toEqual([
      [agent.handle, undefined],
      [agent.handle, askedByAgent.waiting_event_id],
      [helper.handle, askedByHelper.waiting_event_id],
    ]);

    const answered = await api.answerTask(owner, task.ref, {
      answer: "Merged",
      waiting_event_id: handedOn.waiting_event_id ?? undefined,
    });
    expect(answered.status).toBe(200);
    expect(answered.body.task.waiting_by).toBeNull();
    expect(answered.body.task.waiting_event_id).toBeNull();
  });

  it("holds an agent speaking in the thread to the Freshness Gate after a projection, without blocking the parent channel", async () => {
    const { agent, channel, asked, thread, task } = await fromTheChannel();
    const speaker = await inTx((tx) => createActor(tx, "agent"));
    // Speaker has already read the parent channel up to the root message.
    await api.read(speaker, channel);

    await change(agent, task.ref, { status: "in_progress" });
    await change(agent, task.ref, { status: "done", result: "Shipped." });

    // Speaking in the parent channel is not held up by the projection in the thread.
    const inChannel = await api.send(speaker, channel, "unrelated channel update");
    expect(inChannel.status, JSON.stringify(inChannel.body)).toBe(201);

    // Speaking in the thread without having seen the projection is refused with 409 UNSEEN_MESSAGES.
    const unseenRefusal = await api.send(speaker, thread, "following up in thread");
    expect([unseenRefusal.status, unseenRefusal.error?.code]).toEqual([409, "UNSEEN_MESSAGES"]);

    // After reading the thread, the agent may speak in it.
    await api.read(speaker, thread);
    const allowed = await api.send(speaker, thread, "following up after reading");
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect(asked.conv_seq).toBe(1);
  });

  it("projects into a private channel's thread, and stays in the same conversation for a thread, DM, Task or Doc", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id, agent.id]));
    const secretTarget = `#${secret.name}`;
    const secretAsked = (await api.send(owner, secretTarget, "handle this privately")).body.message;
    const fromSecret = await make(agent, { from_message: { target: secretTarget, seq: secretAsked.conv_seq } });
    await change(agent, fromSecret.ref, { status: "canceled", result: "Done elsewhere." });

    expect((await messagesOf(database.db, secret.id)).map((message) => message.kind)).toEqual(["chat"]);
    expect((await api.read(owner, `${secretTarget}:${secretAsked.conv_seq}`)).body.messages.map((message) => message.task_ref)).toEqual([
      fromSecret.ref,
      fromSecret.ref,
    ]);

    // Origins already inside a thread, DM, Task workroom or Doc conversation stay in that conversation.
    const rootMsg = (await api.send(owner, channel, "root")).body.message;
    const threadTarget = `${channel}:${rootMsg.conv_seq}`;
    const inThread = (await api.send(owner, threadTarget, "sub-request")).body.message;
    const inDm = (await api.send(owner, `@${agent.handle}`, "dm request")).body.message;
    const parentTask = await make(owner, { title: "Parent" });
    const inTask = (await api.send(owner, parentTask.ref, "task request")).body.message;
    const doc = (await api.createDoc(owner, { title: "Spec", content: "v1" })).body.doc;
    const inDoc = (await api.send(owner, doc.ref, "doc request")).body.message;

    for (const [agentTarget, ownerTarget, msg] of [
      [threadTarget, threadTarget, inThread],
      [`@${owner.handle}`, `@${agent.handle}`, inDm],
      [parentTask.ref, parentTask.ref, inTask],
      [doc.ref, doc.ref, inDoc],
    ] as const) {
      const spawned = await make(agent, { from_message: { target: agentTarget, seq: msg.conv_seq } });
      const madeHere = (await api.read(owner, ownerTarget)).body.messages.at(-1);
      expect([madeHere?.kind, madeHere?.task_ref, madeHere?.content]).toEqual(["projection", spawned.ref, `${spawned.ref} was created: Fix the flaky test`]);
      await change(agent, spawned.ref, { status: "canceled" });
      const readBack = (await api.read(owner, ownerTarget)).body.messages;
      expect(readBack.at(-1)?.task_ref).toBe(spawned.ref);
    }
  });

  it("has whoever asked following it, so that its questions reach them", async () => {
    const { owner, task } = await fromTheChannel();

    const other = await inTx((tx) => createActor(tx, "human"));
    await api.send(other, task.ref, "any news?");

    expect((await api.inbox(owner)).body.entries.find((entry) => entry.conversation.target === task.ref)?.unread).toBe(1);
  });

  it("says where it came from that it was made, with its number and whom it is for, waking nobody and holding nobody up", async () => {
    const { owner, agent, channelName, channelId } = await seed();
    const channel = `#${channelName}`;
    const asked = (await api.send(owner, channel, "the build is red again")).body.message;
    const thread = `${channel}:${asked.conv_seq}`;
    const speaker = await inTx((tx) => createActor(tx, "agent"));
    await inTx((tx) => tx.insert(conversationMembers).values({ conversationId: channelId, actorId: speaker.id, watchFromSeq: 0 }));
    await api.read(speaker, channel);
    announced.length = 0;

    // Two Tasks of one title from one message, made one after the other: each line names the Task its maker was given.
    const first = await make(agent, { title: "Same title", assignee: agent.handle, from_message: { target: channel, seq: asked.conv_seq } });
    const second = await make(agent, { title: "Same title", backlog: true, from_message: { target: channel, seq: asked.conv_seq } });
    expect(first.ref).not.toBe(second.ref);

    const threadRead = (await api.read(agent, thread)).body;
    expect(threadRead.messages.map((message) => [message.kind, message.sender_handle, message.task_ref, message.content])).toEqual([
      ["projection", agent.handle, first.ref, `${first.ref} was created for @${agent.handle}: Same title`],
      ["projection", agent.handle, second.ref, `${second.ref} was created: Same title`],
    ]);
    const stored = await database.db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.conversationId, threadRead.conversation.id));
    expect(stored.map((row) => row.metadata)).toEqual([
      { task_ref: first.ref, task_status: "todo" },
      { task_ref: second.ref, task_status: "backlog" },
    ]);
    // Told to whoever has the page open, like any message; nothing in the channel itself.
    expect(announced.filter((message) => message.kind === "projection").map((message) => [message.conversation_id, message.task_ref])).toEqual([
      [threadRead.conversation.id, first.ref],
      [threadRead.conversation.id, second.ref],
    ]);
    expect((await messagesOf(database.db, channelId)).map((message) => message.kind)).toEqual(["chat"]);
    // No news for whoever asked (T-1051), though they follow the thread now; it wakes no agent, not even the one it names.
    expect((await api.inbox(owner)).body.entries.find((entry) => entry.conversation.target === thread)).toBeUndefined();
    expect((await findNeeds(database.db, 4)).filter((need) => need.conversationId === threadRead.conversation.id || need.conversationId === channelId)).toEqual([]);
    // Whoever goes on with the question in the thread need not read it first.
    const goesOn = await api.send(speaker, thread, "it is the cache, by the way");
    expect(goesOn.status, JSON.stringify(goesOn.body)).toBe(201);
  });

  it("reports nowhere when it came from no message, or its conversation has been archived", async () => {
    const { owner, agent, channel, channelId, asked, task, channelTail, reports } = await fromTheChannel();
    const reply = (await api.send(owner, `${channel}:${asked.conv_seq}`, "in the thread")).body.message;
    const fromThread = await make(agent, { from_message: { target: `${channel}:${asked.conv_seq}`, seq: reply.conv_seq } });
    const homeOnly = await make(owner, { home: `#${(await seed()).channelName}` });
    const reportedBefore = (await reports()).filter(([kind]) => kind === "projection");
    // Each was reported when it was made, the second one in the thread it came from.
    expect(reportedBefore.map(([, content]) => content)).toEqual([`${task.ref} was created: Fix the flaky test`, `${fromThread.ref} was created: Fix the flaky test`]);
    announced.length = 0;

    await change(owner, homeOnly.ref, { status: "canceled" });
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, channelId));
    await change(owner, task.ref, { status: "canceled", result: "Too late." });
    await change(owner, fromThread.ref, { status: "canceled", result: "Parent archived." });

    expect([await channelTail(), (await reports()).filter(([kind]) => kind === "projection"), announced]).toEqual([[], reportedBefore, []]);
    await database.db.update(conversations).set({ archivedAt: null }).where(eq(conversations.id, channelId));
  });
});

describe("a Task that others were waiting for", () => {
  it("tells each of them when it is done and nothing else holds them up, and none before", async () => {
    const { owner } = await seed();
    const [first, second] = [await make(owner, { title: "First" }), await make(owner, { title: "Second" })];
    const needsFirst = await make(owner, { depends_on: [first.ref] });
    const needsBoth = await make(owner, { depends_on: [first.ref, second.ref] });
    const closedMeanwhile = await make(owner, { depends_on: [first.ref] });
    await change(owner, closedMeanwhile.ref, { status: "canceled" });
    const told = async (task: TaskDto) => (await events(task)).slice(1).map(([, content]) => content);

    await change(owner, first.ref, { status: "canceled" });
    expect(await told(needsFirst)).toEqual([]);
    await change(owner, first.ref, { status: "todo" });
    await change(owner, first.ref, { status: "in_progress" });
    await change(owner, first.ref, { status: "done" });

    const freed = `${first.ref}, which this needed first, is done. Nothing holds this up now.`;
    expect([await told(needsFirst), await told(needsBoth)]).toEqual([[freed], []]);
    // Said once: what happens to the Task after it is done is not its being done again.
    await change(owner, first.ref, { result: "With a note added later." });
    expect(await told(needsFirst)).toEqual([freed]);
    expect((await events(closedMeanwhile)).some(([, content]) => content === freed)).toBe(false);

    await change(owner, second.ref, { status: "in_progress" });
    await change(owner, second.ref, { status: "done" });
    expect(await told(needsBoth)).toEqual([`${second.ref}, which this needed first, is done. Nothing holds this up now.`]);
    // A record in the workroom, not news: whoever has the Task is woken for it, nobody's inbox counts it.
    expect((await api.inbox(owner)).body.entries.filter((entry) => [needsFirst.ref, needsBoth.ref].includes(entry.conversation.target))).toEqual([]);
  });

  it("tells one still in the backlog that it stays there until it is moved to todo (T-1551)", async () => {
    const { owner } = await seed();
    const [first, second] = [await make(owner, { title: "First" }), await make(owner, { title: "Second" })];
    const later = await make(owner, { backlog: true, depends_on: [first.ref, second.ref] });
    const told = async () => (await events(later)).slice(1).map(([, content]) => content);

    await change(owner, first.ref, { status: "in_progress" });
    await change(owner, first.ref, { status: "done" });
    expect(await told()).toEqual([]);
    await change(owner, second.ref, { status: "in_progress" });
    await change(owner, second.ref, { status: "done" });

    expect(await told()).toEqual([`${second.ref}, which this needed first, is done. This is still in the backlog: it is not picked up until it is moved to todo.`]);
  });
});

/** A Task the workspace's agent has, with a live Run of its own, as after the agent was woken for it. */
async function taskAtWork(workspace: Workspace) {
  const task = await make(workspace.owner, { assignee: workspace.agent.handle });
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  return { task, run };
}
const worktreeOf = (task: TaskDto, repo = "/home/luo/code/app") => ({
  repo_path: repo,
  path: `/home/luo/.pier/worktrees/${task.ref}/${repo.split("/").at(-1)}`,
  branch: `pier/${task.ref}`,
});
const toSettle = async (workspace: Workspace) => (await workspacesToSettle(database.db, [workspace.runnerId])).map(({ frame }) => frame);
const settled = (workspace: Workspace, task: TaskDto, outcome: "removed" | "kept", reason?: string, runnerId = workspace.runnerId) =>
  inTx((tx) => workspaceSettled(tx, runnerId, { type: "workspace:settled", task_ref: task.ref, path: worktreeOf(task).path, outcome, reason }));
/** Without the computer each is on, which is looked at where one is recorded. */
const shownWorkspaces = async (caller: Caller, task: TaskDto) =>
  (await api.task(caller, task.ref)).body.task.workspaces.map(({ repo_path, path, branch }) => ({ repo_path, path, branch }));
const unreadIn = async (caller: Caller, task: TaskDto) =>
  (await api.inbox(caller)).body.entries.find((entry) => entry.conversation.target === task.ref)?.unread ?? 0;

describe("where a Task's code is worked on", () => {
  it("is recorded for the Task's own Run, shown on the Task, and said in its workroom once", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    expect(task.workspaces).toEqual([]);
    const unreadBefore = await unreadIn(workspace.owner, task);

    changed.length = 0;
    const recorded = await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));

    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.task.workspaces).toEqual([{ ...worktreeOf(task), computer: `laptop-${workspace.owner.handle}` }]);
    expect(changed).toEqual([task.ref]);
    expect((await events(task)).at(-1)).toEqual([
      "event",
      `works in /home/luo/.pier/worktrees/${task.ref}/app, on branch pier/${task.ref} of /home/luo/code/app`,
    ]);
    // A record, not news.
    expect(await unreadIn(workspace.owner, task)).toBe(unreadBefore);

    // The daemon says it again whenever the Run asks; the workroom hears of it once.
    const said = (await events(task)).length;
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    expect((await events(task)).length).toBe(said);
    expect(await shownWorkspaces(workspace.owner, task)).toEqual([worktreeOf(task)]);

    // One for each repository the Task works on, in the order of their paths.
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task, "/home/luo/code/api"));
    expect(await shownWorkspaces(workspace.owner, task)).toEqual([worktreeOf(task, "/home/luo/code/api"), worktreeOf(task)]);
    expect((await events(task)).length).toBe(said + 1);
    // Each is told apart by its repository: said again in any order, none of them is new.
    for (const repo of ["app", "api", "api", "app"]) await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task, `/home/luo/code/${repo}`));
    expect((await events(task)).length).toBe(said + 1);
  });

  it("is recorded for nobody else: not a person, not another Run of the agent, not a Run that has ended", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    const other = await taskAtWork(workspace);
    const elsewhere = await inTx((tx) => startRun(tx, workspace));
    const record = async (caller: Caller, ref: string, body: unknown = worktreeOf(task)) => {
      const answer = await api.recordWorkspace(caller, ref, body);
      return [answer.status, answer.error?.code];
    };

    expect(await record(workspace.owner, task.ref)).toEqual([403, "FORBIDDEN"]);
    expect(await record(workspace.agent, task.ref)).toEqual([403, "FORBIDDEN"]);
    expect(await record(elsewhere.asRun, task.ref)).toEqual([409, "TASK_CONFLICT"]);
    expect(await record(other.run.asRun, task.ref)).toEqual([409, "TASK_CONFLICT"]);
    expect(await record(run.asRun, "T-999999")).toEqual([404, "TASK_NOT_FOUND"]);
    // A Task the agent cannot see is not there for it, rather than someone else's.
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.owner.id]));
    const unseen = await make(workspace.owner, { home: `#${secret.name}` });
    expect(await record(elsewhere.asRun, unseen.ref)).toEqual([404, "TASK_NOT_FOUND"]);
    expect(await record(run.asRun, task.ref, { ...worktreeOf(task), path: "worktrees/app" })).toEqual([400, "INVALID_REQUEST"]);
    expect(await record(run.asRun, task.ref, { path: worktreeOf(task).path })).toEqual([400, "INVALID_REQUEST"]);
    await setRunStatus(database.db, run.id, "fenced");
    expect(await record(run.asRun, task.ref)).toEqual([409, "LEASE_FENCED"]);

    expect(await shownWorkspaces(workspace.owner, task)).toEqual([]);
    expect(await shownWorkspaces(workspace.owner, other.task)).toEqual([]);
  });

  it("is looked at by its machine once the Task is closed and no Run of it is live, and not before", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    const frame = { type: "workspace:settle", task_ref: task.ref, repo_path: "/home/luo/code/app", path: worktreeOf(task).path };
    expect(await toSettle(workspace)).toEqual([]);

    // Closed by its own Run, which finishes its turn.
    await change(run.asRun, task.ref, { status: "in_progress" });
    await change(run.asRun, task.ref, { status: "done", result: "Fixed." });
    expect(await toSettle(workspace)).toEqual([]);
    await setRunStatus(database.db, run.id, "idle");
    expect(await toSettle(workspace)).toEqual([]);

    await setRunStatus(database.db, run.id, "stopped");
    expect(await toSettle(workspace)).toEqual([frame]);
    // Asked of the machine it is on, and of no other.
    const elsewhere = await seed();
    expect(await toSettle(elsewhere)).toEqual([]);
    // Until it answers, the question stands.
    expect(await toSettle(workspace)).toEqual([frame]);
  });

  it("is forgotten when its machine removed it, which the workroom records", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    await change(workspace.owner, task.ref, { status: "canceled" });
    const unreadBefore = await unreadIn(workspace.owner, task);

    // Another machine's word about it counts for nothing.
    expect(await settled(workspace, task, "removed", undefined, (await seed()).runnerId)).toBeUndefined();
    expect(await toSettle(workspace)).toHaveLength(1);

    expect(await settled(workspace, task, "removed")).toBe(task.workroom_conversation_id);

    expect(await shownWorkspaces(workspace.owner, task)).toEqual([]);
    expect(await toSettle(workspace)).toEqual([]);
    expect((await events(task)).at(-1)).toEqual([
      "event",
      `the worktree at ${worktreeOf(task).path} was removed; its branch pier/${task.ref} stays in /home/luo/code/app`,
    ]);
    expect(await unreadIn(workspace.owner, task)).toBe(unreadBefore);
    // Said twice by a daemon that was not sure it was heard: nothing more happens.
    const said = (await events(task)).length;
    expect(await settled(workspace, task, "removed")).toBeUndefined();
    expect((await events(task)).length).toBe(said);
  });

  it("is settled one worktree at a time when the Task has several", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    // The one settled is neither the first recorded nor the first by path.
    const [app, other, last] = [worktreeOf(task), worktreeOf(task, "/home/luo/code/api"), worktreeOf(task, "/home/luo/code/web")];
    for (const each of [app, other, last]) await api.recordWorkspace(run.asRun, task.ref, each);
    await change(workspace.owner, task.ref, { status: "canceled" });
    expect((await toSettle(workspace)).map((frame) => frame.path)).toEqual([other.path, app.path, last.path]);

    await inTx((tx) => workspaceSettled(tx, workspace.runnerId, { type: "workspace:settled", task_ref: task.ref, path: last.path, outcome: "removed" }));

    expect(await shownWorkspaces(workspace.owner, task)).toEqual([other, app]);
    expect((await toSettle(workspace)).map((frame) => frame.path)).toEqual([other.path, app.path]);
    expect((await events(task)).at(-1)?.[1]).toBe(`the worktree at ${last.path} was removed; its branch pier/${task.ref} stays in /home/luo/code/web`);
  });

  it("stays on the Task when its machine left it in place, which is news with the reason; it is not asked about again", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    await change(workspace.owner, task.ref, { status: "canceled" });
    const unreadBefore = await unreadIn(workspace.owner, task);

    expect(await settled(workspace, task, "kept", "it has changes that are not committed")).toBe(task.workroom_conversation_id);

    expect(await shownWorkspaces(workspace.owner, task)).toEqual([worktreeOf(task)]);
    expect((await events(task)).at(-1)).toEqual([
      "event",
      `the worktree at ${worktreeOf(task).path} was left in place because it has changes that are not committed`,
    ]);
    expect(await unreadIn(workspace.owner, task)).toBe(unreadBefore + 1);
    expect(await toSettle(workspace)).toEqual([]);
    const said = (await events(task)).length;
    expect(await settled(workspace, task, "kept", "it has changes that are not committed")).toBeUndefined();
    expect((await events(task)).length).toBe(said);
    // Whatever else happens to the closed Task, the question is not put again.
    await change(workspace.owner, task.ref, { labels: { area: "build" } });
    expect(await toSettle(workspace)).toEqual([]);

    // Unless the Task, closed as it is, is at work there once more: someone spoke in its workroom, and its new Run asked for the place.
    const later = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
    expect((await api.recordWorkspace(later.asRun, task.ref, worktreeOf(task))).status).toBe(200);
    expect((await events(task)).length).toBe(said + 1);
    expect(await toSettle(workspace)).toEqual([]);
    await setRunStatus(database.db, later.id, "stopped");
    expect(await toSettle(workspace)).toHaveLength(1);
  });

  it("is looked at afresh when a Task that was reopened is closed again", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    await change(workspace.owner, task.ref, { status: "canceled" });
    await settled(workspace, task, "kept", "it has changes that are not committed");

    await change(workspace.owner, task.ref, { status: "todo" });
    expect(await toSettle(workspace)).toEqual([]);
    // An answer that was on its way when the Task was reopened: the Task is at work there again.
    const said = (await events(task)).length;
    expect(await settled(workspace, task, "kept", "it has changes that are not committed")).toBeUndefined();
    expect((await events(task)).length).toBe(said);

    await change(workspace.owner, task.ref, { status: "canceled" });
    expect(await toSettle(workspace)).toHaveLength(1);
    expect(await settled(workspace, task, "removed")).toBe(task.workroom_conversation_id);
    expect(await shownWorkspaces(workspace.owner, task)).toEqual([]);
  });

  it("stays on a Task taken up again when word that it was removed comes late", async () => {
    const workspace = await seed();
    const { task, run } = await taskAtWork(workspace);
    await api.recordWorkspace(run.asRun, task.ref, worktreeOf(task));
    await change(workspace.owner, task.ref, { status: "canceled" });
    expect(await toSettle(workspace)).toHaveLength(1);
    const late = async (outcome: "removed" | "kept") => {
      const said = (await events(task)).length;
      expect(await settled(workspace, task, outcome, "it has changes that are not committed")).toBeUndefined();
      expect(await shownWorkspaces(workspace.owner, task)).toEqual([worktreeOf(task)]);
      expect((await events(task)).length).toBe(said);
    };

    // Reopened since the machine was asked, then at work in the same place again.
    await change(workspace.owner, task.ref, { status: "todo" });
    await late("removed");
    const again = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
    expect((await api.recordWorkspace(again.asRun, task.ref, worktreeOf(task))).status).toBe(200);
    await late("removed");

    // Closed again by the Run at work there, which has yet to end.
    await change(again.asRun, task.ref, { status: "in_progress" });
    await change(again.asRun, task.ref, { status: "done", result: "Fixed." });
    await late("removed");
    await late("kept");

    // At rest, its machine is asked once more, and its answer counts.
    await setRunStatus(database.db, again.id, "stopped");
    expect(await toSettle(workspace)).toHaveLength(1);
    expect(await settled(workspace, task, "removed")).toBe(task.workroom_conversation_id);
    expect(await shownWorkspaces(workspace.owner, task)).toEqual([]);
  });
});
