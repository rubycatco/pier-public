// Turns that fail: what is done again, how long it waits, and when it is given up. See orchestrator.test.ts.

import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import { pushDeliveries, readStates, runners } from "../db/schema.ts";
import { messagesOf, readStatesOf } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import {
  advance,
  agentHandle,
  allRuns,
  anotherAgent,
  api,
  asRunOf,
  build,
  changeTask,
  channel,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  limitReached,
  mention,
  MINUTE,
  NO_USAGE,
  now,
  orchestrator,
  ready,
  runFor,
  runsFor,
  say,
  sent,
  starts,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";
import * as wake from "./wake.ts";

useOrchestrator();

const waitAfterFailure = async (): Promise<number> => {
  await turnEnds((await allRuns()).at(-1)?.id ?? "", "error");
  const waitMs = ((await allRuns()).at(-1)?.retryAt?.getTime() ?? 0) - now.getTime();
  advance(60_000);
  await orchestrator.reconcile();
  return waitMs;
};

describe("a turn that fails", () => {
  beforeEach(() => ready());

  it("ends its Run, tells the conversation, and has the same messages tried again after a wait", async () => {
    await say(channel, `${mention} first`);
    const [failing] = await allRuns();
    forgetSent();

    await turnEnds(failing?.id ?? "", "error", {
      errorClass: "auth",
      reason: "Not signed in.\nRun `claude login` first.",
      session: "session-1",
      usage: { input_new: 10, cache_read: 0, cache_write: 0, output: 0 },
    });

    expect((await allRuns())[0]).toMatchObject({
      status: "failed",
      endedAt: now,
      runtimeSessionId: "session-1",
      inputNewTokens: 10,
      retryThrough: 1,
      retryAt: new Date(now.getTime() + 15_000),
    });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    expect(sent).toEqual([{ type: "run:stop", run_id: failing?.id, reason: "ended" }]);
    expect((await messagesOf(database.db, workspace.channelId)).at(-1)).toMatchObject({
      sender: workspace.agent.handle,
      kind: "event",
      content: "Run failed (auth: Not signed in.). Pier will try again in 15 s.",
    });
    expect((await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0).toBe(0);

    advance(15_001);
    await orchestrator.reconcile();
    const retry = (await allRuns())[1];
    expect(starts()).toEqual([
      { type: "run:start", run_id: retry?.id, agent_handle: workspace.agent.handle, runtime: "claude", resume: "session-1" },
    ]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("doubles the wait with each failure in a row, up to the limit, and a turn that ends well resets it", async () => {
    build({ backoffMaxMs: 20_000 });
    await ready();
    await say(channel, `${mention} first`);
    expect([await waitAfterFailure(), await waitAfterFailure()]).toEqual([15_000, 20_000]);
    // Told once, not at every failure.
    expect((await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event")).toHaveLength(1);

    await turnEnds((await allRuns()).at(-1)?.id ?? "", "ok");
    await say(channel, `${mention} second`);
    expect(await waitAfterFailure()).toBe(15_000);
  });

  it("is given up on after the set number of failures: the messages stop waking the agent, and a new one starts over", async () => {
    await say(channel, `${mention} this always fails`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await turnEnds((await allRuns()).at(-1)?.id ?? "", "error", { reason: "context too large" });
      advance(10 * MINUTE);
      await orchestrator.reconcile();
    }

    expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "failed", "failed"]);
    const all = await messagesOf(database.db, workspace.channelId);
    expect(all.at(-1)?.content).toBe(
      `Run failed 3 times in a row, so Pier stopped. Mention ${mention} here to try again. @${workspace.owner.handle}: fix the cause first, if it still stands (context too large). The messages up to [1] here are not retried.`,
    );
    expect(await readStatesOf(database.db, workspace.agentId)).toMatchObject([{ lastDeliveredSeq: 1, lastReadSeq: 0 }]);

    await say(channel, `${mention} try this instead`);
    expect((await allRuns()).at(-1)).toMatchObject({ status: "starting" });
    expect(deliveries().at(-1)?.text).toContain("try this instead");
    expect(deliveries().at(-1)?.text).not.toContain("this always fails");
  });

  it("counts an aborted turn as a failure too", async () => {
    await say(channel, `${mention} first`);
    await turnEnds((await allRuns())[0]?.id ?? "", "aborted");

    expect((await allRuns())[0]).toMatchObject({ status: "failed", retryAt: new Date(now.getTime() + 15_000) });
  });
});

/** The Run reads its conversation, as an agent does first thing, works a while, and its turn then fails. */
async function readsThenFails(runId: string, target: string, reason = "API Error: Connection dropped (ECONNRESET)"): Promise<void> {
  expect((await api.read(asRunOf(runId), target)).status).toBe(200);
  await turnEnds(runId, "error", { errorClass: "unknown", reason, session: "session-1" });
}

/** Stores `count` messages from the owner in the conversation without asking for a pass. */
async function ownerWrites(conversationId: string, count: number, kind: "chat" | "event"): Promise<void> {
  await database.db.transaction(async (tx) => {
    for (let index = 0; index < count; index += 1) {
      await appendMessage(tx, {
        conversationId,
        senderId: workspace.ownerId,
        kind,
        content: `old ${kind} ${index + 1}`,
        countsUnread: kind === "chat",
        breaksFreshness: false,
      });
    }
  });
}

/** The direct conversation with the owner, as the agent names it. */
const ownerDm = () => `@${workspace.owner.handle}`;
const liveRuns = async () => (await allRuns()).filter((run) => run.endedAt === null);

describe("a turn that fails after the agent read what it was given (T-13)", () => {
  beforeEach(() => ready());

  it("in a Task: is done again after the wait, again after a longer one, and given up on at the limit with a word", async () => {
    const task = await give();
    const first = await runFor(task);
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "in_progress" });
    await say(task.ref, "also look at the retry path");
    await readsThenFails(first?.id ?? "", task.ref);
    expect(await liveRuns()).toEqual([]);

    // Nothing new is said. Before the wait is over nothing starts; once it is, exactly one Run for the Task.
    forgetSent();
    advance(14_999);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    advance(2);
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const second = await runFor(task);
    expect(await liveRuns()).toMatchObject([{ id: second?.id, taskId: task.id, status: "starting" }]);
    expect(starts()).toEqual([
      expect.objectContaining({ run_id: second?.id, resume: "session-1", task_ref: task.ref }),
    ]);
    const text = deliveries().at(-1)?.text ?? "";
    expect(text).toContain(
      `The last turn you were given ${task.ref} in ended before it finished (unknown: API Error: Connection dropped (ECONNRESET)).`,
    );
    expect(text).toContain("also look at the retry path");

    // It reads again and fails again: the wait doubles, and it is still done again.
    await readsThenFails(second?.id ?? "", task.ref);
    forgetSent();
    advance(29_999);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    advance(2);
    await orchestrator.reconcile();
    const third = await runFor(task);
    expect(third?.id).not.toBe(second?.id);
    expect(starts()).toHaveLength(1);

    // The third failure in a row is the limit here: Pier says so and stops.
    await readsThenFails(third?.id ?? "", task.ref);
    const workroom = await messagesOf(database.db, task.workroom_conversation_id);
    expect(workroom.at(-1)?.content).toMatch(/^Run failed 3 times in a row, so Pier stopped\. .* The messages up to \[\d+\] here are not retried\.$/);
    forgetSent();
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    expect(await liveRuns()).toEqual([]);
  });

  it("in a Task: not for its old assignee once the Task goes to someone else during the wait", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);

    await changeTask(workspace.owner, task, { assignee: other.handle });
    advance(MINUTE);
    await orchestrator.reconcile();

    const mine = (await liveRuns()).filter((candidate) => candidate.agentId === workspace.agentId);
    expect(mine).toEqual([]);
    expect((await runsFor(task)).filter((candidate) => candidate.agentId === workspace.agentId).map((r) => r.retryThrough)).toEqual([null]);
    // Given back, the agent hears of that, and not of the turn that failed before.
    forgetSent();
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("in a Task: not once the Task is done, canceled or waiting on someone during the wait", async () => {
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const tasks = [await give(), await give({ title: "Two" }), await give({ title: "Three" })];
    for (const task of tasks) {
      const run = await runFor(task);
      await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
      await readsThenFails(run?.id ?? "", task.ref);
    }
    const [closed, canceled, onHold] = tasks as [TaskDto, TaskDto, TaskDto];
    await changeTask(workspace.owner, closed, { status: "done" });
    await changeTask(workspace.owner, canceled, { status: "canceled" });
    await changeTask(workspace.owner, onHold, { status: "waiting", waiting_on: "external" });
    forgetSent();
    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect(starts()).toEqual([]);
    expect(await liveRuns()).toEqual([]);
  });

  it("in a direct conversation: done again after the wait, twice, and given up on at the limit", async () => {
    await say(mention, "please check the deploy");
    const runIds: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const run = (await liveRuns())[0];
      expect(run, `attempt ${attempt + 1}`).toMatchObject({ taskId: null, status: "starting" });
      if (attempt > 0) expect(deliveries().at(-1)?.text).toContain("please check the deploy");
      runIds.push(run?.id ?? "");
      forgetSent();
      await readsThenFails(run?.id ?? "", ownerDm());
      advance(15_000 * 2 ** attempt - 1);
      await orchestrator.reconcile();
      if (attempt < 2) expect(starts()).toEqual([]);
      advance(2);
      await orchestrator.reconcile();
    }
    expect(new Set(runIds).size).toBe(3);
    // Given up after the third: nothing more starts, and the conversation was told.
    expect(await liveRuns()).toEqual([]);
    const dm = (await allRuns())[0]?.targetConversationId ?? "";
    expect((await messagesOf(database.db, dm)).at(-1)?.content).toContain("so Pier stopped.");
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(await liveRuns()).toEqual([]);
  });

  it("gives the failed turn's request again when the first delivery skipped a long stretch that wakes nobody", async () => {
    await say(mention, "seed message");
    const run = (await liveRuns())[0];
    await turnEnds(run?.id ?? "", "ok");
    await ownerWrites(run?.targetConversationId ?? "", 200, "event");
    await say(mention, "Please answer the actual question.");
    expect(deliveries().at(-1)?.text).toContain("Please answer the actual question.");
    await readsThenFails(run?.id ?? "", ownerDm());

    forgetSent();
    advance(15_000);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    const again = deliveries().at(-1);
    expect(again?.text).toContain("ended before it finished");
    expect(again?.text).toContain("Please answer the actual question.");
    expect(again?.delivery_seq).toBe(202);
  });

  it("gives the failed turn's request again when the agent had read further than it was ever given", async () => {
    await say(mention, "seed message");
    const seed = (await liveRuns())[0];
    await turnEnds(seed?.id ?? "", "ok");
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: seed?.id ?? "", reason: "idle", usage: NO_USAGE });
    // The agent reads a long conversation for itself, beyond what it was ever given.
    await ownerWrites(seed?.targetConversationId ?? "", 250, "chat");
    await database.db
      .update(readStates)
      .set({ lastReadSeq: 251 })
      .where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetId, seed?.targetConversationId ?? "")));
    expect((await readStatesOf(database.db, workspace.agentId))[0]).toMatchObject({ lastReadSeq: 251, lastDeliveredSeq: 1 });
    await say(mention, "The real request.");
    const run = (await liveRuns())[0];
    expect(deliveries().at(-1)?.delivery_seq).toBe(252);
    await readsThenFails(run?.id ?? "", ownerDm());

    forgetSent();
    advance(15_000);
    await orchestrator.reconcile();
    const again = deliveries().at(-1);
    expect(again?.text).toContain("The real request.");
    expect(again?.text).not.toContain("old chat 1\n");
    expect(again?.delivery_seq).toBe(252);
  });

  it("in a Task: not when the Task is set waiting and back to work between two passes", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();
    // Two changes with no pass between them: what the pass sees looks as if nothing happened.
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    for (const body of [{ status: "waiting", waiting_on: "external" }, { status: "in_progress" }]) {
      expect((await withoutWake.updateTask(workspace.owner, task.ref, body)).status).toBe(200);
    }

    forgetSent();
    advance(15_000);
    await orchestrator.reconcile();
    // Woken by the change back to work, not by the turn that failed before it.
    expect(starts()).toHaveLength(1);
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("in a Task: not when the Task goes to someone else and comes back between two passes", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    for (const assignee of [other.handle, agentHandle()]) {
      expect((await withoutWake.updateTask(workspace.owner, task.ref, { assignee })).status).toBe(200);
    }

    forgetSent();
    advance(15_000);
    await orchestrator.reconcile();
    expect(deliveries().filter((frame) => frame.text.includes("ended before it finished"))).toEqual([]);
  });

  it("in a Task: not when the Task is set waiting after the pass found the turn and before it starts a Run", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await readsThenFails(run?.id ?? "", task.ref);
    await orchestrator.reconcile();

    const findNeeds = wake.findNeeds;
    const withoutWake = apiClient(createApp({ db: database.db, isDraining: () => false }));
    const spy = vi.spyOn(wake, "findNeeds").mockImplementationOnce(async (...args) => {
      const found = await findNeeds(...args);
      expect(found.some((need) => need.taskId === task.id && need.retry !== undefined)).toBe(true);
      // A person's change commits after the pass found the turn and before it starts a Run for it.
      expect((await withoutWake.updateTask(workspace.owner, task.ref, { status: "waiting", waiting_on: "external" })).status).toBe(200);
      return found;
    });
    try {
      forgetSent();
      advance(15_000);
      await orchestrator.reconcile();
      expect(starts()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("settles once a turn there ends well: nothing is done again afterwards", async () => {
    await say(mention, "please check the deploy");
    await readsThenFails((await liveRuns())[0]?.id ?? "", ownerDm());
    advance(15_001);
    await orchestrator.reconcile();
    const retry = (await liveRuns())[0];
    await turnEnds(retry?.id ?? "", "ok");
    // The daemon stops it of its own accord, as after the idle limit.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: retry?.id ?? "", reason: "idle", usage: NO_USAGE });
    forgetSent();
    advance(60 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
  });

  it("is done again also when its daemon lost it, without a wait", async () => {
    await say(mention, "please check the deploy");
    const run = (await liveRuns())[0];
    expect((await api.read(asRunOf(run?.id ?? ""), ownerDm())).status).toBe(200);
    forgetSent();
    await ready([]);
    await orchestrator.reconcile();
    const next = (await liveRuns())[0];
    expect(next?.id).not.toBe(run?.id);
    expect(deliveries().at(-1)?.text).toContain("ended before it finished (its daemon restarted)");
  });
});

const latestRunOf = async (agentId: string) => (await allRuns()).filter((run) => run.agentId === agentId).at(-1);

/** Two agents call on each other from a person's message on, in their direct conversation, until `second` is woken at hop 3, the last. */
async function calledOnAtTheLastHop() {
  const second = await anotherAgent();
  const toSecond = `@${second.handle}`;
  /** One agent writes to the other from its Run, whose turn then ends well. */
  const passesOn = async (from: string, to: string, text: string) => {
    advance(1_000);
    const run = await latestRunOf(from);
    await say(to, text, asRunOf(run?.id ?? ""));
    await turnEnds(run?.id ?? "", "ok");
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "idle", usage: NO_USAGE });
    await orchestrator.reconcile();
  };
  await say(mention, "start");
  await passesOn(workspace.agentId, toSecond, "one");
  await passesOn(second.id, mention, "two");
  await passesOn(workspace.agentId, toSecond, "three");
  const run = await latestRunOf(second.id);
  expect(run).toMatchObject({ status: "starting", wakeDepth: 3 });
  // It reads what it was given, and so its reply answers that: nothing it was given is owed any more.
  expect((await api.read(asRunOf(run?.id ?? ""), mention)).status).toBe(200);
  return { second, toSecond, runId: run?.id ?? "", latest: () => latestRunOf(second.id), first: () => latestRunOf(workspace.agentId) };
}

