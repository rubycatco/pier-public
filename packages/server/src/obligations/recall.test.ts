import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SEEN_UP_TO_SEQ_HEADER, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, obligations, readStates, runs, tasks } from "../db/schema.ts";
import { createActor, createPgliteDatabase, emptyDatabase, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { recordFailure, waitsAfterFailures } from "../runs/failures.ts";
import { acknowledgeDeliveries, endRun, keepForRetry } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";
import { forgetSettled, SETTLED_RETENTION_MS } from "./owed.ts";
import { REMINDS_KEY, UNANSWERED_KEY } from "./owedBy.ts";
import { RECALL_AFTER_MS, recallUnanswered } from "./recall.ts";
import { finishSwitch } from "./switch.ts";

let database: Database;
let api: ApiClient;
let world: Workspace;
/** Has the Task, and asks `world.agent`. */
let asker: TestActor;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  world = await database.db.transaction(seedWorkspace);
  asker = await database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId });
    await joinConversation(tx, world.channelId, agent.id);
    return agent;
  });
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const later = (): Date => new Date(Date.now() + RECALL_AFTER_MS + 60_000);
/** The orchestrator's pass, as far as calling again goes. */
const recall = (now: Date): Promise<string[]> => recallUnanswered(database.db, now, DEFAULT_WAKE_DEPTH_LIMIT);

/** A Task of the asker's, waiting on the agent for an answer; its Run `wakeDepth` hops from a person's message. */
async function asked(wakeDepth = 0): Promise<{ readonly task: TaskDto; readonly questionId: string; readonly seq: number; readonly asRun: { token: string; runId: string } }> {
  const task: TaskDto = (await api.createTask(world.owner, { title: "Ship the importer", assignee: asker.handle, brief: "Ship it." })).body.task;
  const run = await inTx((tx) => startRun(tx, world, { agentId: asker.id, taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth }));
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  const waiting = (await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.agent.handle, waiting_note: "Which schema?" })).body.task;
  const [question] = await database.db.select().from(messages).where(eq(messages.id, waiting.waiting_event_id ?? ""));
  if (question === undefined) throw new Error("the question was asked");
  return { task: waiting, questionId: question.id, seq: question.convSeq, asRun: run.asRun };
}

/** A turn of `agentId`'s shown the message, which ended well (`ended`) or was stopped. */
async function given(agentId: string, workroomId: string, message: { readonly id: string; readonly seq: number }, ended = true): Promise<void> {
  // Over by now, as the Run outside Tasks of the agent asked may be once it was given the question.
  const run = await inTx((tx) => startRun(tx, world, { agentId, targetConversationId: workroomId, status: "stopped", endedAt: new Date() }));
  await inTx((tx) =>
    acknowledgeDeliveries(tx, agentId, { [workroomId]: { delivered: message.seq, shown: [{ id: message.id, delivery: message.seq }] } }, { markRead: ended, runId: run.id }),
  );
}

/** A turn of the agent's in the workroom, in flight, given what follows `from` up to the message. */
async function turn(workroomId: string, from: number, message: { readonly id: string; readonly convSeq: number }): Promise<string> {
  const pending = { [workroomId]: { delivered: message.convSeq, shown: [{ id: message.id, delivery: message.convSeq }] } };
  return (await inTx((tx) => startRun(tx, world, { targetConversationId: workroomId, turnFrom: from, pendingDeliveries: pending }))).id;
}

const policy = { giveUpAfterFailures: 5, backoffBaseMs: 15_000, backoffMaxMs: 600_000, wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT };

/** The turn fails at `now`, as the orchestrator's `failRun` has it fail: whether the workroom was told. */
const fail = (runId: string, now = new Date()): Promise<boolean> =>
  inTx(async (tx) => {
    const ended = await endRun(tx, runId, "failed", now);
    if (ended === undefined) throw new Error("the Run was live");
    await keepForRetry(tx, ended, "it broke");
    return recordFailure(tx, ended, "it broke", policy, now);
  });

const retryOf = async (runId: string) => (await database.db.select({ through: runs.retryThrough }).from(runs).where(eq(runs.id, runId)))[0]?.through;

const rowOf = async (debtorId: string, causeId: string) =>
  (await database.db.select().from(obligations).where(and(eq(obligations.debtorId, debtorId), eq(obligations.causeId, causeId))))[0];
