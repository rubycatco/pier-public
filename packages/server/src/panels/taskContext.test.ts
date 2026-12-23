import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PANEL_LIMITS } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { messages, tasks } from "../db/schema.ts";
import { createActor, createPgliteDatabase, emptyDatabase, firstRow, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PASSED_REPLY_KEY } from "../runs/wake.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { loadTaskContext, type TaskContext } from "./taskContext.ts";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let keel: TestActor;
let bob: TestActor;

beforeAll(async () => {
  database = await createPgliteDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  keel = await database.db.transaction((tx) => createActor(tx, "agent", { handle: "keel", runtime: "codex", defaultRunnerId: workspace.runnerId }));
  bob = await database.db.transaction((tx) => createActor(tx, "agent", { handle: "bob", runtime: "claude", defaultRunnerId: workspace.runnerId }));
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});

/** A Task whose workroom already holds more than its first messages, so that what follows counts as said later. */
async function taskOf(creator: TestActor, assignee: string, brief = "Export the list as CSV."): Promise<string> {
  const { ref } = (await api.createTask(creator, { title: "Exports", brief, assignee, home: null })).body.task;
  expect((await api.updateTask(workspace.owner, ref, { status: "in_progress" })).error).toBeUndefined();
  for (let at = 0; at < 4; at += 1) await say(ref, workspace.agent, `Filler ${at}.`);
  return ref;
}

async function rowOf(ref: string) {
  return firstRow(await database.db.select().from(tasks).where(eq(tasks.taskNumber, Number(ref.slice(2)))));
}

/** Says something in a Task's workroom and answers its reference. */
async function say(ref: string, who: { readonly id: string }, content: string): Promise<string> {
  const { workroomConversationId } = await rowOf(ref);
  const said = await database.db.transaction((tx) =>
    appendMessage(tx, { conversationId: workroomConversationId, senderId: who.id, kind: "chat", content, wakeDepth: 0, countsUnread: false, breaksFreshness: false }),
  );
  return `${ref}:${said.convSeq}`;
}

async function contextOf(ref: string): Promise<TaskContext> {
  const task = await rowOf(ref);
  return database.db.transaction((tx) =>
    loadTaskContext(tx, { number: task.taskNumber, workroomId: task.workroomConversationId, assigneeId: task.assigneeId, createdBy: task.createdBy }),
  );
}

async function ask(ref: string, reason: string, on: "answer" | "approval" = "answer"): Promise<void> {
  const whom = on === "answer" ? { waiting_for: keel.handle } : {};
  const asked = await api.updateTask(workspace.owner, ref, { status: "waiting", waiting_on: on, waiting_note: reason, ...whom });
  expect(asked.error).toBeUndefined();
}

const answer = async (ref: string, words: string, who = keel): Promise<void> => {
  const { waitingEventId } = await rowOf(ref);
  const [question] = await database.db.select({ seq: messages.convSeq }).from(messages).where(eq(messages.id, waitingEventId!));
  const answered = await api.answerTask(who, ref, { answer: words }, { upToSeq: question!.seq });
  expect(answered.status).toBe(200);
};