describe("a turn done again keeps its hop (T-1771)", () => {
  beforeEach(() => ready());

  it("when it had answered all that brought it before it failed: what it sends still wakes no agent", async () => {
    const { runId, latest, first } = await calledOnAtTheLastHop();
    const before = (await first())?.id;
    await say(mention, "four", asRunOf(runId));
    expect((await first())?.id).toBe(before);
    await turnEnds(runId, "error");
    forgetSent();
    advance(15_001);
    await orchestrator.reconcile();

    const again = await latest();
    expect(again?.id).not.toBe(runId);
    expect(again).toMatchObject({ status: "starting", wakeDepth: 3 });
    // Nothing new woke it, and it is told all the same how far it is from a person.
    const text = deliveries().at(-1)?.text ?? "";
    expect(text).toContain("ended before it finished");
    expect(text).toContain("\n\nHops since a person's message: 3 of 4. What you say now wakes no agent;");
    expect(text).not.toContain("Woken by:");

    await say(mention, "four, again", asRunOf(again?.id ?? ""));
    expect((await first())?.id).toBe(before);
    // Nor does a second failure start it over.
    await turnEnds(again?.id ?? "", "error");
    advance(30_001);
    await orchestrator.reconcile();
    expect(await latest()).toMatchObject({ status: "starting", wakeDepth: 3 });
  });

  it("unless a person spoke there meanwhile, which starts the count over", async () => {
    const { second, toSecond, runId, latest } = await calledOnAtTheLastHop();
    await say(mention, "four", asRunOf(runId));
    await turnEnds(runId, "error");
    const run = await latest();
    // A person's message in the conversation the turn failed in: written as the server stores one.
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: run?.targetConversationId ?? "", senderId: workspace.ownerId, kind: "chat", content: `${toSecond} go on`,
        mentions: [second.id], wakeDepth: 0, countsUnread: true, breaksFreshness: true,
      }),
    );
    advance(15_001);
    await orchestrator.reconcile();
    expect(await latest()).toMatchObject({ status: "starting", wakeDepth: 0 });
  });

  it("in the workroom of a Task whose question it had answered", async () => {
    const other = await anotherAgent();
    const task = await give();
    const asking = asRunOf((await runFor(task))?.id ?? "");
    await changeTask(asking, task, { status: "in_progress" });
    await changeTask(asking, task, { status: "waiting", waiting_on: "answer", waiting_for: other.handle, waiting_note: "Is this right?" });
    const run = await latestRunOf(other.id);
    expect(run).toMatchObject({ wakeDepth: 1 });
    expect((await api.read(asRunOf(run?.id ?? ""), task.ref)).status).toBe(200);
    const answered = await api.answerTask(asRunOf(run?.id ?? ""), task.ref, { answer: "Yes." });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await turnEnds(run?.id ?? "", "error");
    advance(15_001);
    await orchestrator.reconcile();

    const again = await latestRunOf(other.id);
    expect(again?.id).not.toBe(run?.id);
    expect(again).toMatchObject({ targetConversationId: task.workroom_conversation_id, wakeDepth: 1 });
  });
});