const citing = async (workroomId: string, key: string) =>
  database.db.select().from(messages).where(and(eq(messages.conversationId, workroomId), sql`${messages.metadata} ? ${sql.raw(`'${key}'`)}`));
const needsOf = async (agentId: string) => (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => need.agentId === agentId);

describe("a question left unanswered (T-1136:39, T-1136:63)", () => {
  it("is asked again once, then whoever has the Task is told once, even while it waits, and a late answer settles all of it", async () => {
    const { task, questionId, seq } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    // Not yet two hours on.
    expect(await recall(new Date())).toEqual([]);

    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    expect(reminder?.content).toBe(
      `@${world.agent.handle}, ${task.ref} still waits for your answer to [${seq}]: Which schema?. Read it with pier read ${task.ref} --after ${seq - 1} --limit 1, and answer it with pier task answer ${task.ref}.`,
    );
    expect(reminder?.metadata).toMatchObject({ asks: world.agentId, [REMINDS_KEY]: questionId, by_server: true });
    expect(await rowOf(world.agentId, reminder?.id ?? "")).toMatchObject({ kind: "answer", reason: "question", settledAt: null, givenAt: null });
    expect((await needsOf(world.agentId)).map((need) => need.conversationId)).toEqual([workroomId]);
    // Once.
    expect(await recall(later())).toEqual([]);

    await given(world.agentId, workroomId, { id: reminder?.id ?? "", seq: reminder?.convSeq ?? 0 });
    expect(await recall(new Date())).toEqual([]);
    expect(await recall(later())).toEqual([workroomId]);
    const [told] = await citing(workroomId, UNANSWERED_KEY);
    expect(told?.content).toBe(
      `@${world.agent.handle} has not answered [${seq}], though it was given the question twice. ${task.ref} still waits on it: ask again, ask someone else in its place (pier task block ${task.ref}:${seq} --for <@handle>), or go on without it.`,
    );
    // For the Task's own session, though the Task waits.
    expect(await rowOf(asker.id, told?.id ?? "")).toMatchObject({ kind: "turn", reason: "task_change", settledAt: null });
    expect((await needsOf(asker.id)).map((need) => need.taskId)).toEqual([task.id]);
    expect(await recall(later())).toEqual([]);
    expect((await citing(workroomId, REMINDS_KEY)).length).toBe(1);

    // The question still stands, and is answered late.
    expect((await api.answerTask(world.agent, task.ref, { answer: "The second one." }, { upToSeq: told?.convSeq ?? 0 })).status).toBe(200);
    expect((await rowOf(world.agentId, questionId))?.settledHow).toBe("answered");
    expect((await rowOf(world.agentId, reminder?.id ?? ""))?.settledHow).toBe("answered");
    expect((await rowOf(asker.id, told?.id ?? ""))?.settledHow).toBe("answered");
  });

  it("is the same question asked again: answered by an agent shown only the reminder, the question is what is answered (T-1136:65)", async () => {
    const { task, questionId, seq } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    expect((await database.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.waitingEventId).toBe(questionId);

    // A new session, shown the reminder alone: what it saw reaches the question.
    const answered = await api.answerTask(world.agent, task.ref, { answer: "The second one." }, { upToSeq: reminder?.convSeq ?? 0, messageIds: [reminder?.id ?? ""] });
    expect(answered.status).toBe(200);
    expect((await rowOf(world.agentId, questionId))?.settledHow).toBe("answered");
    expect((await rowOf(world.agentId, reminder?.id ?? ""))?.settledHow).toBe("answered");
  });

  it("comes without what the agent read there since it was given the question", async () => {
    const { task, workroomId } = await reminded();
    expect((await api.updateTask(world.owner, task.ref, { title: "Ship the second importer" })).status).toBe(200);
    const [renamed] = await database.db.select().from(messages).where(eq(messages.conversationId, workroomId)).orderBy(desc(messages.convSeq)).limit(1);
    const reminder = await remindNow(workroomId);
    const shown = async () => (await composeDelivery(database.db, world.agent, workroomId, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false }))?.seen[0]?.messages.map(({ id }) => id);
    expect(await shown()).toEqual([renamed?.id, reminder.id]);
    await database.db.update(readStates).set({ lastReadSeq: renamed?.convSeq ?? 0 }).where(and(eq(readStates.actorId, world.agentId), eq(readStates.targetId, workroomId)));
    expect(await shown()).toEqual([reminder.id]);
  });

  it.each(["handed on while it waits", "closed"] as const)("is told, once the Task is %s, to whoever has it then, or to nobody (T-1136:65)", async (what) => {
    const { task, questionId, seq } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    await given(world.agentId, workroomId, { id: reminder?.id ?? "", seq: reminder?.convSeq ?? 0 });
    expect(await recall(later())).toEqual([workroomId]);
    const [told] = await citing(workroomId, UNANSWERED_KEY);
    expect(await rowOf(asker.id, told?.id ?? "")).toMatchObject({ settledAt: null });

    const other = await inTx((tx) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId }));
    expect((await api.updateTask(world.owner, task.ref, what === "closed" ? { status: "canceled" } : { assignee: other.handle })).status).toBe(200);
    const owed = await database.db
      .select()
      .from(obligations)
      .where(sql`${obligations.causeId} IN (${questionId}, ${reminder?.id ?? ""}, ${told?.id ?? ""})`);
    // Handed on, the question stands, and that it went unanswered is for its new assignee to hear of; closed, none of it is.
    const open = owed.filter((row) => row.settledAt === null).map((row) => [row.debtorId, row.causeId]);
    expect(new Set(open)).toEqual(new Set(what === "closed" ? [] : [[world.agentId, questionId], [world.agentId, reminder?.id], [other.id, told?.id]]));
    if (what === "closed") expect(owed.find((row) => row.causeId === reminder?.id)?.settledHow).toBe("closed");
    expect(await recall(later())).toEqual([]);
    expect((await citing(workroomId, UNANSWERED_KEY)).length).toBe(1);
  });

  it("is not asked again when it was given only as a Run was stopped, or never given", async () => {
    const { task, questionId, seq } = await asked();
    expect(await recall(later())).toEqual([]);
    await given(world.agentId, task.workroom_conversation_id, { id: questionId, seq }, false);
    expect((await rowOf(world.agentId, questionId))?.givenAt).not.toBeNull();
    expect(await recall(later())).toEqual([]);
  });

  it("is not told to whoever has the Task when the reminder was given only as a Run was stopped or given up on", async () => {
    const { task, questionId, seq } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    // A limit or the daemon away gives nothing; failing five times, or a stop, gives it without a turn that ended well.
    await given(world.agentId, workroomId, { id: reminder?.id ?? "", seq: reminder?.convSeq ?? 0 }, false);
    expect((await needsOf(world.agentId)).length).toBe(0);
    expect(await recall(later())).toEqual([]);
    expect(await citing(workroomId, UNANSWERED_KEY)).toEqual([]);
  });

  it("is not asked again once no longer waited on, and what asked it again is withdrawn with it", async () => {
    const { task, questionId, seq, asRun } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);

    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect((await rowOf(world.agentId, reminder?.id ?? ""))?.settledHow).toBe("withdrawn");
    await given(world.agentId, workroomId, { id: reminder?.id ?? "", seq: reminder?.convSeq ?? 0 });
    expect(await recall(later())).toEqual([]);
    expect(await citing(workroomId, UNANSWERED_KEY)).toEqual([]);
  });

  it("is not asked again of an agent it no longer asks, once someone else is asked in its place", async () => {
    const { task, questionId, seq, asRun } = await asked();
    await given(world.agentId, task.workroom_conversation_id, { id: questionId, seq });
    const other = await inTx((tx) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId }));
    expect((await api.updateTask(asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: other.handle, waiting_note: "You then?", waiting_replaces: questionId })).status).toBe(200);
    expect((await rowOf(world.agentId, questionId))?.settledHow).toBe("replaced");
    expect(await recall(later())).toEqual([]);
  });

  it("is not done again for a failed turn given only the reminder, once the question is settled, and is for what else that turn was given (T-1136:65)", async () => {
    const { task, questionId, seq, asRun } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    const reminderSeq = reminder?.convSeq ?? 0;
    // The turn given the reminder failed, and is to be done again.
    await inTx((tx) =>
      startRun(tx, world, { targetConversationId: workroomId, status: "failed", endedAt: new Date(), turnFrom: reminderSeq - 1, retryThrough: reminderSeq }),
    );
    expect((await needsOf(world.agentId)).map((need) => need.conversationId)).toEqual([workroomId]);

    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect(await needsOf(world.agentId)).toEqual([]);
  });

  it("is done again for a failed turn given the reminder and more, once the question is settled", async () => {
    const { task, questionId, seq, asRun } = await asked();
    const workroomId = task.workroom_conversation_id;
    await given(world.agentId, workroomId, { id: questionId, seq });
    expect(await recall(later())).toEqual([workroomId]);
    const [reminder] = await citing(workroomId, REMINDS_KEY);
    const said = (await api.send(world.owner, task.ref, { content: `@${world.agent.handle} and the exporter too`, force: true })).body.message;
    await inTx((tx) =>
      startRun(tx, world, { targetConversationId: workroomId, status: "failed", endedAt: new Date(), turnFrom: (reminder?.convSeq ?? 0) - 1, retryThrough: said.conv_seq }),
    );

    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect((await needsOf(world.agentId)).map((need) => need.retry?.through)).toEqual([said.conv_seq]);
  });

  it("is not asked again for what was given before the release that calls questions again took over (T-1136:65)", async () => {
    const before = await asked();
    await given(world.agentId, before.task.workroom_conversation_id, { id: before.questionId, seq: before.seq });
    // As migration 0059 leaves it: the servers before set the Run of a turn stopped or given up on as well.
    await database.db.execute(sql.raw(`COMMENT ON COLUMN "obligations"."given_run_id" IS 'T-1136 recall baseline'`));
    expect(await finishSwitch(database.db, new Date())).toBe(true);
    expect((await rowOf(world.agentId, before.questionId))?.givenRunId).toBeNull();
    expect(await finishSwitch(database.db, new Date())).toBe(false);

    const after = await asked();
    await given(world.agentId, after.task.workroom_conversation_id, { id: after.questionId, seq: after.seq });
    expect(await recall(later())).toEqual([after.task.workroom_conversation_id]);
  });
});

