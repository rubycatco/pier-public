import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";

import type { MessageDto, TaskDto, TaskMergedPrDto, TaskPrsFrame, TaskPullRequestDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { Database, DbTx } from "../db/client.ts";
import { messages, obligations, tasks } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, rewordChanges, seedWorkspace, setRunStatus, startRun, untieQuestions, type Workspace } from "../db/testing.ts";
import { RunFencedError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import {
  AnswerNotTakenUpError,
  cardAnswerIn,
  DONE_REFUSED_KEY,
  DONE_REFUSED_RESULT_KEY,
  namedTasks,
  recordRefusal,
  saysNothingFollows,
  type WorkroomEvent,
} from "./answerTakenUp.ts";
import type { TaskPrs } from "./taskPrs.ts";

/** The events as `lastCardAnswer` reads them, given oldest first. */
const newestFirst = (...events: WorkroomEvent[]) => events.toReversed();

describe("the person's last answer to a question card", () => {
  let seq = 0;
  const event = (content: string, metadata: Record<string, unknown> = {}, senderKind: "human" | "agent" = "agent"): WorkroomEvent => {
    seq += 1;
    return { id: `e${seq}`, seq, content, metadata, senderKind, senderHandle: senderKind === "human" ? "ada" : "bot" };
  };
  const card = (note = ": Which one?") => event(`in progress → waiting; waits for a person's answer from @ada${note}`, { asks: "p", waiting_questions: [{ text: "Which one?" }] });
  const buttons = () => event("in progress → waiting; waits for a person's answer from @ada: Ship it?", { asks: "p", waiting_options: [{ text: "Yes" }] });
  const answered = (text: string, by: "human" | "agent" = "human") => event(`answered: ${text}; waiting → in progress`, {}, by);

  it("is found with all of its words, also when the card had no note and its record cannot be read word by word", () => {
    const long = `1. Which one? → "A"\n2. ${"Why? ".repeat(80)}→ "B"`;
    const asked = card("\n\nQuestions:\n1. Which one?\n   - \"A\"");
    const answer = answered(long);
    expect(cardAnswerIn(newestFirst(event("todo → in progress"), asked, answer, event("changed its labels")))).toEqual({
      eventId: answer.id,
      seq: answer.seq,
      by: "ada",
      text: long,
    });
  });

  it("is the card's only when the card is what the answer answered: not one it replaced, nor options alone", () => {
    expect(cardAnswerIn(newestFirst(card(), buttons(), answered("Yes")))).toBeUndefined();
    expect(cardAnswerIn(newestFirst(buttons(), card(), answered("1. Which one? → \"A\"")))).toBeDefined();
    // An approval that was discussed rather than decided.
    const approval = event("in progress → waiting; waits for a person's approval: Merge?", { asks: "p" });
    expect(cardAnswerIn(newestFirst(card(), answered("A"), approval, answered("Not yet\n\nNothing was approved.")))).toBeUndefined();
  });

  it("is the card's that the answer names, when the Task asked several things at once (T-1155)", () => {
    const asked = card();
    const also = event("also waits for a person's answer from @ada: Ship it?", { asks: "p", waiting_on: "answer", waiting_options: [{ text: "Yes" }] });
    const first = event(`answered [${asked.seq}]: A; and B; still waiting`, { answers: asked.id }, "human");
    expect(cardAnswerIn(newestFirst(asked, also, first))).toEqual({ eventId: first.id, seq: first.seq, by: "ada", text: "A; and B" });
    // Then the buttons, which end the wait: the newest answer, and no card's.
    expect(cardAnswerIn(newestFirst(asked, also, first, event("answered: Yes; waiting → in progress", { answers: also.id }, "human")))).toBeUndefined();
  });

  it("is not an agent's answer, nor a decision: those are passed over for the person's answer before them", () => {
    const answer = answered("A");
    const asksAgent = event("in progress → waiting; waits for an answer from @bot: Review?", { asks: "a" });
    expect(cardAnswerIn(newestFirst(card(), answer, asksAgent, answered("Looks fine", "agent")))?.eventId).toBe(answer.id);
    const approval = event("in progress → waiting; waits for a person's approval: Merge?", { asks: "p" });
    expect(cardAnswerIn(newestFirst(card(), answer, approval, event("approved: Merge?; waiting → in progress", {}, "human")))?.eventId).toBe(answer.id);
  });

  it("is of this round only: one before the Task was reopened does not count", () => {
    expect(cardAnswerIn(newestFirst(card(), answered("A"), event("in progress → done; result: Done."), event("done → todo", {}, "human")))).toBeUndefined();
    expect(cardAnswerIn(newestFirst(card(), answered("A"), event("in progress → canceled"), event("canceled → todo")))).toBeUndefined();
    expect(cardAnswerIn(newestFirst(event("done → todo"), card(), answered("A")))).toBeDefined();
  });

  it("is found by reading the asking event's words when it was recorded before whom it asks was", () => {
    const old = event("in progress → waiting; waits for a person's answer from @ada: Which one?", { waiting_questions: [{ text: "Which one?" }] });
    const external = event("waits for something outside Pier: CI");
    expect(cardAnswerIn(newestFirst(old, answered("A")))).toBeDefined();
    expect(cardAnswerIn(newestFirst(card(), event("in progress → waiting; waits for a person's answer from @ada: Go?"), answered("Go")))).toBeUndefined();
    expect(cardAnswerIn(newestFirst(external, answered("A")))).toBeUndefined();
    expect(cardAnswerIn(newestFirst(answered("A")))).toBeUndefined();
  });
});

describe("a result", () => {
  it("says nothing follows on its first line, with why on that line", () => {
    expect(saysNothingFollows("No follow-up: they chose not to migrate (T-589:4).\nMore.")).toBe(true);
    expect(saysNothingFollows("  no follow-up： 他选了不迁")).toBe(true);
    expect(saysNothingFollows("No follow-up:\nthey chose not to")).toBe(false);
    expect(saysNothingFollows("No follow-up:   ")).toBe(false);
    expect(saysNothingFollows("Done.\nNo follow-up: nothing else")).toBe(false);
    expect(saysNothingFollows(null)).toBe(false);
  });

  it("names other Tasks, by their number or one of their messages, never its own", () => {
    expect(namedTasks("Picked A (T-12:5); T-14 builds it, see T-15:2 and T-14.", 12)).toEqual([14, 15]);
    expect(namedTasks("GPT-4, pier/T-9, T-12a", 1)).toEqual([]);
  });
});

/** A daemon holding a Task's worktree, as `taskPrs.test.ts` fakes it. */
const daemon: { answer: Omit<TaskPrsFrame, "type" | "request_id"> } = { answer: { open_prs: [], merged_prs: [] } };
const fakeTaskPrs: TaskPrs = {
  ask: async () => ({ type: "task:prs", request_id: "r", ...daemon.answer }),
  canAsk: () => true,
  watch: () => Promise.reject(new Error("not asked here")),
  canWatch: () => false,
  ready: () => {},
  answered: () => {},
  disconnected: () => {},
};

const merged = (number: number): TaskMergedPrDto => ({ repo: "example/pier", number, url: `https://example.com/pull/${number}`, merge_commit: `${number}`.padStart(40, "0") });

let database: Database;
let api: ApiClient;
const announced: MessageDto[] = [];
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, taskPrs: fakeTaskPrs, onMessageSent: (message) => announced.push(message) }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(() => {
  daemon.answer = { open_prs: [], merged_prs: [] };
  announced.length = 0;
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type Caller = Parameters<ApiClient["createTask"]>[0];

async function ok(caller: Caller, ref: string, body: Record<string, unknown>): Promise<TaskDto> {
  const changed = await api.updateTask(caller, ref, body);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  return changed.body.task;
}

const card = {
  status: "waiting",
  waiting_on: "answer",
  waiting_note: "Pick the entrance",
  waiting_questions: [
    { text: "Which entrance?", options: [{ text: "A · one boat" }, { text: "B · huts" }] },
    { text: "Which pages move?", multi: true, options: [{ text: "Runs" }, { text: "Manage" }] },
  ],
};
const longAnswer = `1. Which entrance? → "A · one boat"\n2. Which pages move? → "Runs", "Manage"; other: "${"and the settings page as well ".repeat(10).trim()}"`;

/** A Task the owner gave the agent, at work in a Run of its own, whose question card the owner has just answered. */
async function answeredCard(workspace: Workspace, options: { readonly from?: { target: string; seq: number } } = {}) {
  const made = await api.createTask(workspace.owner, { title: "Harbour entrance", assignee: workspace.agent.handle, ...(options.from === undefined ? {} : { from_message: options.from }) });
  const task = made.body.task;
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  await ok(run.asRun, task.ref, { status: "in_progress" });
  await ok(run.asRun, task.ref, card);
  const answered = await api.answerTask(workspace.owner, task.ref, { answer: longAnswer });
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  const [answer] = await database.db
    .select({ id: messages.id, seq: messages.convSeq })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
    .orderBy(messages.convSeq)
    .then((rows) => rows.slice(-1));
  return { task, run, answer: answer! };
}

const workroomEvents = (task: TaskDto) =>
  database.db
    .select({ id: messages.id, content: messages.content, metadata: messages.metadata, countsUnread: messages.countsUnread, breaksFreshness: messages.breaksFreshness })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event")))
    .orderBy(messages.convSeq);
const refusals = async (task: TaskDto) => (await workroomEvents(task)).filter((row) => DONE_REFUSED_KEY in (row.metadata as object));

describe("an agent closing a Task after the owner answered its question card (T-1341)", () => {
  it("is refused when nothing takes the answer up, as T-1248 was closed: the answer quoted, the ways on, nothing changed", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, answer } = await answeredCard(workspace);
    const other = (await api.createTask(workspace.owner, { title: "Unrelated" })).body.task;

    // Its own number and a dependency in the same request change nothing.
    const firstResult = `Picked A; the final art is at ${task.ref}:3.`;
    const refused = await api.updateTask(run.asRun, task.ref, { status: "done", result: firstResult, add_dependencies: [other.ref] });
    expect([refused.status, refused.error?.code]).toEqual([409, "TASK_CONFLICT"]);
    const message = refused.error?.message ?? "";
    expect(message).toContain(`${task.ref} is not done: @${workspace.owner.handle} answered your question (${task.ref}:${answer.seq}), and nothing takes up what they chose yet:`);
    // The whole answer, however long.
    for (const line of longAnswer.split("\n")) expect(message).toContain(`  ${line}`);
    expect(message).toContain(`--from-msg ${task.ref}:${answer.seq}`);
    expect(message).toContain(`pier task done ${task.ref} "No follow-up: …"`);
    expect(message).toContain("A scope you set yourself");
    expect(message.split("\n").at(-1)).toBe("The Task is still open; the refusal is recorded in its workroom.");

    const now = (await api.task(workspace.owner, task.ref)).body.task;
    expect([now.status, now.result, now.depends_on]).toEqual(["in_progress", null, []]);
    expect((await workroomEvents(task)).some((row) => row.content.includes("→ done"))).toBe(false);

    // The refusal is on record, quietly, with the result it refused: unread for nobody, waking nobody, owed by nobody.
    const [recorded] = await refusals(task);
    expect(recorded).toMatchObject({
      content: `done refused: nothing takes up @${workspace.owner.handle}'s answer (${task.ref}:${answer.seq}) yet`,
      metadata: { [DONE_REFUSED_KEY]: answer.id, [DONE_REFUSED_RESULT_KEY]: firstResult },
      countsUnread: false,
      breaksFreshness: false,
    });
    expect(announced.map((each) => each.id)).toEqual([recorded!.id]);
    expect(await database.db.select().from(obligations).where(eq(obligations.causeId, recorded!.id))).toEqual([]);
    const needs = (await findNeeds(database.db, 4)).filter((need) => need.conversationId === task.workroom_conversation_id);
    expect(needs.flatMap((need) => need.causes.map((cause) => cause.id))).not.toContain(recorded!.id);

    // Each refusal is recorded, also of the same answer: T-1343 counts cases by the answer, and reads each one's result.
    const rewritten = "Picked A.\nThe owner has the art.";
    expect((await api.updateTask(run.asRun, task.ref, { status: "done", result: rewritten })).error?.code).toBe("TASK_CONFLICT");
    expect((await api.updateTask(workspace.agent, task.ref, { status: "done" })).error?.code).toBe("TASK_CONFLICT");
    expect((await refusals(task)).map((row) => row.metadata)).toEqual([
      { [DONE_REFUSED_KEY]: answer.id, [DONE_REFUSED_RESULT_KEY]: firstResult },
      { [DONE_REFUSED_KEY]: answer.id, [DONE_REFUSED_RESULT_KEY]: rewritten },
      { [DONE_REFUSED_KEY]: answer.id, [DONE_REFUSED_RESULT_KEY]: null },
    ]);
  });

  it("records the result it compared when the request brings none: the one the Task has, which the API keeps only on closed Tasks", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, answer } = await answeredCard(workspace);
    const kept = "Picked A; the owner has the art.";
    await database.db.update(tasks).set({ result: { summary: kept } }).where(eq(tasks.id, task.id));
    expect((await api.updateTask(run.asRun, task.ref, { status: "done" })).error?.code).toBe("TASK_CONFLICT");
    expect((await refusals(task)).map((row) => row.metadata)).toEqual([{ [DONE_REFUSED_KEY]: answer.id, [DONE_REFUSED_RESULT_KEY]: kept }]);
  });

  it("goes through once the result names a Task made since the answer that someone has; not one made before, canceled or nobody's", async () => {
    const workspace = await inTx(seedWorkspace);
    const before = (await api.createTask(workspace.owner, { title: "Made before", assignee: workspace.agent.handle })).body.task;
    const { task, run, answer } = await answeredCard(workspace);
    const nobodys = (await api.createTask(workspace.owner, { title: "Nobody has it" })).body.task;
    const canceled = (await api.createTask(workspace.owner, { title: "Dropped", assignee: workspace.agent.handle })).body.task;
    await ok(workspace.owner, canceled.ref, { status: "canceled" });
    const secret = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const unseen = (await api.createTask(workspace.owner, { title: "Not for the agent", home: `#${secret.name}`, assignee: workspace.owner.handle })).body.task;

    for (const named of [before, nobodys, canceled, unseen]) {
      const refused = await api.updateTask(run.asRun, task.ref, { status: "done", result: `A is built in ${named.ref}.` });
      expect([named.title, refused.error?.code]).toEqual([named.title, "TASK_CONFLICT"]);
    }
    const followUp = (await api.createTask(run.asRun, { title: "Build A", assignee: workspace.agent.handle, from_message: { target: task.ref, seq: answer.seq } })).body.task;
    const done = await ok(run.asRun, task.ref, { status: "done", result: `Picked A; ${followUp.ref} builds it.` });
    expect(done.status).toBe("done");
  });

  it("goes through when the result's first line says nothing follows, which leads the report under the owner's message", async () => {
    const workspace = await inTx(seedWorkspace);
    const sent = (await api.send(workspace.owner, `#${workspace.channelName}`, "Pick an entrance for the harbour")).body.message;
    const { task, run } = await answeredCard(workspace, { from: { target: `#${workspace.channelName}`, seq: sent.conv_seq } });

    for (const result of ["Picked A.\nNo follow-up: they only wanted the pick.", "No follow-up:\nthey only wanted the pick."]) {
      expect((await api.updateTask(run.asRun, task.ref, { status: "done", result })).error?.code).toBe("TASK_CONFLICT");
    }
    announced.length = 0;
    const result = "No follow-up: they asked only to pick a design (#general:3), and have A's art in hand.\nArt: harbour-A.zip";
    expect((await ok(run.asRun, task.ref, { status: "done", result })).status).toBe("done");
    const report = announced.find((each) => each.kind === "projection");
    expect(report?.content.split("\n").slice(0, 2)).toEqual([`${task.ref} is done: Harbour entrance`, result.split("\n")[0]]);
  });

  it("goes through when this change records a merged pull request, and is refused after the open one's check", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run } = await answeredCard(workspace);
    const worktree = { repo_path: "/Users/ada/space/pier", path: `/Users/ada/.pier/worktrees/${task.ref}/pier`, branch: `pier/${task.ref}` };
    expect((await api.recordWorkspace(run.asRun, task.ref, worktree)).status).toBe(200);
    const pr = (number: number): TaskPullRequestDto => ({ repo: "example/pier", number, url: `https://example.com/pull/${number}`, draft: false, mergeable: "MERGEABLE", head_ref: `pier/${task.ref}`, matched_by: "branch" });

    daemon.answer = { open_prs: [pr(7)] };
    expect((await api.updateTask(run.asRun, task.ref, { status: "done", result: "Built A." })).error?.code).toBe("PR_NOT_MERGED");
    daemon.answer = { open_prs: [], merged_prs: [] };
    expect((await api.updateTask(run.asRun, task.ref, { status: "done", result: "Built A." })).error?.code).toBe("TASK_CONFLICT");
    daemon.answer = { open_prs: [], merged_prs: [merged(7)] };
    expect((await ok(run.asRun, task.ref, { status: "done", result: "Built A." })).merged_prs).toHaveLength(1);
  });

  it("is left as before otherwise: a person closing it, canceling it, options or an approval answered, or reopened since", async () => {
    const workspace = await inTx(seedWorkspace);
    // The owner closes it; the agent cancels another.
    expect((await ok(workspace.owner, (await answeredCard(workspace)).task.ref, { status: "done" })).status).toBe("done");
    expect((await ok(workspace.agent, (await answeredCard(workspace)).task.ref, { status: "canceled" })).status).toBe("canceled");

    // Options alone, then an approval.
    const { task, run } = await answeredCard(workspace);
    await ok(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Ship it?", waiting_options: [{ text: "Yes" }, { text: "No" }] });
    expect((await api.answerTask(workspace.owner, task.ref, { answer: "Yes" })).status).toBe(200);
    expect((await ok(run.asRun, task.ref, { status: "done", result: "Shipped." })).status).toBe("done");

    const approved = await answeredCard(workspace);
    const asked = await ok(approved.run.asRun, approved.task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "Deploy?" });
    expect((await api.decideTask(workspace.owner, approved.task.ref, "approve", { waiting_event_id: asked.waiting_event_id })).status).toBe(200);
    // Approving is no answer: the card's answer is still the last one.
    expect((await api.updateTask(approved.run.asRun, approved.task.ref, { status: "done" })).error?.code).toBe("TASK_CONFLICT");

    // Reopened after the answer, its next round has none.
    const reopened = await answeredCard(workspace);
    await ok(workspace.owner, reopened.task.ref, { status: "done", result: "Closed by the owner." });
    await ok(workspace.owner, reopened.task.ref, { status: "todo" });
    await ok(workspace.agent, reopened.task.ref, { status: "in_progress" });
    expect((await ok(workspace.agent, reopened.task.ref, { status: "done", result: "Done." })).status).toBe("done");
  });

  it("goes by what the events hold in fields, whatever their sentences say (T-2604)", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, answer } = await answeredCard(workspace);
    // Approving after it is no answer, and a sentence that reads like a reopening is none.
    const asked = await ok(run.asRun, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "Deploy?" });
    expect((await api.decideTask(workspace.owner, task.ref, "approve", { waiting_event_id: asked.waiting_event_id })).status).toBe(200);
    await rewordChanges(database.db, task.workroom_conversation_id);
    const refused = await api.updateTask(run.asRun, task.ref, { status: "done", result: "Built A." });
    expect(refused.error?.code).toBe("TASK_CONFLICT");
    expect(refused.error?.message).toContain(`(${task.ref}:${answer.seq})`);
    for (const line of longAnswer.split("\n")) expect(refused.error?.message).toContain(`  ${line}`);

    // Reopened since, whatever the record of that says, its next round has no answer.
    for (const status of ["done", "todo", "in_progress"]) await ok(workspace.owner, task.ref, { status });
    await database.db.update(messages).set({ content: "Reworded." }).where(eq(messages.conversationId, task.workroom_conversation_id));
    expect((await ok(workspace.agent, task.ref, { status: "done", result: "Done." })).status).toBe("done");
  });

  it("takes an answer to a question from before those were kept for that one's, not for a card beside it (T-2604)", async () => {
    const workspace = await inTx(seedWorkspace);
    const { owner, agent } = workspace;
    const reviewer = await inTx((tx) => createActor(tx, "agent"));
    const askedLongAgo = async () => {
      const { task } = (await api.createTask(owner, { title: "Asks two", assignee: agent.handle })).body;
      await ok(agent, task.ref, { status: "in_progress" });
      await ok(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which format?" });
      await untieQuestions(database.db, task.id);
      return task;
    };
    const close = (task: TaskDto) => api.updateTask(agent, task.ref, { status: "done", result: "Complete" });

    for (const reviewerFirst of [false, true]) {
      const task = await askedLongAgo();
      const { asks } = await ok(agent, task.ref, { ...card, waiting_for: reviewer.handle, waiting_also: true });
      expect(asks?.map((ask) => ask.waiting_event_id === null)).toEqual([true, false]);
      const answers = [
        () => api.answerTask(owner, task.ref, { answer: "Use csv" }),
        () => api.answerTask(reviewer, task.ref, { answer: longAnswer, waiting_event_id: asks![1]!.waiting_event_id! }),
      ];
      for (const answer of reviewerFirst ? answers.toReversed() : answers) expect((await answer()).status).toBe(200);
      const closed = await close(task);
      expect(closed.status, `${reviewerFirst}: ${closed.error?.message}`).toBe(200);
    }

    // A card to the owner in its place is theirs to answer, and what they choose is to be taken up.
    const task = await askedLongAgo();
    await ok(agent, task.ref, card);
    expect((await api.answerTask(owner, task.ref, { answer: longAnswer })).status).toBe(200);
    expect((await close(task)).error?.message).toContain("A · one boat");
  });

  it("goes through when the card was another agent's to answer", async () => {
    const workspace = await inTx(seedWorkspace);
    const reviewer = await inTx((tx) => createActor(tx, "agent"));
    const task = (await api.createTask(workspace.owner, { title: "Asks a reviewer", assignee: workspace.agent.handle })).body.task;
    await ok(workspace.agent, task.ref, { status: "in_progress" });
    const asked = await ok(workspace.agent, task.ref, { ...card, waiting_for: reviewer.handle });
    const answered = await api.answerTask(reviewer, task.ref, { answer: "1. Which entrance? → \"A · one boat\"", waiting_event_id: asked.waiting_event_id });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await ok(workspace.agent, task.ref, { status: "done", result: "Done." })).status).toBe("done");
  });
});

describe("recording a refusal", () => {
  it("records nothing for a Run that has ended", async () => {
    const workspace = await inTx(seedWorkspace);
    const { task, run, answer } = await answeredCard(workspace);
    await setRunStatus(database.db, run.id, "stopped");
    const actor: Actor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member", run: { id: run.id, runnerId: workspace.runnerId } };
    const refused = new AnswerNotTakenUpError(task.ref, task.workroom_conversation_id, { eventId: answer.id, seq: answer.seq, by: workspace.owner.handle, text: "A" }, "Done.");
    await expect(inTx((tx) => recordRefusal(tx, actor, refused))).rejects.toBeInstanceOf(RunFencedError);
    expect(await refusals(task)).toEqual([]);
  });
});