const exits = (runId: string) =>
  turnEnds(runId, "error", { errorClass: "runtime_exited", reason: "The runtime's process ended before the turn did." });
/** What the conversation was told of failed Runs. */
const failuresTold = async (conversationId: string) =>
  (await messagesOf(database.db, conversationId)).map((message) => message.content).filter((content) => content.startsWith("Run failed"));
const onlyLiveRunId = async () => (await liveRuns())[0]?.id ?? "";
/** How long the Run that failed last waits to be done again, in ms. */
const waitOfLastFailure = async () => ((await allRuns()).at(-1)?.retryAt?.getTime() ?? 0) - now.getTime();
const liveRunFor = async (task: TaskDto) => (await liveRuns()).find((run) => run.taskId === task.id);
/** A Task its agent claimed, with its Run at work. */
async function inProgress(title: string): Promise<TaskDto> {
  const task = await give({ title });
  return changeTask(asRunOf((await runFor(task))?.id ?? ""), task, { status: "in_progress" });
}
/**
 * When `failsEachTime` looks, in seconds after a failure: every 5 for two minutes, then every minute up to ten. Each wait
 * Pier can choose here (15 doubled up to 600) is among them; looking every 5 seconds to the end was most of a test's passes.
 */
const LOOKS = [...Array.from({ length: 25 }, (_, n) => n * 5), ...Array.from({ length: 8 }, (_, n) => 180 + n * 60)];
/**
 * Fails the Run `current` finds as often as Pier starts one anew, `limit` times at most. Says after how many seconds each
 * next one started, looking for at most ten minutes.
 */
