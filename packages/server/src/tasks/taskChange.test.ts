import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TaskPrsFrame, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { asksEnded, stillAskedAfter, TASK_CHANGE_KEY, type EventChange } from "./taskChange.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** What each change to a Task is kept as beside its sentence (T-2604), written as it is for a request. */

const daemon: { merged: NonNullable<TaskPrsFrame["merged_prs"]> } = { merged: [] };
const taskPrs: TaskPrs = {
  ask: () => Promise.resolve({ type: "task:prs", request_id: "r", open_prs: [], merged_prs: daemon.merged }),
  canAsk: () => true,
  watch: () => Promise.reject(new Error("not asked here")),
  canWatch: () => false,
  ready: () => {},
  answered: () => {},
  disconnected: () => {},
};

let database: Database;
let api: ApiClient;
let world: Workspace;
let bob: TestActor;
let cyd: TestActor;
beforeAll(async () => {
  database = await createPgliteDatabase();
  world = await database.db.transaction(seedWorkspace);
  bob = await database.db.transaction((tx) => createActor(tx, "agent"));
  cyd = await database.db.transaction((tx) => createActor(tx, "agent"));
  api = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs }));
});
afterAll(() => database.close());

/** The last event of the Task's workroom: its number there, its sentence and the change it is kept as. */
async function last(task: TaskDto): Promise<{ readonly seq: number; readonly sentence: string; readonly change: EventChange | undefined }> {
  const rows = await database.db
    .select({ seq: messages.convSeq, sentence: messages.content, metadata: messages.metadata })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
    .orderBy(asc(messages.convSeq));
  const { metadata, ...event } = rows.at(-1)!;
  return { ...event, change: metadata[TASK_CHANGE_KEY] as EventChange | undefined };
}

async function change(caller: TestActor, task: TaskDto, body: Record<string, unknown>) {
  const changed = await api.updateTask(caller, task.ref, body);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  return { ...(await last(task)), task: changed.body.task };
}

/** A Task of the workspace's agent, in progress. */
async function working(): Promise<TaskDto> {
  const { task } = (await api.createTask(world.owner, { title: "Ship the importer", assignee: world.agent.handle })).body;
  return (await change(world.agent, task, { status: "in_progress" })).task;
}

const ask = (task: TaskDto, of: TestActor, note: string, more: Record<string, unknown> = {}) =>
  change(world.agent, task, { status: "waiting", waiting_on: "answer", waiting_for: of.handle, waiting_note: note, ...more });
const pr = (number: number) => ({ repo: "Acme/app", number, url: `https://example.com/${number}`, merge_commit: "a".repeat(40) });
const BACK = { from: "waiting", to: "in_progress" };

