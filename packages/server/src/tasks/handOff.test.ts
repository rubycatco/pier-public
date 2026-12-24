/**
 * What one session hands to another through a Task: the brief a Task is made
 * with, what is asked when a closed Task is reopened, and who sees what a
 * session makes without saying.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { RUN_ID_HEADER, SEEN_UP_TO_SEQ_HEADER, type MessageDto, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  messagesOf,
  readStatesOf,
  seedWorkspace,
  setRunStatus,
  startRun,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery, MAX_INLINE_MESSAGE_TOKENS } from "../runs/composeDelivery.ts";
import { findNeeds } from "../runs/wake.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;
/** Messages the server announced as sent. */
const announced: MessageDto[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, onMessageSent: (message) => announced.push(message) }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  announced.length = 0;
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type Caller = Parameters<ApiClient["createTask"]>[0];

async function make(caller: Caller, body: Record<string, unknown> = {}): Promise<TaskDto> {
  const created = await api.createTask(caller, { title: "Fix the flaky test", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task;
}

async function change(caller: Caller, ref: string, body: Record<string, unknown>): Promise<TaskDto> {
  const updated = await api.updateTask(caller, ref, body);
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  return updated.body.task;
}

const reopen = (caller: Caller, ref: string, body: unknown) =>
  api.call<{ task: TaskDto }>(caller.token, "POST", `/api/tasks/${ref}/reopen`, {
    body,
    headers: "runId" in caller && caller.runId !== undefined ? { [RUN_ID_HEADER]: caller.runId } : {},
  });

const workroom = async (task: TaskDto) =>
  (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => [message.kind, `@${message.sender}`, message.content]);

/** Whether the Task's workroom has something that needs the agent now: what the server starts a Run for. */
const needs = async (task: TaskDto, agentId = workspace.agentId): Promise<boolean> =>
  (await findNeeds(database.db, 4)).some((need) => need.agentId === agentId && need.conversationId === task.workroom_conversation_id);

/** What the first delivery of the Task's Run would say to the workspace's agent. */
const firstDelivery = async (task: TaskDto): Promise<string | undefined> =>
  (await composeDelivery(database.db, { id: workspace.agentId, handle: workspace.agent.handle }, task.workroom_conversation_id, { wakeDepthLimit: 4, firstOfRun: true }))
    ?.text;

/** The direct conversation of the workspace's owner and agent. */
async function directConversation(): Promise<string> {
  const sent = await api.send(workspace.owner, `@${workspace.agent.handle}`, { content: "hello", force: true });
  expect(sent.status).toBe(201);
  return sent.body.message.conversation_id;
}

/** A session of the workspace's agent in the conversation, which is not a Task's. */
const runIn = (conversationId: string) => inTx((tx) => startRun(tx, workspace, { targetConversationId: conversationId }));

describe("the brief a Task is made with", () => {
  it("is said in the workroom by whoever makes the Task, right after the record that it was made", async () => {
    const { owner, agent } = workspace;
    const other = await inTx((tx) => createActor(tx, "agent"));

    const task = await make(owner, { assignee: agent.handle, brief: `Start in src/clock.ts.\nAsk @${other.handle} about the fixture.` });

    expect(await workroom(task)).toEqual([
      ["event", `@${owner.handle}`, `Created this Task for @${agent.handle}: Fix the flaky test`],
      ["chat", `@${owner.handle}`, `Start in src/clock.ts.\nAsk @${other.handle} about the fixture.`],
    ]);
    // A message like any other: announced, with whom it names, who follows the workroom from then on.
    expect(announced.map((message) => [message.conversation_id, message.conv_seq, message.mentions])).toEqual([
      [task.workroom_conversation_id, 2, [other.id]],
    ]);
    const following = (await readStatesOf(database.db, other.id)).filter((state) => state.targetId === task.workroom_conversation_id);
    expect(following.map((state) => state.following)).toEqual([true]);
    expect(await needs(task, other.id)).toBe(true);
  });

  it("is not made of nothing: an empty brief is refused, and no Task is made", async () => {
    const before = (await api.tasks(workspace.owner, "?status=all")).body.tasks.length;

    for (const brief of ["", "  \n "]) {
      const refused = await api.createTask(workspace.owner, { title: "Fix the flaky test", brief });
      expect([refused.status, refused.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    }

    expect((await api.tasks(workspace.owner, "?status=all")).body.tasks).toHaveLength(before);
  });

  it("is in the first delivery of the Task's session also when the agent that has the Task made it itself", async () => {
    const { owner, agent } = workspace;
    // Another session of the agent's, in its direct conversation with the owner, makes the Task for itself.
    const elsewhere = await runIn(await directConversation());

    const task = await make(elsewhere.asRun, { assignee: agent.handle, brief: "The owner wants the fix on a branch.\nRed lines: docs/DESIGN.md §6." });

    expect(await needs(task)).toBe(true);
    const delivery = await firstDelivery(task);
    expect(delivery).toContain(`<pier-task ref="${task.ref}"`);
    expect(delivery).toMatch(new RegExp(`\\[2\\] @${agent.handle}  .* UTC\\n  │ The owner wants the fix on a branch\\.\\n  │ Red lines: docs/DESIGN\\.md §6\\.`));
    // Made in a session, so seen by whoever sees that session's conversation.
    expect(task.home?.target).toBe(`@${owner.handle}`);
  });

  it("waits with a Task that is not to be picked up yet, and comes with it when it is", async () => {
    const { owner, agent } = workspace;

    const task = await make(owner, { assignee: agent.handle, backlog: true, brief: "Wait for the release, then start." });
    // Said by someone else in the workroom of a Task the agent has, and still it wakes nobody: the Task is not to be started.
    expect(await needs(task)).toBe(false);

    await change(owner, task.ref, { status: "todo" });

    expect(await needs(task)).toBe(true);
    expect(await firstDelivery(task)).toContain("  │ Wait for the release, then start.");
  });

  it("that is longer than a delivery shows is pointed to, not shown: the session is told where to read it", async () => {
    const { owner, agent } = workspace;

    const task = await make(owner, { assignee: agent.handle, brief: "a".repeat(4 * (MAX_INLINE_MESSAGE_TOKENS + 1)) });

    const delivery = await firstDelivery(task);
    expect(delivery).not.toContain("aaaa");
    expect(delivery).toContain(`1 more message in ${task.ref}, from [2] on, did not fit here: pier read '${task.ref}' --after 1`);
  });
});

describe("reopening a Task", () => {
  it("puts a closed Task back to todo and says in its workroom what is asked now, as one change", async () => {
    const { owner, agent } = workspace;
    const task = await make(owner, { assignee: agent.handle });
    await change(owner, task.ref, { status: "in_progress" });
    await change(owner, task.ref, { status: "done", result: "Fixed." });
    await api.read(agent, task.ref);
    announced.length = 0;

    const reopened = await reopen(owner, task.ref, { note: "The review found a race in the retry.\nFix it on the same branch." });

    expect([reopened.status, reopened.body.task.status, reopened.body.task.result]).toEqual([200, "todo", null]);
    expect((await workroom(task)).slice(-2)).toEqual([
      ["event", `@${owner.handle}`, "done → todo"],
      ["chat", `@${owner.handle}`, "The review found a race in the retry.\nFix it on the same branch."],
    ]);
    expect(announced.map((message) => [message.conversation_id, message.kind])).toEqual([[task.workroom_conversation_id, "chat"]]);
    expect(await needs(task)).toBe(true);
    expect(await firstDelivery(task)).toContain("  │ The review found a race in the retry.\n  │ Fix it on the same branch.");
  });

  it("from another session of the agent that has the Task reaches the Task's session, which did not hear it said", async () => {
    const { owner, agent } = workspace;
    const elsewhere = await runIn(await directConversation());
    const task = await make(owner, { assignee: agent.handle });
    await change(owner, task.ref, { status: "canceled" });
    await api.read(agent, task.ref);
    expect(await needs(task)).toBe(false);

    const reopened = await reopen(elsewhere.asRun, task.ref, { note: "The owner asked for it after all: open the PR." });

    expect(reopened.status).toBe(200);
    expect(await needs(task)).toBe(true);
    expect(await firstDelivery(task)).toMatch(new RegExp(`@${agent.handle}  .* UTC\\n  │ The owner asked for it after all: open the PR\\.`));
  });

  it("by the Task's own session wakes nobody: that session knows what it said", async () => {
    const { owner, agent } = workspace;
    const task = await make(owner, { assignee: agent.handle });
    const own = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
    await change(own.asRun, task.ref, { status: "in_progress" });
    await change(own.asRun, task.ref, { status: "done", result: "Fixed." });
    await api.read(agent, task.ref);

    const reopened = await reopen(own.asRun, task.ref, { note: "I closed it too early: the PR is not merged." });

    expect([reopened.status, reopened.body.task.status]).toEqual([200, "todo"]);
    expect(await needs(task)).toBe(false);
  });

  it("is refused for a Task that is not closed, with where to say it instead, and says nothing then", async () => {
    const { owner, agent } = workspace;
    const task = await make(owner, { assignee: agent.handle });

    const open = await reopen(owner, task.ref, { note: "And the docs." });

    expect([open.status, open.error?.code, open.error?.message]).toEqual([
      409,
      "TASK_CONFLICT",
      `${task.ref} is todo, not closed: there is nothing to reopen. Say what you ask in its conversation: pier send ${task.ref} "..."`,
    ]);
    expect((await reopen(owner, task.ref, { note: " " })).status).toBe(400);
    expect((await reopen(owner, task.ref, {})).status).toBe(400);
    expect(await workroom(task)).toHaveLength(1);
  });

  it("is an agent's to do for its own Tasks and nobody's, and tells nobody of a Task they cannot see", async () => {
    const { owner, agent } = workspace;
    const other = await inTx((tx) => createActor(tx, "agent"));
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const others = await make(owner, { assignee: other.handle });
    const hidden = await make(owner, { home: `#${secret.name}` });
    for (const task of [others, hidden]) await change(owner, task.ref, { status: "canceled" });

    const anothers = await reopen(agent, others.ref, { note: "One more thing." });
    expect([anothers.status, anothers.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    expect(anothers.error?.message).toContain("is someone else's");

    // Closed or not, there or not: the answer is the same.
    const unseen = await reopen(agent, hidden.ref, { note: "One more thing." });
    const missing = await reopen(agent, "T-999999", { note: "One more thing." });
    expect([unseen.status, unseen.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    expect([missing.status, missing.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    expect(await workroom(others)).toHaveLength(2);
  });
});

/** A Task under way, another Task, and the first one's own session, which has said how the work stands and owes nothing there any more. */
async function underWay() {
  const { owner, agent } = workspace;
  const other = await inTx((tx) => createActor(tx, "agent"));
  const first = await make(owner);
  const task = await make(owner, { assignee: agent.handle });
  const own = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  const note = await api.send(own.asRun, task.ref, "Half done: the parser is left.", { [SEEN_UP_TO_SEQ_HEADER]: "1" });
  expect(note.status).toBe(201);
  expect(await needs(task)).toBe(false);
  return { owner, other, first, task, own };
}

describe("a Task its own session gives to another agent (T-1770)", () => {
  it("wakes nobody while the Task cannot be worked on: put away, held up before it starts, or waiting", async () => {
    const { owner, other, first, task, own } = await underWay();
    await change(own.asRun, task.ref, { status: "backlog", assignee: other.handle });
    expect(await needs(task, other.id)).toBe(false);
    await change(owner, task.ref, { status: "todo", add_dependencies: [first.ref] });
    expect(await needs(task, other.id)).toBe(false);
    await change(owner, task.ref, { remove_dependencies: [first.ref] });
    expect(await needs(task, other.id)).toBe(true);

    const heldUp = await underWay();
    await change(heldUp.own.asRun, heldUp.task.ref, { assignee: heldUp.other.handle, add_dependencies: [heldUp.first.ref] });
    expect(await needs(heldUp.task, heldUp.other.id)).toBe(false);
    await change(owner, heldUp.first.ref, { status: "in_progress" });
    await change(owner, heldUp.first.ref, { status: "done" });
    expect(await needs(heldUp.task, heldUp.other.id)).toBe(true);

    const waiting = await underWay();
    await change(waiting.own.asRun, waiting.task.ref, { status: "in_progress" });
    await change(waiting.own.asRun, waiting.task.ref, { status: "waiting", waiting_on: "external", assignee: waiting.other.handle });
    expect(await needs(waiting.task, waiting.other.id)).toBe(false);
    await change(owner, waiting.task.ref, { status: "in_progress" });
    expect(await needs(waiting.task, waiting.other.id)).toBe(true);
  });

  it("wakes the other agent when it is in progress, though it needs another Task first: only a start is held up", async () => {
    const { other, first, task, own } = await underWay();
    await change(own.asRun, task.ref, { status: "in_progress" });

    await change(own.asRun, task.ref, { assignee: other.handle, add_dependencies: [first.ref] });

    expect(await needs(task, other.id)).toBe(true);
  });

  it("wakes nobody when it is left to nobody, nor by whatever else its own session does to it", async () => {
    const { other, task, own } = await underWay();
    await change(own.asRun, task.ref, { status: "in_progress", title: "Fix the flaky clock test", labels: { area: "ci" } });
    expect(await needs(task)).toBe(false);

    await change(own.asRun, task.ref, { status: "todo", assignee: null });
    expect([await needs(task), await needs(task, other.id)]).toEqual([false, false]);
  });
});

describe("who sees what a session makes without saying", () => {
  it("is whoever sees the conversation the session is in: a Task made there has that conversation's Home", async () => {
    const { owner, agent } = workspace;
    const direct = await directConversation();
    const channel = `#${workspace.channelName}`;
    const fromDirect = await runIn(direct);

    // In a direct conversation: the two in it.
    const direct1 = await make(fromDirect.asRun);
    expect(direct1.home).toMatchObject({ id: direct, kind: "dm", target: `@${owner.handle}` });
    const outsider = await inTx((tx) => createActor(tx, "human"));
    expect((await api.task(outsider, direct1.ref)).status).toBe(404);
    expect((await api.task(owner, direct1.ref)).status).toBe(200);

    // In the workroom of a Task: whoever sees that Task. One that everyone sees gives none.
    const inWorkroom = await inTx((tx) => startRun(tx, workspace, { taskId: direct1.id, targetConversationId: direct1.workroom_conversation_id }));
    expect((await make(inWorkroom.asRun)).home).toMatchObject({ id: direct });
    const open = await make(owner, { assignee: agent.handle });
    const inOpenWorkroom = await inTx((tx) => startRun(tx, workspace, { taskId: open.id, targetConversationId: open.workroom_conversation_id }));
    expect((await make(inOpenWorkroom.asRun)).home).toBeNull();

    // In a thread: its channel.
    await setRunStatus(database.db, fromDirect.id, "stopped");
    const said = await api.send(owner, channel, { content: "a thread hangs from this", force: true });
    const thread = await inTx((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: workspace.channelId, parentMessageId: said.body.message.id }),
    );
    const inThread = await runIn(thread.id);
    expect((await make(inThread.asRun)).home).toMatchObject({ id: workspace.channelId, kind: "channel", target: channel });
  });

  it("is someone else when the session says so, everyone when it says everyone, and everyone outside a session", async () => {
    const { owner, agent } = workspace;
    const direct = await directConversation();
    const run = await runIn(direct);

    expect((await make(run.asRun, { home: `#${workspace.channelName}` })).home).toMatchObject({ id: workspace.channelId });
    expect((await make(run.asRun, { home: null })).home).toBeNull();
    // With the agent's own token, as with a person's: no session, so nothing to take a Home from.
    expect((await make(agent)).home).toBeNull();
    expect((await make(owner)).home).toBeNull();
    expect((await make(owner, { home: null })).home).toBeNull();

    // From a message, the Home is the message's, whatever session asks.
    const asked = await api.send(owner, `#${workspace.channelName}`, { content: "please fix it", force: true });
    const fromMessage = { target: `#${workspace.channelName}`, seq: asked.body.message.conv_seq };
    expect((await make(run.asRun, { from_message: fromMessage })).home).toMatchObject({ id: workspace.channelId });
    const both = await api.createTask(run.asRun, { title: "Fix it", from_message: fromMessage, home: null });
    expect([both.status, both.error?.message]).toEqual([
      400,
      `Message ${fromMessage.seq} of ${fromMessage.target} is not seen by everyone. Leave the Home out: a Task's Home is where it came from. Only a Task made from a direct conversation may have a public channel or everyone as its Home.`,
    ]);
  });

  it("says how to make it for more when it cannot be given to someone who does not see the session's conversation", async () => {
    const { owner } = workspace;
    const other = await inTx((tx) => createActor(tx, "agent"));
    const run = await runIn(await directConversation());

    const refused = await api.createTask(run.asRun, { title: "Review the fix", assignee: other.handle });

    expect([refused.status, refused.error?.message]).toEqual([
      400,
      `@${other.handle} cannot see @${owner.handle}, where this session is and which a Task made in it has as its Home, so cannot be given the Task. Name a Home they see (--home <target>), or make the Task for everyone (--everyone).`,
    ]);
    expect((await make(run.asRun, { assignee: other.handle, home: null })).assignee).toBe(other.handle);
  });

  it("holds for a Doc as for a Task", async () => {
    const { owner, agent } = workspace;
    const direct = await directConversation();
    const run = await runIn(direct);
    const doc = async (caller: Caller, body: Record<string, unknown> = {}) => {
      const created = await api.createDoc(caller, { title: "Notes", content: "One line.\n", ...body });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.doc;
    };

    const inherited = await doc(run.asRun);
    expect(inherited.home).toMatchObject({ id: direct, kind: "dm", target: `@${owner.handle}` });
    const outsider = await inTx((tx) => createActor(tx, "human"));
    expect((await api.doc(outsider, inherited.ref)).status).toBe(404);

    expect((await doc(run.asRun, { home: null })).home).toBeNull();
    expect((await doc(run.asRun, { home: `#${workspace.channelName}` })).home).toMatchObject({ id: workspace.channelId });
    expect((await doc(agent)).home).toBeNull();
    expect((await doc(owner)).home).toBeNull();
  });
});

/** The owner asks the agent in their direct conversation; another agent, not one of the two, is to do it. */
async function askedInDirect() {
  const direct = await directConversation();
  const asked = await api.send(workspace.owner, `@${workspace.agent.handle}`, { content: "the private request: fix the docs page", force: true });
  expect(asked.status).toBe(201);
  const other = await inTx((tx) => createActor(tx, "agent"));
  const seq = asked.body.message.conv_seq;
  // As the agent names it, and as the owner does.
  return { direct, asked: asked.body.message, other, from: { target: `@${workspace.owner.handle}`, seq }, fromOwner: { target: `@${workspace.agent.handle}`, seq } };
}
const tasksFrom = (caller: Caller, messageId: string) =>
  api.call<{ tasks: TaskDto[] }>(caller.token, "GET", `/api/tasks?status=all&origin_message_id=${messageId}`);

describe("a Task made from a direct conversation with a Home everyone sees", () => {
  it("can be given to someone not in it, and reports back there as a Task made from it", async () => {
    const { direct, asked, other, from } = await askedInDirect();
    const run = await runIn(direct);

    const task = await make(run.asRun, { from_message: from, home: `#${workspace.channelName}`, assignee: other.handle });

    expect(task.home).toMatchObject({ id: workspace.channelId, kind: "channel" });
    expect(task.origin_message_id).toBe(asked.id);
    const said = (await messagesOf(database.db, direct)).at(-1);
    expect([said?.kind, said?.content]).toEqual(["projection", `${task.ref} was created for @${other.handle}: Fix the flaky test`]);
    // The two see it under the message; for everyone, too.
    expect((await tasksFrom(workspace.owner, asked.id)).body.tasks.map((one) => one.ref)).toEqual([task.ref]);
    expect((await make(run.asRun, { from_message: from, home: null, assignee: other.handle })).home).toBeNull();
  });

  it("shows whoever does not see the direct conversation neither the message nor that the Task came from it", async () => {
    const { asked, other, fromOwner } = await askedInDirect();
    const task = await make(workspace.owner, { from_message: fromOwner, home: `#${workspace.channelName}`, assignee: other.handle });

    expect((await api.task(other, task.ref)).body.task.origin_message_id).toBeNull();
    expect((await api.task(workspace.owner, task.ref)).body.task.origin_message_id).toBe(asked.id);
    expect((await tasksFrom(other, asked.id)).body.tasks).toEqual([]);

    const before = await readStatesOf(database.db, other.id);
    const delivered = await composeDelivery(database.db, { id: other.id, handle: other.handle }, task.workroom_conversation_id, {
      wakeDepthLimit: 4,
      firstOfRun: true,
    });
    expect(delivered?.text).toContain("Fix the flaky test");
    expect(delivered?.text).not.toContain("the private request");
    expect(delivered?.text).not.toContain("From message");
    expect(delivered?.seen.map((one) => one.conversation_id)).not.toContain(asked.conversation_id);
    expect(await readStatesOf(database.db, other.id)).toEqual(before);
    // One of the two is still told where it came from.
    const theirs = await make(workspace.owner, { from_message: fromOwner, home: `#${workspace.channelName}`, assignee: workspace.agent.handle });
    expect(await firstDelivery(theirs)).toContain("the private request: fix the docs page");
  });

  it("may not have a Home that only some see: what it reports back could reach whoever joins later", async () => {
    const { fromOwner: from, other } = await askedInDirect();
    const elsewhere = await api.createTask(workspace.owner, { title: "Fix it", from_message: from, home: `@${other.handle}` });
    expect([elsewhere.status, elsewhere.error?.message]).toEqual([
      400,
      `Message ${from.seq} of ${from.target} is not in @${other.handle}. Leave the Home out: a Task's Home is where it came from. Only a Task made from a direct conversation may have a public channel or everyone as its Home.`,
    ]);
  });
});