/** A question given in a turn that ended well. */
async function reminded(wakeDepth = 0) {
  const was = await asked(wakeDepth);
  const workroomId = was.task.workroom_conversation_id;
  await given(world.agentId, workroomId, { id: was.questionId, seq: was.seq });
  return { ...was, workroomId };
}

/** Two hours on: the reminder. */
async function remindNow(workroomId: string) {
  expect(await recall(later())).toEqual([workroomId]);
  const [reminder] = await citing(workroomId, REMINDS_KEY);
  if (reminder === undefined) throw new Error("the reminder was said");
  return reminder;
}

describe("a failed turn given what asked a question again (T-1136:71)", () => {
  it("is not done again for it once the question is settled, though given a chat too many hops on (1)", async () => {
    const { task, seq, asRun, workroomId } = await reminded(DEFAULT_WAKE_DEPTH_LIMIT);
    const chat = (await api.send(asRun, task.ref, { content: "Status update in the room", force: true })).body.message;
    const held = await rowOf(world.agentId, chat.id);
    expect(held?.depth).toBeGreaterThanOrEqual(DEFAULT_WAKE_DEPTH_LIMIT);
    const reminder = await remindNow(workroomId);
    const runId = await turn(workroomId, seq, reminder);
    expect(await fail(runId)).toBe(true);
    expect((await needsOf(world.agentId)).map((need) => need.retry?.through)).toEqual([reminder.convSeq]);

    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect(await needsOf(world.agentId)).toEqual([]);
    await recall(new Date());
    expect(await retryOf(runId)).toBeNull();
  });

  it("holds up nothing new there once the question is settled, also before the next look for unanswered ones drops it (T-1748)", async () => {
    const { task, seq, asRun, workroomId } = await reminded();
    const runId = await turn(workroomId, seq, await remindNow(workroomId));
    const now = new Date();
    expect(await fail(runId, now)).toBe(true);
    const place = { agentId: world.agentId, conversationId: workroomId };
    const waitThere = async () => (await waitsAfterFailures(database.db, now, DEFAULT_WAKE_DEPTH_LIMIT))(place);
    expect(await waitThere()).toEqual(new Date(now.getTime() + 15_000));

    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    expect(await retryOf(runId)).not.toBeNull();
    expect(await waitThere()).toBeUndefined();
    const said = (await api.send(world.owner, task.ref, { content: `@${world.agent.handle} something else`, force: true })).body.message;
    expect((await needsOf(world.agentId)).map((need) => [need.retry, need.causes.map((cause) => cause.convSeq)])).toEqual([[undefined, [said.conv_seq]]]);
    expect(await waitThere()).toBeUndefined();
  });

  it("is not brought back once what was settled is forgotten (2)", async () => {
    const { task, seq, asRun, workroomId } = await reminded();
    const reminder = await remindNow(workroomId);
    const runId = await turn(workroomId, seq, reminder);
    await fail(runId);
    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);

    // With no pass in between, as after 30 days down (T-1136:76).
    await forgetSettled(database.db, new Date(Date.now() + SETTLED_RETENTION_MS + 60_000), DEFAULT_WAKE_DEPTH_LIMIT);
    expect(await rowOf(world.agentId, reminder.id)).toBeUndefined();
    expect(await needsOf(world.agentId)).toEqual([]);
    expect(await retryOf(runId)).toBeNull();
  });

  it("is neither kept nor counted nor told when the question was settled while it was in flight", async () => {
    const { task, seq, asRun, workroomId } = await reminded();
    const reminder = await remindNow(workroomId);
    const runId = await turn(workroomId, seq, reminder);
    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);

    expect(await fail(runId)).toBe(false);
    expect(await retryOf(runId)).toBeNull();
    expect(await needsOf(world.agentId)).toEqual([]);
    const said = await database.db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, workroomId));
    expect(said.filter(({ content }) => content.startsWith("Run failed"))).toEqual([]);
  });

  it("is done again when whoever has the Task was told and replied there before the turn failed, as long as the question stands (Codex on PR #606)", async () => {
    const { task, workroomId, asRun } = await reminded();
    const reminder = await remindNow(workroomId);
    await given(world.agentId, workroomId, { id: reminder.id, seq: reminder.convSeq });
    await inTx((tx) => endRun(tx, asRun.runId, "stopped", new Date()));
    expect(await recall(later())).toEqual([workroomId]);
    const [told] = await citing(workroomId, UNANSWERED_KEY);
    if (told === undefined) throw new Error("whoever has the Task was told");
    const pending = { [workroomId]: { delivered: told.convSeq, shown: [{ id: told.id, delivery: told.convSeq }] } };
    const run = await inTx((tx) => startRun(tx, world, { agentId: asker.id, taskId: task.id, targetConversationId: workroomId, turnFrom: told.convSeq - 1, pendingDeliveries: pending }));
    // A word in the workroom settles what told it, not the question.
    expect((await api.send(run.asRun, task.ref, { content: "Looking into who else can say", force: true }, { [SEEN_UP_TO_SEQ_HEADER]: String(told.convSeq) })).status).toBe(201);
    expect((await rowOf(asker.id, told.id))?.settledHow).toBe("answered");
    expect((await rowOf(world.agentId, task.waiting_event_id ?? ""))?.settledAt).toBeNull();

    expect(await fail(run.id)).toBe(true);
    expect(await retryOf(run.id)).toBe(told.convSeq);
    // Done again though the Task waits, as what told it was handed.
    expect((await needsOf(asker.id)).map((need) => need.retry?.through)).toEqual([told.convSeq]);

    // Once the question is answered, it is spent.
    expect((await api.answerTask(world.agent, task.ref, { answer: "The second one." }, { upToSeq: told.convSeq + 1 })).status).toBe(200);
    await recall(new Date());
    expect(await retryOf(run.id)).toBeNull();
  });

  it("leaves a new question of the same agent to start the count over (3)", async () => {
    const { task, seq, asRun, workroomId } = await reminded();
    const reminder = await remindNow(workroomId);
    const start = Date.now();
    for (let n = 0; n < 4; n++) await fail(await turn(workroomId, seq, reminder), new Date(start + 130_000 * n));
    expect((await api.updateTask(asRun, task.ref, { status: "in_progress" })).status).toBe(200);
    const anew = (await api.updateTask(asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: world.agent.handle, waiting_note: "Now the new schema?" })).body.task;
    const [question] = await database.db.select().from(messages).where(eq(messages.id, anew.waiting_event_id ?? ""));
    if (question === undefined) throw new Error("asked anew");

    // No pass in between: the failure itself drops what only asked again.
    const now = new Date(start + 130_000 * 4);
    expect(await fail(await turn(workroomId, reminder.convSeq, question), now)).toBe(true);
    expect((await waitsAfterFailures(database.db, now, DEFAULT_WAKE_DEPTH_LIMIT))({ agentId: world.agentId, conversationId: workroomId })).toEqual(new Date(now.getTime() + 15_000));
    const said = await database.db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, workroomId));
    expect(said.filter(({ content }) => content.startsWith("Run failed")).map(({ content }) => content)).toEqual([
      "Run failed (it broke). Pier will try again in 15 s.",
      "Run failed (it broke). Pier will try again in 15 s.",
    ]);
  });
});