async function failsEachTime(current: () => Promise<{ readonly id: string } | undefined>, fail: (runId: string) => Promise<unknown> = exits, limit = 12): Promise<number[]> {
  const started: number[] = [];
  let run = await current();
  expect(run).toBeDefined();
  for (let attempt = 0; attempt < limit && run !== undefined; attempt += 1) {
    await fail(run.id);
    run = undefined;
    let waited = 0;
    for (const look of LOOKS) {
      advance((look - waited) * 1_000);
      waited = look;
      await orchestrator.reconcile();
      run = await current();
      if (run !== undefined) {
        started.push(look);
        break;
      }
    }
  }
  return started;
}

describe("failures, counted where they happen (T-1076)", () => {
  beforeEach(async () => {
    build({ giveUpAfterFailures: 5 });
    await database.db.update(runners).set({ config: { task_slots: 12 } }).where(eq(runners.id, workspace.runnerId));
    await ready();
  });

  it("does again every one of ten turns cut short at the same moment, after one wait, with nobody saying anything", async () => {
    // Not ten times `inProgress`: waiting for the passes after each Task took most of this test's time.
    const tasks: TaskDto[] = [];
    for (let n = 1; n <= 10; n += 1) {
      const created = await api.createTask(workspace.owner, { title: `Task ${n}`, assignee: agentHandle() });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      tasks.push(created.body.task);
    }
    await orchestrator.reconcile();
    for (const task of tasks) {
      const claimed = await api.updateTask(asRunOf((await runFor(task))?.id ?? ""), task.ref, { status: "in_progress" });
      expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    }
    await orchestrator.reconcile();
    const cut = await liveRuns();
    expect(cut).toHaveLength(10);

    for (const run of cut) {
      await exits(run.id);
      advance(150);
    }
    expect(await liveRuns()).toEqual([]);
    for (const task of tasks) {
      expect(await failuresTold(task.workroom_conversation_id)).toEqual([
        "Run failed (runtime_exited: The runtime's process ended before the turn did.). Pier will try again in 15 s.",
      ]);
    }

    forgetSent();
    advance(15_000);
    await orchestrator.reconcile();
    expect(starts().map((frame) => frame.task_ref).toSorted()).toEqual(tasks.map((task) => task.ref).toSorted());
    expect(await liveRuns()).toHaveLength(10);
  });

  it("gives up after the set number though the agent's turns elsewhere end well in between, which do not wait", async () => {
    const failing = await inProgress("Always fails");
    const well = await inProgress("Goes well");
    let said = 0;
    const started = await failsEachTime(() => liveRunFor(failing), async (runId) => {
      await exits(runId);
      said += 1;
      forgetSent();
      await say(well.ref, `go on ${said}`);
      expect(deliveries().map((frame) => frame.text.includes(`go on ${said}`))).toEqual([true]);
      await turnEnds((await liveRunFor(well))?.id ?? "", "ok");
    });
    expect(started).toEqual([15, 30, 60, 120]);
    expect((await failuresTold(failing.workroom_conversation_id)).at(-1)).toContain("Run failed 5 times in a row, so Pier stopped.");
    expect(await failuresTold(well.workroom_conversation_id)).toEqual([]);
  });

  it.each([
    ["waiting", "not read", { status: "waiting", waiting_on: "external" }],
    ["waiting", "read", { status: "waiting", waiting_on: "external" }],
    ["done", "not read", { status: "done" }],
    ["done", "read", { status: "done" }],
  ] as const)("waits and gives up the same on what is said while the Task is %s, %s before the turn fails", async (_status, reads, change) => {
    const task = await inProgress("Put away");
    await turnEnds((await liveRunFor(task))?.id ?? "", "ok");
    await changeTask(workspace.owner, task, change);
    for (const run of await liveRuns()) await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run.id, reason: "idle", usage: NO_USAGE });

    await say(task.ref, "one more question");
    const started = await failsEachTime(() => liveRunFor(task), (runId) => (reads === "read" ? readsThenFails(runId, task.ref) : exits(runId)));
    expect(started).toEqual([15, 30, 60, 120]);
    expect(await failuresTold(task.workroom_conversation_id)).toHaveLength(2);

    // Said anew, it is a new attempt, counted from the start.
    await say(task.ref, "and now?");
    await exits((await liveRunFor(task))?.id ?? "");
    expect((await failuresTold(task.workroom_conversation_id)).at(-1)).toContain("Pier will try again in 15 s.");
  });

  it("does not do again the turn that closed its Task and then failed, nor once the Task is reopened", async () => {
    const task = await inProgress("Closes itself");
    const run = await liveRunFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "All done." });
    await exits(run?.id ?? "");
    forgetSent();
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);

    expect((await api.call(workspace.owner.token, "POST", `/api/tasks/${task.ref}/reopen`, { body: { note: "One more thing." } })).status).toBe(200);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    expect(deliveries().at(-1)?.text).not.toContain("ended before it finished");
  });

  it("counts neither a limit of the account's nor an earlier failure the agent has got past", async () => {
    await say(channel, `${mention} first`);
    await exits(await onlyLiveRunId());
    expect(await waitOfLastFailure()).toBe(15_000);
    advance(15_000);
    await orchestrator.reconcile();
    await limitReached(await onlyLiveRunId(), { resetsAt: new Date(now.getTime() + HOUR) });
    advance(HOUR);
    await orchestrator.reconcile();
    await exits(await onlyLiveRunId());
    // The second that counts.
    expect(await waitOfLastFailure()).toBe(30_000);

    advance(30_000);
    await orchestrator.reconcile();
    await turnEnds(await onlyLiveRunId(), "ok");
    await say(channel, `${mention} second`);
    await exits(await onlyLiveRunId());
    expect(await waitOfLastFailure()).toBe(15_000);
  });

  it("starts the count over when part of a long turn done again went well", async () => {
    await say(mention, "seed message");
    const run = (await liveRuns())[0];
    await turnEnds(run?.id ?? "", "ok");
    await ownerWrites(run?.targetConversationId ?? "", 450, "chat");
    await orchestrator.reconcile();
    await exits(run?.id ?? "");
    advance(15_000);
    await orchestrator.reconcile();
    await exits((await liveRuns())[0]?.id ?? "");
    advance(30_000);
    await orchestrator.reconcile();
    // As much as one turn is given of it; the rest comes in the next, which fails again.
    const part = (await liveRuns())[0]?.id ?? "";
    await turnEnds(part, "ok");
    await orchestrator.reconcile();
    await exits(part);
    expect(((await allRuns()).find((each) => each.id === part)?.retryAt?.getTime() ?? 0) - now.getTime()).toBe(15_000);
  });

  it("does not hold up the agent's other conversations, though they share its one Run outside Tasks", async () => {
    await say(mention, "in private");
    const dm = (await liveRuns())[0];
    await exits(dm?.id ?? "");
    await say(channel, `${mention} in the channel`);
    expect(await liveRuns()).toMatchObject([{ targetConversationId: workspace.channelId, status: "starting" }]);
    expect((await api.runs(workspace.owner)).body.queued).toMatchObject([{ reason: "backoff", conversation: { id: dm?.targetConversationId } }]);

    // Its time come, it is served once the turn in the channel ends.
    await turnEnds((await liveRuns())[0]?.id ?? "", "ok");
    advance(15_000);
    await orchestrator.reconcile();
    expect(await liveRuns()).toMatchObject([{ targetConversationId: dm?.targetConversationId, status: "starting" }]);
  });

  it.each(["a Task", "a thread", "a channel", "a direct conversation"] as const)("tells the owner when it gives up in %s, with what to do", async (kind) => {
    const [device] = await signedInDevices(database.db, workspace.ownerId, 1);
    const pushed: unknown[] = [];
    const transport: typeof fetch = async (_url, init) => {
      pushed.push(openRecord(Buffer.from(init?.body as Uint8Array), device!.curve, device!.auth));
      return new Response(null, { status: 201 });
    };
    let target: string = kind === "a direct conversation" ? mention : channel;
    if (kind === "a thread") target = `${channel}:${(await api.send(workspace.owner, channel, { content: "a topic", force: true })).body.message.conv_seq}`;
    if (kind === "a Task") target = (await give({ title: "Broken" })).ref;
    else await say(target, `${mention} please`);
    const conversationId = (await liveRuns())[0]?.targetConversationId ?? "";
    await api.call(workspace.owner.token, "POST", "/api/inbox/read", { body: {} });
    await failsEachTime(async () => (await liveRuns())[0]);

    const notice = (await messagesOf(database.db, conversationId)).at(-1)?.content ?? "";
    const begins = `Run failed 5 times in a row, so Pier stopped. Mention ${mention} here to try again.`;
    expect(notice.startsWith(`${begins} @${workspace.owner.handle}: fix the cause first, if it still stands (runtime_exited: `), notice).toBe(true);
    const entry = (await api.inbox(workspace.owner)).body.entries.find((each) => each.conversation.id === conversationId);
    expect(entry).toMatchObject({ needs_me: true });
    expect(JSON.stringify(entry)).toContain(begins);

    pushed.length = 0;
    await database.db.update(pushDeliveries).set({ dueAt: new Date(0) });
    while (await deliverNextPush(database.db, transport)) { /* drain */ }
    expect(JSON.stringify(pushed)).toContain(begins.slice(0, 80));

    // Doing as it says starts it again.
    await say(target, `${mention} again`);
    expect(await liveRuns()).toMatchObject([{ targetConversationId: conversationId }]);
  });

  it("says what to do, and names no owner, where no owner sees it", async () => {
    const other = await anotherAgent();
    await say(mention, "between agents", other);
    const run = (await liveRuns()).find((each) => each.agentId === workspace.agentId);
    await failsEachTime(async () => (await liveRuns()).find((each) => each.agentId === workspace.agentId));
    expect((await messagesOf(database.db, run?.targetConversationId ?? "")).at(-1)?.content).toContain(
      `Mention ${mention} here to try again. Fix the cause first, if it still stands (runtime_exited: `,
    );
  });
});