describe("what a change to a Task is kept as", () => {
  it("is empty for one the server decides nothing by, so that no words of it are read for a change", async () => {
    const task = await working();
    const other = await working();
    for (const body of [{ title: "Move it; in progress → done" }, { labels: { area: "build" } }, { add_dependencies: [other.ref] }, { remove_dependencies: [other.ref] }]) {
      expect((await change(world.owner, task, body)).change, JSON.stringify(body)).toEqual({});
    }
  });

  it("says each change of status, a Task closed, reopened and given away among them", async () => {
    const { task } = (await api.createTask(world.owner, { title: "Ship the importer", assignee: world.agent.handle })).body;
    // What a Task is made with is no change to it.
    expect((await last(task)).change).toBeUndefined();
    const steps = [["todo", "in_progress"], ["in_progress", "done"], ["done", "todo"], ["todo", "canceled"], ["canceled", "todo"]] as const;
    for (const [from, to] of steps) expect((await change(world.owner, task, { status: to })).change).toEqual({ status: { from, to } });
    expect((await change(world.owner, task, { assignee: bob.handle })).change).toEqual({});
  });

  it("names only the pull requests this closing recorded, not those the Task had", async () => {
    const task = await working();
    const run = await database.db.transaction((tx) => startRun(tx, world, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
    expect((await api.recordWorkspace(run.asRun, task.ref, { repo_path: "/r/app", path: `/w/${task.ref}/app`, branch: `pier/${task.ref}` })).status).toBe(200);
    const done = { status: { from: "in_progress", to: "done" } };
    const reopen = async () => {
      for (const status of ["todo", "in_progress"]) await change(world.owner, task, { status });
    };
    daemon.merged = [pr(9), pr(7)];
    expect((await change(world.agent, task, { status: "done" })).change).toEqual({ ...done, merged: ["Acme/app#7", "Acme/app#9"] });
    await reopen();
    expect((await change(world.agent, task, { status: "done" })).change).toEqual(done);
    await reopen();
    daemon.merged = [pr(9), pr(12)];
    expect((await change(world.agent, task, { status: "done" })).change).toEqual({ ...done, merged: ["Acme/app#12"] });
    daemon.merged = [];
  });

  it("holds an answer in full and in its own words, a decision with its note, and which it was", async () => {
    const words = `Yes; still waiting\n${"and why ".repeat(60)}; waiting → in progress`;
    let task = await working();
    let asked = await ask(task, bob, "Which schema?");
    expect(asked.change).toEqual({ status: { from: "in_progress", to: "waiting" } });
    expect((await api.answerTask(bob, task.ref, { answer: words, waiting_event_id: asked.task.waiting_event_id! })).status).toBe(200);
    expect((await last(task)).change).toEqual({ status: BACK, settled: { as: "answered", words }, asks_ended: [asked.seq] });

    for (const [verb, as, note] of [["approve", "approved", "Today."], ["decline", "declined", undefined]] as const) {
      task = await working();
      asked = await change(world.agent, task, { status: "waiting", waiting_on: "approval", waiting_note: "Merge?" });
      expect((await api.decideTask(world.owner, task.ref, verb, note === undefined ? {} : { note })).status).toBe(200);
      expect((await last(task)).change).toEqual({ status: BACK, settled: { as, ...(note === undefined ? {} : { words: note }) }, asks_ended: [asked.seq] });
    }

    // Talked over first, a request is answered: neither approved nor declined.
    task = await working();
    asked = await change(world.agent, task, { status: "waiting", waiting_on: "approval", waiting_note: "Merge?" });
    expect((await api.answerTask(world.owner, task.ref, { answer: "Why now?", waiting_event_id: asked.task.waiting_event_id! })).status).toBe(200);
    const talked = await last(task);
    expect(talked.sentence).toContain("Not approved: ");
    expect(talked.change).toEqual({ status: BACK, settled: { as: "answered", words: "Why now?" }, asks_ended: [asked.seq] });
  });

  it("names what the Task asks no more: replaced, answered or withdrawn, and not what stays or is asked beside it (T-1155)", async () => {
    const task = await working();
    const first = await ask(task, bob, "Which schema?");
    const rather = await ask(task, bob, "Rather, which index?");
    expect(rather.change).toEqual({ asks_ended: [first.seq] });
    const beside = await ask(task, cyd, "Which env?", { waiting_also: true });
    expect(beside.change).toEqual({});
    const event = rather.task.waiting_event_id!;
    expect((await api.answerTask(bob, task.ref, { answer: "The second.", waiting_event_id: event })).status).toBe(200);
    expect((await last(task)).change).toEqual({ settled: { as: "answered", words: "The second." }, asks_ended: [rather.seq] });
    // Waiting for nobody any more, it asks nothing.
    expect((await change(world.agent, task, { status: "in_progress" })).change).toEqual({ status: BACK, asks_ended: [beside.seq] });
  });

  it("names both the request and the question that handing the Task on ends at once, and leaves the third", async () => {
    const task = await working();
    const third = await ask(task, cyd, "Which env?");
    const approval = await change(world.agent, task, { waiting_on: "approval", waiting_note: "Merge?", waiting_also: true });
    const toBob = await ask(task, bob, "Which schema?", { waiting_also: true });
    const handedOn = await change(world.owner, task, { assignee: bob.handle });
    expect(handedOn.task.status).toBe("waiting");
    expect(handedOn.change).toEqual({ asks_ended: [approval.seq, toBob.seq] });
    expect(stillAskedAfter([third, approval, toBob], handedOn.change!)).toEqual([third]);
    // The last one goes with the wait, whether or not its number was kept.
    expect((await change(world.owner, task, { assignee: cyd.handle })).change).toEqual({ status: BACK, asks_ended: [third.seq] });
    expect(stillAskedAfter([third], { status: { from: "waiting", to: "in_progress" } })).toEqual([]);
  });

  it("names what is still asked once something without a number ended, so that nothing before it stays open", () => {
    const [unnumbered, twelve, fourteen] = [{ seq: null }, { seq: 12 }, { seq: 14 }];
    expect(asksEnded([unnumbered], [])).toEqual({ still_asks: [] });
    expect(asksEnded([unnumbered, twelve, fourteen], [fourteen])).toEqual({ still_asks: [14] });
    expect(asksEnded([unnumbered, twelve, fourteen], [unnumbered, fourteen])).toEqual({ asks_ended: [12] });
    expect(asksEnded([unnumbered, twelve], [unnumbered, twelve])).toEqual({});
    // The reader has the number of the older one, from the event that asked it.
    const asked = [{ seq: 8 }, { seq: 12 }, { seq: 14 }];
    expect(stillAskedAfter(asked, { still_asks: [] })).toEqual([]);
    expect(stillAskedAfter(asked, { still_asks: [14] })).toEqual([{ seq: 14 }]);
    expect(stillAskedAfter(asked, { asks_ended: [12] })).toEqual([{ seq: 8 }, { seq: 14 }]);
    expect(stillAskedAfter(asked, {})).toEqual(asked);
  });
});