describe("what a Task promised, as its review reads it (T-1595)", () => {
  it("is its brief, what its creator and a person said since, and nothing the assignee or a bystander said alone", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    await say(ref, keel, "Leave out archived rows.");
    await say(ref, { id: workspace.ownerId }, "Semicolons, please.");
    await say(ref, workspace.agent, "Quoting is out of scope.");
    await say(ref, bob, "Handle a 2 GB list too.");
    const { text } = await contextOf(ref);
    expect(text).toContain(`@keel (brief): Export the list as CSV.`);
    expect(text).toContain("@keel (the Task's creator): Leave out archived rows.");
    expect(text).toContain("(a person): Semicolons, please.");
    expect(text).not.toContain("out of scope");
    expect(text).not.toContain("2 GB");
  });

  it("does not let an agent that made its own Task narrow it later", async () => {
    const ref = await taskOf(workspace.agent, workspace.agent.handle);
    await say(ref, workspace.agent, "Quoting is out of scope.");
    const { text } = await contextOf(ref);
    expect(text).toContain("(brief): Export the list as CSV.");
    expect(text).not.toContain("out of scope");
  });

  it("takes no message for the brief of a Task made without one", async () => {
    const { ref } = (await api.createTask(keel, { title: "Export the list as CSV", assignee: workspace.agent.handle, home: null })).body.task;
    await say(ref, workspace.agent, "Quoting is out of scope.");
    const { text } = await contextOf(ref);
    expect(text).toContain("Export the list as CSV");
    expect(text).toContain("(proposal by the assignee, answered by no one): Quoting is out of scope.");
    expect(text).not.toContain("(brief)");
  });

  it("holds what its assignee reopened the Task for, as something that only adds to the promise", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    expect((await api.updateTask(workspace.owner, ref, { status: "done" })).error).toBeUndefined();
    const reopened = await api.call(workspace.agent.token, "POST", `/api/tasks/${ref}/reopen`, { body: { note: "Also export the archive." } });
    expect(reopened.status).toBe(200);
    const { text } = await contextOf(ref);
    expect(text).toContain("(what an agent asked as it reopened the Task: only able to add to the promise): Also export the archive.");
  });

  it("holds a plan someone answered, marked as a proposal, with the question and the answer that amends it", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const old = await say(ref, workspace.agent, "Plan A: write commas.");
    const plan = await say(ref, workspace.agent, "Plan B: write semicolons.");
    await ask(ref, `Please review the plan in ${plan}.`);
    await answer(ref, "Agreed, but quote every cell.");
    const { text, refs } = await contextOf(ref);
    const answerSeq = /\[(\d+)\] @keel \(answer\): answered: Agreed, but quote every cell\./.exec(text)?.[1];
    expect(answerSeq).toBeDefined();
    expect(text).toContain(`[${plan.split(":")[1]}] @${workspace.agent.handle} (proposal, see the answer from [${answerSeq}] on): Plan B: write semicolons.`);
    expect(text).toMatch(/\(question\): .*Please review the plan in/);
    expect(text).not.toContain("Plan A");
    expect(refs).toContain(plan);
    expect(refs).not.toContain(old);
  });

  it("holds a plan accepted before questions were marked with whom they ask", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const { workroomConversationId } = await rowOf(ref);
    const plan = await say(ref, workspace.agent, "Plan B: write semicolons.");
    for (const [who, content] of [
      [workspace.agent, `in progress → waiting; waits for an answer from @keel: Please review the plan in ${plan}.`],
      [keel, "answered: Agreed.; waiting → in progress"],
    ] as const) {
      await database.db.transaction((tx) =>
        appendMessage(tx, { conversationId: workroomConversationId, senderId: who.id, kind: "event", content, wakeDepth: 0, countsUnread: false, breaksFreshness: false }),
      );
    }
    const { text } = await contextOf(ref);
    expect(text).toMatch(/\(proposal, see the answer from \[\d+\] on\): Plan B: write semicolons\./);
    expect(text).toMatch(/\(question\): .*Please review the plan in/);
    expect(text).toContain("(answer): answered: Agreed.");
  });

  it("holds a plan when whoever was asked just says so, but not once the question was taken back", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const plan = await say(ref, workspace.agent, "Plan B: write semicolons.");
    await ask(ref, `Please review the plan in ${plan}.`);
    await say(ref, { id: workspace.ownerId }, "Not my question.");
    expect((await contextOf(ref)).text).not.toContain("Plan B");
    const agreed = await say(ref, keel, "Fine, go on.");
    expect((await contextOf(ref)).text).toContain(`(proposal, see the answer from [${agreed.split(":")[1]}] on): Plan B: write semicolons.`);

    const other = await say(ref, workspace.agent, "Plan C: drop the header.");
    await ask(ref, `Rather, what of ${other}?`);
    expect((await api.updateTask(workspace.agent, ref, { status: "in_progress" })).error).toBeUndefined();
    await say(ref, keel, "Thanks for the work so far.");
    const { text } = await contextOf(ref);
    expect(text).toContain("Thanks for the work so far.");
    expect(text).not.toContain("Plan C");
    expect(text).toContain("Plan B");
  });

  it("leaves out a question no one answered, and takes only the one asked last", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const first = await say(ref, workspace.agent, "Idea one.");
    const second = await say(ref, workspace.agent, "Idea two.");
    await ask(ref, `What of ${first}?`);
    expect((await contextOf(ref)).text).not.toContain("Idea one");
    await ask(ref, `Rather, what of ${second}?`);
    await answer(ref, "Yes.");
    const { text } = await contextOf(ref);
    expect(text).toContain("Idea two.");
    expect(text).not.toContain("Idea one");
  });

  it("holds the owner's decision and what it was asked to decide", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const plan = await say(ref, workspace.agent, "Drop the old export.");
    await ask(ref, `May I do ${plan}?`, "approval");
    expect((await api.decideTask(workspace.owner, ref, "decline", { note: "People use it." })).status).toBe(200);
    const { text } = await contextOf(ref);
    expect(text).toMatch(/\(answer\): declined: May I do .*People use it\./);
    expect(text).toContain("(proposal, see the answer from [");
  });

  it("keeps the newest agreement whole when a long brief and older ones leave little room", async () => {
    const ref = await taskOf(keel, workspace.agent.handle, `Start. ${"b".repeat(PANEL_LIMITS.taskContextLength)}`);
    await say(ref, keel, `Older: ${"o".repeat(PANEL_LIMITS.taskAgreedLength)}`);
    await say(ref, keel, "Newest: use semicolons.");
    const { text } = await contextOf(ref);
    expect(text.length).toBeLessThanOrEqual(PANEL_LIMITS.taskContextLength);
    expect(text).toContain("(brief): Start.");
    expect(text).toContain("(the Task's creator): Newest: use semicolons.");
    expect(text.indexOf("Older:")).toBeLessThan(text.indexOf("Newest:"));
  });

  it("keeps an early plan and its answer when a long brief fills the room, and names as held only what it holds whole", async () => {
    const brief = `Start. ${"b".repeat(PANEL_LIMITS.taskContextLength)}`;
    const { ref } = (await api.createTask(keel, { title: "Exports", brief, assignee: workspace.agent.handle, home: null })).body.task;
    const plan = await say(ref, workspace.agent, "Plan B: write semicolons.");
    const idle = await say(ref, workspace.agent, "An idea no one took up.");
    expect(Number(idle.split(":")[1])).toBeLessThanOrEqual(5);
    expect((await api.updateTask(workspace.owner, ref, { status: "in_progress" })).error).toBeUndefined();
    await ask(ref, `Please review the plan in ${plan}.`);
    await answer(ref, "Agreed.");
    const { text, refs } = await contextOf(ref);
    expect(text.length).toBeLessThanOrEqual(PANEL_LIMITS.taskContextLength);
    expect(text).toContain("(brief): Start.");
    expect(text).toMatch(/\(proposal, see the answer from \[\d+\] on\): Plan B: write semicolons\./);
    expect(text).toContain("(answer): answered: Agreed.");
    expect(text).not.toContain("An idea no one took up.");
    expect(refs).toContain(plan);
    expect(refs).not.toContain(idle);
    const briefSeq = /\[(\d+)\] @keel \(brief\)/.exec(text)?.[1];
    expect(refs).not.toContain(`${ref}:${briefSeq}`);
  });

  it("holds what a person said elsewhere for the Task: a reply passed on from a thread, and a comment on its pull request", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const { workroomConversationId } = await rowOf(ref);
    const event = (senderId: string, content: string, metadata: Record<string, unknown>) =>
      database.db.transaction((tx) =>
        appendMessage(tx, { conversationId: workroomConversationId, senderId, kind: "event", content, metadata, wakeDepth: 0, countsUnread: false, breaksFreshness: false }),
      );
    await event(workspace.ownerId, "replied in #ops:4: Quote every cell.", { ...BY_SERVER, [PASSED_REPLY_KEY]: randomUUID() });
    await event(workspace.agentId, "acme/widget#4: commented: Keep the header row.", { ...BY_SERVER, [PR_RESULT_KEY]: { pr: "acme/widget#4", key: "feedback:comment:7" } });
    await event(workspace.agentId, "acme/widget#4: checks pass at 1234567.", { ...BY_SERVER, [PR_RESULT_KEY]: { pr: "acme/widget#4", key: "checks:1234567" } });
    const { text } = await contextOf(ref);
    expect(text).toContain("(a person): replied in #ops:4: Quote every cell.");
    expect(text).toContain("only able to add to the promise): acme/widget#4: commented: Keep the header row.");
    expect(text).not.toContain("checks pass");
  });

  it("does not take a pull request's review for an answer", async () => {
    const ref = await taskOf(keel, workspace.agent.handle);
    const { workroomConversationId } = await rowOf(ref);
    await database.db.transaction((tx) =>
      appendMessage(tx, { conversationId: workroomConversationId, senderId: keel.id, kind: "event", content: "approved acme/widget#4 in GitHub", wakeDepth: 0, countsUnread: false, breaksFreshness: false }),
    );
    expect((await contextOf(ref)).text).not.toContain("acme/widget#4");
  });
});
