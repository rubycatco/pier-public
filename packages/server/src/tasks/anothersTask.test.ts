/**
 * What an agent leaves alone in a Task that is someone else's (updateTask.ts): what it asks, its result and what it
 * needs first, each refused when it comes alone, with no status beside it. Whoever has the Task, a person, and the agent
 * the Task asks go on as before; and a decision is recorded for whoever asked for it (decideTask.ts).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createPgliteDatabase, messagesOf, seedWorkspace, type TestActor } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";

let database: Database;
let api: ApiClient;
let owner: TestActor;
/** Has the Task. */
let ada: TestActor;
/** Sees it, and has nothing to do with it. */
let bob: TestActor;
/** The same, and the owner made it an admin. */
let admin: TestActor;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.db.transaction(async (tx) => {
    ({ owner, agent: ada } = await seedWorkspace(tx));
    bob = await createActor(tx, "agent");
    admin = await createActor(tx, "agent", { role: "admin" });
  });
});

async function change(caller: TestActor, task: TaskDto, body: Record<string, unknown>): Promise<TaskDto> {
  const changed = await api.updateTask(caller, task.ref, body);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  return changed.body.task;
}

/** A Task of ada's, at work. */
async function adasTask(more: Record<string, unknown> = {}): Promise<TaskDto> {
  const made = await api.createTask(owner, { title: "Clean up the database", assignee: ada.handle, ...more });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.task;
}
const QUESTION = { status: "waiting", waiting_on: "answer", waiting_note: "Shall I delete the test database?" };
const REQUEST = { ...QUESTION, waiting_on: "approval" };
const asking = async (body: Record<string, unknown> = QUESTION): Promise<TaskDto> =>
  change(ada, await change(ada, await adasTask(), { status: "in_progress" }), body);

const approve = (task: TaskDto) => api.decideTask(owner, task.ref, "approve", { waiting_event_id: task.waiting_event_id });

const now = async (task: TaskDto) => ({
  task: (await api.task(owner, task.ref)).body.task,
  workroom: (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => message.content),
});

/** The caller is told whose Task it is, and nothing of it changed. */
async function leavesAlone(caller: TestActor, task: TaskDto, body: Record<string, unknown>): Promise<void> {
  const before = await now(task);
  const refused = await api.updateTask(caller, task.ref, body);
  expect([refused.status, refused.error?.code], JSON.stringify(refused.body)).toEqual([409, "TASK_CONFLICT"]);
  expect(refused.error?.message).toContain(`${task.ref} is someone else's`);
  expect(await now(task)).toEqual(before);
}

/** Each part of what a Task asks, alone. */
const PARTS: readonly (readonly [string, (asked: TaskDto) => unknown])[] = [
  ["waiting_on", () => "approval"],
  ["waiting_note", () => "Shall I fix the typo?"],
  ["waiting_for", () => bob.handle],
  ["waiting_options", () => [{ text: "Yes" }, { text: "No" }]],
  ["waiting_questions", () => [{ text: "Which one?", options: [{ text: "The first" }, { text: "The second" }] }]],
  ["waiting_action", () => ({ kind: "pause_runner", runner: "laptop" })],
  ["waiting_also", () => true],
  ["waiting_replaces", (asked) => asked.waiting_event_id],
];

describe("an agent leaves alone in someone else's Task", () => {
  it.each(PARTS)("what it asks: %s", async (part, value) => {
    const asked = await asking();
    await leavesAlone(bob, asked, { [part]: value(asked) });
  });

  it("a request for approval, also as an admin agent that may ask for what the server does", async () => {
    const asked = await asking(REQUEST);
    await leavesAlone(bob, asked, { waiting_note: "May I fix the typo?" });
    await leavesAlone(admin, asked, { waiting_note: "May I fix the typo?" });
    await leavesAlone(admin, asked, { waiting_on: "approval", waiting_action: { kind: "pause_runner", runner: "laptop" } });
  });

  it("its result, once it is closed", async () => {
    const done = await change(ada, await change(ada, await adasTask(), { status: "in_progress" }), { status: "done", result: "Two tables are gone." });
    await leavesAlone(bob, done, { result: "Nothing was deleted." });
    expect((await change(ada, done, { result: "Three tables are gone." })).result?.summary).toBe("Three tables are gone.");
    expect((await change(owner, done, { result: "All of it is gone." })).result?.summary).toBe("All of it is gone.");
  });

  it("what it needs first, though it may add to that", async () => {
    const backup = await adasTask({ title: "Make a backup" });
    const task = await adasTask({ depends_on: [backup.ref] });
    await leavesAlone(bob, task, { remove_dependencies: [backup.ref] });

    const review = await adasTask({ title: "Review the plan" });
    expect((await change(bob, task, { add_dependencies: [review.ref] })).depends_on.map((each) => each.ref)).toEqual([backup.ref, review.ref]);
    expect((await change(ada, task, { remove_dependencies: [backup.ref] })).depends_on.map((each) => each.ref)).toEqual([review.ref]);
    expect((await change(owner, task, { remove_dependencies: [review.ref] })).depends_on).toEqual([]);
  });

  it("nothing of a Task that nobody has", async () => {
    const backup = await adasTask({ title: "Make a backup" });
    const nobodys = (await api.createTask(owner, { title: "Tidy the docs", depends_on: [backup.ref] })).body.task;
    expect((await change(bob, nobodys, { remove_dependencies: [backup.ref] })).depends_on).toEqual([]);
  });
});

describe("what a Task asks", () => {
  it("is changed by whoever has it and by a person, and answered by the agent it asks", async () => {
    const asked = await asking();
    const again = await change(ada, asked, { waiting_note: "Shall I delete the staging database?" });
    expect([again.waiting_note, again.waiting_by, again.waiting_for]).toEqual(["Shall I delete the staging database?", ada.handle, owner.handle]);
    const persons = await change(owner, asked, { waiting_note: "Is the staging database in use?", waiting_for: bob.handle });
    expect([persons.waiting_note, persons.waiting_by, persons.waiting_for]).toEqual(["Is the staging database in use?", owner.handle, bob.handle]);

    // Asked, bob answers, and still changes nothing of the question.
    await leavesAlone(bob, asked, { waiting_note: "Shall I fix the typo?" });
    const answered = await api.answerTask(bob, asked.ref, { answer: "No.", waiting_event_id: persons.waiting_event_id });
    expect([answered.status, answered.body.task.status]).toEqual([200, "in_progress"]);
  });

  it("is no longer its asker's once the Task is handed on: the answer goes to whoever has it", async () => {
    const cyd = await database.db.transaction((tx) => createActor(tx, "agent"));
    const asked = await asking({ ...QUESTION, waiting_for: cyd.handle });
    const handedOn = await change(ada, asked, { assignee: bob.handle });
    expect([handedOn.status, handedOn.waiting_event_id, handedOn.waiting_by]).toEqual(["waiting", asked.waiting_event_id, ada.handle]);

    await leavesAlone(ada, handedOn, { waiting_note: "Shall I delete the live database?" });
    const answered = await api.answerTask(cyd, asked.ref, { answer: "Yes, the test one.", waiting_event_id: asked.waiting_event_id });
    expect([answered.status, answered.body.task.status, answered.body.task.assignee]).toEqual([200, "in_progress", bob.handle]);

    const given = async (agent: TestActor) => (await composeDelivery(database.db, agent, asked.workroom_conversation_id, { wakeDepthLimit: 4, firstOfRun: true }))?.text;
    expect(await given(bob)).toContain("answered: Yes, the test one.");
    expect(await given(ada)).toBeUndefined();
  });

  it("is decided on record for whoever asked: the agent, or a person in its Task", async () => {
    const asked = await asking(REQUEST);
    expect((await approve(asked)).status).toBe(200);
    const helper = await database.db.transaction((tx) => createActor(tx, "human"));
    const decided = await approve(await change(helper, asked, { ...REQUEST, waiting_note: "May it go now?" }));
    expect(decided.body.task.decisions.map((each) => [each.request, each.requested_by])).toEqual([
      ["Shall I delete the test database?", ada.handle],
      ["May it go now?", helper.handle],
    ]);
  });
});
