import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RunDeliverFrame, RunStartFrame, ServerFrame, TaskDto, TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, runs, tasks, wakes } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  joinConversation,
  messagesOf,
  runsOf,
  seedWorkspace,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { createOrchestrator, DEFAULT_ORCHESTRATOR_CONFIG, type Orchestrator } from "../runs/orchestrator.ts";
import { DEFAULT_WAKE_LIMITS, fireDueWakes, fireWake, type WakeLimits } from "./wakes.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;
let sent: ServerFrame[];
let connected: boolean;
/** The conversations the orchestrator said have something new, for the pages that show them. */
let announced: string[];
let now: Date;
let dm: string;

/** The orchestrator and the API in front of it, as the server wires them: one clock, one limit on hops. */
function build(limits: Partial<WakeLimits> = {}): void {
  const wakeLimits = { ...DEFAULT_WAKE_LIMITS, ...limits };
  orchestrator = createOrchestrator({
    db: database.db,
    send: (_runnerId, frame) => {
      if (connected) sent.push(frame);
      return connected;
    },
    onConversationUpdated: (conversationId) => announced.push(conversationId),
    config: { now: () => now, wakeDepthLimit: wakeLimits.depthLimit },
  });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: (change) => {
        if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
        orchestrator.taskChanged();
      },
      wakeLimits,
      now: () => now,
    }),
  );
}

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  dm = `@${workspace.agent.handle}`;
  sent = [];
  announced = [];
  connected = true;
  now = new Date("2026-12-05T12:00:00Z");
  build();
  await ready();
});
afterEach(async () => {
  await orchestrator.stop();
});

const ready = (activeRunIds: string[] = []) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: activeRunIds });
const starts = () => sent.filter((frame): frame is RunStartFrame => frame.type === "run:start");
const deliveries = () => sent.filter((frame): frame is RunDeliverFrame => frame.type === "run:deliver");
const advance = (ms: number): void => {
  now = new Date(now.getTime() + ms);
};
const asRunOf = (runId: string) => ({ token: workspace.runnerToken, runId });
const turnEnds = (runId: string) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_end", run_id: runId, outcome: "ok", usage: NO_USAGE });
/** The text with every timestamp the database set replaced. */
const lines = async (conversationId: string) =>
  (await messagesOf(database.db, conversationId)).map((message) => `@${message.sender} (${message.kind}) ${message.content}`);
const lastLine = async (conversationId: string) => (await lines(conversationId)).at(-1);

/** Sends as the owner and lets the pass that the message asked for finish. */
async function say(target: string, text: string, as: { token: string; runId?: string } = workspace.owner): Promise<void> {
  const result = await api.send(as, target, { content: text, force: true });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  await orchestrator.reconcile();
}

/** The agent's Run for what is not a Task, woken by the owner in their direct conversation and at rest after one turn. */
async function runAtRest(): Promise<{ readonly id: string; readonly conversationId: string }> {
  await say(dm, "keep an eye on the build");
  const run = (await runsOf(database.db)).find((candidate) => candidate.taskId === null);
  if (run === undefined) throw new Error("The owner's message started no Run");
  await turnEnds(run.id);
  sent = [];
  if (run.targetConversationId === null) throw new Error("The Run has no conversation");
  return { id: run.id, conversationId: run.targetConversationId };
}

async function setWake(runId: string, inSeconds = 600, reason = "see whether the build is green"): Promise<number> {
  const set = await api.setWake(asRunOf(runId), { in_seconds: inSeconds, reason });
  expect(set.status, JSON.stringify(set.body)).toBe(201);
  return set.body.wake.number;
}

const wakeRow = async (number: number) => (await database.db.select().from(wakes).where(eq(wakes.wakeNumber, number)))[0];

describe("setting a wake", () => {
  it("leaves a line in the conversation that says who comes back, when and what for, and wakes nobody yet", async () => {
    const run = await runAtRest();
    const unreadBefore = (await api.inbox(workspace.owner)).body.entries;

    const set = await api.setWake(asRunOf(run.id), { in_seconds: 600, reason: "see whether the build is green" });

    expect(set.status).toBe(201);
    expect(set.body.wake).toEqual({
      number: expect.any(Number),
      agent_handle: workspace.agent.handle,
      conversation: { id: run.conversationId, kind: "dm", name: null, target: `@${workspace.owner.handle}` },
      due_at: "2026-12-05T12:10:00.000Z",
      reason: "see whether the build is green",
      created_at: "2026-12-05T12:00:00.000Z",
      every: null,
    });
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.agent.handle} (event) will come back here at 2026-12-05 12:10 UTC, in 10 min (wake ${set.body.wake.number}): see whether the build is green`,
    );
    // The line is there to be read, and is nobody's unread.
    expect((await api.inbox(workspace.owner)).body.entries).toEqual(unreadBefore);
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);
  });

  it("answers with the agent's other wakes still to come in the same conversation, soonest first, and only those", async () => {
    const run = await runAtRest();
    const first = await api.setWake(asRunOf(run.id), { in_seconds: 1_200, reason: "is PR #3 merged" });
    expect(first.body.others).toEqual([]);
    const sooner = await setWake(run.id, 600, "look at the build");

    // Not among them: one called off, one come due, another agent's here, and its own elsewhere.
    const other = await database.db.transaction((tx) => createActor(tx, "agent"));
    const row = { conversationId: run.conversationId, dueAt: new Date(now.getTime() + HOUR), reason: "x", wakeDepth: 1, setSeq: 0 };
    await database.db.insert(wakes).values([
      { ...row, agentId: workspace.agentId, canceledAt: now },
      { ...row, agentId: workspace.agentId, firedAt: now },
      { ...row, agentId: other.id },
      { ...row, agentId: workspace.agentId, conversationId: workspace.channelId },
    ]);

    const set = await api.setWake(asRunOf(run.id), { in_seconds: 900, reason: "the third" });

    expect(set.status).toBe(201);
    expect(set.body.others?.map((wake) => [wake.number, wake.reason])).toEqual([
      [sooner, "look at the build"],
      [first.body.wake.number, "is PR #3 merged"],
    ]);
    expect(set.body.others?.[0]).toEqual({
      number: sooner,
      agent_handle: workspace.agent.handle,
      conversation: { id: run.conversationId, kind: "dm", name: null, target: `@${workspace.owner.handle}` },
      due_at: "2026-12-05T12:10:00.000Z",
      reason: "look at the build",
      created_at: "2026-12-05T12:00:00.000Z",
      every: null,
    });
  });

  it("is for an agent to do, from inside a Run", async () => {
    const asPerson = await api.setWake(workspace.owner, { in_seconds: 60, reason: "x" });
    expect([asPerson.status, asPerson.error?.code]).toEqual([403, "FORBIDDEN"]);

    const outsideARun = await api.setWake(workspace.agent, { in_seconds: 60, reason: "x" });
    expect([outsideARun.status, outsideARun.error?.code]).toEqual([400, "INVALID_REQUEST"]);

    const run = await runAtRest();
    for (const body of [{ in_seconds: 0, reason: "x" }, { in_seconds: 60, reason: "  " }, { in_seconds: 60, reason: "x".repeat(501) }, { in_seconds: 1.5, reason: "x" }]) {
      expect((await api.setWake(asRunOf(run.id), body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await database.db.select().from(wakes)).toEqual([]);
  });

  it("is refused for longer than a wake may wait", async () => {
    const run = await runAtRest();

    expect((await api.setWake(asRunOf(run.id), { in_seconds: 24 * 3_600, reason: "x" })).status).toBe(201);
    const tooLong = await api.setWake(asRunOf(run.id), { in_seconds: 24 * 3_600 + 1, reason: "x" });

    expect([tooLong.status, tooLong.error?.code]).toEqual([409, "WAKE_REFUSED"]);
    expect(tooLong.error?.message).toBe("No wake was set. Here a wake waits 1 d at most. In an open Task's workroom it may wait 90 d.");
    const tooFar = await api.setWake(asRunOf(run.id), { due_at: "2026-12-06T12:00:01Z", reason: "x" });
    expect([tooFar.status, tooFar.error?.code]).toEqual([409, "WAKE_REFUSED"]);
  });

  it("may be set at a time with its offset from UTC, and is said back in UTC", async () => {
    const run = await runAtRest();

    const set = await api.setWake(asRunOf(run.id), { due_at: "2026-12-06T04:30+08:00", reason: "see whether the build is green" });

    expect(set.status, JSON.stringify(set.body)).toBe(201);
    expect(set.body.wake.due_at).toBe("2026-12-05T20:30:00.000Z");
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.agent.handle} (event) will come back here at 2026-12-05 20:30 UTC, in 8 h 30 min (wake ${set.body.wake.number}): see whether the build is green`,
    );
  });

  it("is refused at a time that has passed or is not one, and for two times at once", async () => {
    const run = await runAtRest();
    for (const [dueAt, said] of [
      ["2026-12-05T12:00Z", "No wake was set. 2026-12-05 12:00 UTC has passed: it is 2026-12-05 12:00 UTC now."],
      ["2026-12-05T13:00", "No wake was set. \"2026-12-05T13:00\" says no offset from UTC"],
      ["next tuesday", "No wake was set. \"next tuesday\" is not a time."],
    ] as const) {
      const refused = await api.setWake(asRunOf(run.id), { due_at: dueAt, reason: "x" });
      expect([refused.status, refused.error?.code, refused.error?.message.startsWith(said)], refused.error?.message).toEqual([400, "INVALID_REQUEST", true]);
    }
    expect((await api.setWake(asRunOf(run.id), { due_at: "2026-12-05T13:00Z", in_seconds: 60, reason: "x" })).status).toBe(400);
    expect(await database.db.select().from(wakes)).toEqual([]);
  });

  it("is refused when the agent has as many still to come as it may, until one comes due or is called off", async () => {
    build({ maxPending: 2 });
    await ready();
    const run = await runAtRest();
    const first = await setWake(run.id, 600);
    await setWake(run.id, 1_200);

    const third = await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "x" });
    expect([third.status, third.error?.code]).toEqual([409, "WAKE_REFUSED"]);
    expect(third.error?.message).toContain("You have 2 still to come");

    expect((await api.cancelWake(asRunOf(run.id), first)).status).toBe(200);
    expect((await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "x" })).status).toBe(201);
  });

  it("goes by the limit for changes to Tasks, not that for chat: refused only where the wake would be hop 16, and says what starts the count over", async () => {
    const run = await runAtRest();
    for (const wakeDepth of [3, 4, 14]) {
      await database.db.update(runs).set({ wakeDepth }).where(eq(runs.id, run.id));
      const set = await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: `once more, at hop ${wakeDepth}` });
      expect(set.status, JSON.stringify(set.body)).toBe(201);
      expect(await wakeRow(set.body.wake.number)).toMatchObject({ wakeDepth: wakeDepth + 1 });
      expect((await api.cancelWake(asRunOf(run.id), set.body.wake.number)).status).toBe(200);
    }

    await database.db.update(runs).set({ wakeDepth: 15 }).where(eq(runs.id, run.id));
    const refused = await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "and again" });

    expect([refused.status, refused.error?.code]).toEqual([409, "WAKE_REFUSED"]);
    expect(refused.error?.message).toBe(
      "No wake was set. This Run is hop 15 since a person's message, and from hop 16 on nothing agents do wakes an agent, its own wake included. " +
        "A person's message starts the count over: say where things stand, and wait for one.",
    );
  });

  it("may be set past the limit for chat: set at hop 4, it comes back at hop 5, where what the agent says still wakes no other agent", async () => {
    const other = await database.db.transaction(async (tx) => {
      const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, agent.id);
      return agent;
    });
    const run = await runAtRest();
    await database.db.update(runs).set({ targetConversationId: workspace.channelId, wakeDepth: 4 }).where(eq(runs.id, run.id));

    await setWake(run.id, 20 * 60, "check the upgrade");
    advance(20 * MINUTE);
    await orchestrator.reconcile();

    expect(deliveries()).toMatchObject([{ run_id: run.id }]);
    expect(deliveries()[0]?.text).toContain("Woken by: your own pier wake. Hops since a person's message: 5 of 4. What you say now wakes no agent;");
    expect((await runsOf(database.db)).find((candidate) => candidate.id === run.id)?.wakeDepth).toBe(5);

    const told = await api.send(asRunOf(run.id), `#${workspace.channelName}`, { content: `@${other.handle} the upgrade is done`, force: true });
    await orchestrator.reconcile();

    expect(told.status, JSON.stringify(told.body)).toBe(201);
    expect(told.body.not_woken).toMatchObject({ handles: [other.handle], hop: 6 });
    expect(await lastLine(workspace.channelId)).toMatch(new RegExp(`^@${workspace.agent.handle} \\(event\\) did not wake @${other.handle} with \\[\\d+\\]: it is hop 6 `));
    expect(starts().filter((start) => start.agent_handle === other.handle)).toEqual([]);
  });

  it("is not accepted from a Run that has ended", async () => {
    const run = await runAtRest();
    await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, run.id));

    expect((await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "x" })).error?.code).toBe("LEASE_FENCED");
  });
});

describe("a wake whose time has come", () => {
  it("wakes the agent where it set it, with its reason, once however many passes find it due", async () => {
    const run = await runAtRest();
    const number = await setWake(run.id);

    advance(10 * MINUTE - 1);
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);

    announced = [];
    advance(1);
    await orchestrator.reconcile();
    await orchestrator.reconcile();

    // The pages that show the conversation hear of the line, once: nobody sent it through the API.
    expect(announced).toEqual([run.conversationId]);
    const events = (await lines(run.conversationId)).filter((line) => line.includes("is back"));
    expect(events).toEqual([
      `@${workspace.agent.handle} (event) is back, as it said at 2026-12-05 12:00 UTC (wake ${number}): see whether the build is green`,
    ]);
    // The Run that was at rest in the conversation gets a turn for it: one hop on from the person's message.
    expect(deliveries()).toMatchObject([{ run_id: run.id, mode: "inline", text: expect.stringContaining("see whether the build is green") }]);
    expect((await runsOf(database.db))[0]).toMatchObject({ status: "running", wakeDepth: 1 });
    expect(await wakeRow(number)).toMatchObject({ firedAt: now, canceledAt: null });
    expect((await api.wakes(workspace.owner)).body.wakes).toEqual([]);
  });

  it("starts a Run when none is left, and is not the owner's unread", async () => {
    const run = await runAtRest();
    await setWake(run.id);
    await database.db.update(runs).set({ status: "stopped", endedAt: now }).where(eq(runs.id, run.id));
    const unreadBefore = (await api.inbox(workspace.owner)).body.entries;

    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect(starts()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain("is back, as it said at 2026-12-05 12:00 UTC");
    expect((await api.inbox(workspace.owner)).body.entries).toEqual(unreadBefore);
  });

  it("is not lost when its time came with no pass running, no daemon connected and no slot free", async () => {
    const run = await runAtRest();
    await setWake(run.id, 60);
    await database.db.update(runs).set({ status: "stopped", endedAt: now }).where(eq(runs.id, run.id));

    // The server was down for hours, and comes back before the daemon does.
    advance(5 * HOUR);
    connected = false;
    orchestrator.runnerDisconnected(workspace.runnerId);
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    expect((await lines(run.conversationId)).filter((line) => line.includes("is back"))).toHaveLength(1);
    expect(await runsOf(database.db)).toHaveLength(1);

    // The daemon is back, and every slot is taken: as many other agents are at work as the machine has slots.
    const busy: string[] = [];
    for (let each = 0; each < 1 + DEFAULT_ORCHESTRATOR_CONFIG.defaultTaskSlots; each += 1) {
      const other = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
      const [atWork] = await database.db
        .insert(runs)
        .values({ agentId: other.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "running" })
        .returning({ id: runs.id });
      busy.push(atWork?.id ?? "");
    }
    connected = true;
    await ready(busy);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);

    // A slot comes free.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_end", run_id: busy[0] ?? "", outcome: "ok", usage: NO_USAGE });
    await orchestrator.reconcile();

    expect(starts()).toHaveLength(1);
    expect(deliveries().at(-1)?.text).toContain("see whether the build is green");
    expect((await lines(run.conversationId)).filter((line) => line.includes("is back"))).toHaveLength(1);
  });

  it("waits for the turn in flight to end when the agent is at work there", async () => {
    await say(dm, "keep an eye on the build");
    const [run] = await runsOf(database.db);
    await setWake(run?.id ?? "", 60);
    sent = [];

    advance(MINUTE);
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);

    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();
    expect(deliveries()).toMatchObject([{ run_id: run?.id, mode: "inline", text: expect.stringContaining("is back") }]);
  });

  describe("in the workroom of a Task", () => {
    let task: TaskDto;
    let taskRun: string;

    beforeEach(async () => {
      const created = await api.createTask(workspace.owner, { title: "Ship the fix", assignee: workspace.agent.handle });
      task = created.body.task;
      await orchestrator.reconcile();
      taskRun = (await runsOf(database.db)).find((run) => run.taskId === task.id)?.id ?? "";
    });

    it("wakes the Task's own Run, also while the Task waits for a person", async () => {
      await setWake(taskRun, 600, "see whether the pull request was merged");
      expect((await api.updateTask(asRunOf(taskRun), task.ref, { status: "in_progress" })).status).toBe(200);
      const blocked = await api.updateTask(asRunOf(taskRun), task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "merge it?" });
      expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);
      await turnEnds(taskRun);
      sent = [];

      advance(10 * MINUTE);
      await orchestrator.reconcile();

      expect(deliveries()).toMatchObject([{ run_id: taskRun, mode: "inline", text: expect.stringContaining("see whether the pull request was merged") }]);
    });

    it("starts the hops over when a person did something to the Task after the wake was set", async () => {
      await turnEnds(taskRun);
      expect(await comeBack(taskRun)).toBe(1);
      expect(await comeBack(taskRun)).toBe(2);
      await setWake(taskRun, 600);

      // The person's change is handled by a turn of its own, and the wake comes due after it.
      expect((await api.updateTask(workspace.owner, task.ref, { title: "Ship the fix today" })).status).toBe(200);
      await orchestrator.reconcile();
      await turnEnds(taskRun);
      advance(10 * MINUTE);
      await orchestrator.reconcile();

      expect((await runsOf(database.db)).find((run) => run.id === taskRun)?.wakeDepth).toBe(1);
    });

    it("may be set up to 90 days ahead, and comes back once then", async () => {
      const tooFar = await api.setWake(asRunOf(taskRun), { in_seconds: 90 * 86_400 + 1, reason: "x" });
      expect([tooFar.status, tooFar.error?.message]).toEqual([409, "No wake was set. In a Task a wake waits 90 d at most."]);
      const set = await api.setWake(asRunOf(taskRun), { due_at: "2027-01-12T06:30Z", reason: "start on the brief" });
      expect(set.status, JSON.stringify(set.body)).toBe(201);
      expect(await lastLine(task.workroom_conversation_id)).toBe(
        `@${workspace.agent.handle} (event) will come back here at 2027-01-12 06:30 UTC, in 37 d 18 h (wake ${set.body.wake.number}): start on the brief`,
      );
      expect((await api.wakes(workspace.owner)).body.wakes).toMatchObject([{ number: set.body.wake.number, due_at: "2027-01-12T06:30:00.000Z" }]);
      await turnEnds(taskRun);
      sent = [];

      // So long after, the Task's Run is long gone: the wake starts a new one.
      advance(37 * 24 * HOUR + 18 * HOUR + 29 * MINUTE);
      await orchestrator.reconcile();
      expect(await wakeRow(set.body.wake.number)).toMatchObject({ firedAt: null });
      advance(MINUTE);
      await orchestrator.reconcile();
      await orchestrator.reconcile();
      expect(await wakeRow(set.body.wake.number)).toMatchObject({ firedAt: now });
      expect(await lastLine(task.workroom_conversation_id)).toContain(`is back, as it said`);
      expect(starts().filter((frame) => frame.task_ref === task.ref)).toHaveLength(1);
    });

    it("is called off when the Task is closed, which its record says, and does not come back when it is reopened", async () => {
      const number = await setWake(taskRun, 600);
      expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled" })).status).toBe(200);
      expect(await lastLine(task.workroom_conversation_id)).toBe(`@${workspace.owner.handle} (event) todo → canceled; called off @${workspace.agent.handle}'s wake ${number}`);
      expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledBy: workspace.ownerId });
      expect((await api.updateTask(workspace.owner, task.ref, { status: "todo" })).status).toBe(200);
      await orchestrator.reconcile();
      sent = [];

      advance(10 * MINUTE);
      await orchestrator.reconcile();

      expect(deliveries().filter((frame) => frame.text.includes("see whether the build is green"))).toEqual([]);
      expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledBy: workspace.ownerId });
    });

    it("does not come back to a Task found closed when it comes due, and says so there: one set before closing called wakes off", async () => {
      const number = await setWake(taskRun, 600);
      await database.db.update(tasks).set({ status: "canceled" }).where(eq(tasks.id, task.id));
      await database.db.update(runs).set({ status: "stopped" }).where(eq(runs.id, taskRun));
      sent = [];

      advance(10 * MINUTE);
      await orchestrator.reconcile();
      await orchestrator.reconcile();

      expect(await lastLine(task.workroom_conversation_id)).toBe(
        `@${workspace.agent.handle} (event) does not come back as it said (wake ${number}): the Task is closed`,
      );
      expect([starts(), deliveries()]).toEqual([[], []]);
      expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledAt: now, canceledBy: null });
    });
  });

  it("is dropped without a word when its conversation was archived, or the agent can no longer see it", async () => {
    const run = await runAtRest();
    const archived = await setWake(run.id, 60);
    // The pass the wake's line asked for is over: no pass ends the Run for its archived conversation before it moves.
    await orchestrator.reconcile();
    await database.db.update(conversations).set({ archivedAt: now }).where(eq(conversations.id, run.conversationId));

    const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    await database.db.update(runs).set({ targetConversationId: room.id }).where(eq(runs.id, run.id));
    const unseen = await setWake(run.id, 60);
    await database.db.delete(conversationMembers).where(eq(conversationMembers.conversationId, room.id));
    const before = [await lines(run.conversationId), await lines(room.id)];

    advance(MINUTE);
    await orchestrator.reconcile();

    expect([await lines(run.conversationId), await lines(room.id)]).toEqual(before);
    expect(await wakeRow(archived)).toMatchObject({ firedAt: null, canceledAt: now });
    expect(await wakeRow(unseen)).toMatchObject({ firedAt: null, canceledAt: now });
  });
});

/** Sets a wake from the Run, lets its time come, and answers with the Run's depth once it was woken by it. */
async function comeBack(runId: string): Promise<number> {
  await setWake(runId, 60);
  advance(MINUTE);
  await orchestrator.reconcile();
  const run = (await runsOf(database.db)).find((candidate) => candidate.id === runId);
  await turnEnds(runId);
  return run?.wakeDepth ?? -1;
}

describe("how often an agent comes back by itself", () => {
  it("is fifteen times after a person's message, each return setting the next; then it is refused, and a person's message starts the count over", async () => {
    const run = await runAtRest();

    const depths: number[] = [];
    for (let time = 0; time < 15; time += 1) depths.push(await comeBack(run.id));
    expect(depths).toEqual(Array.from({ length: 15 }, (_, index) => index + 1));

    const sixteenth = await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "once more" });
    expect([sixteenth.status, sixteenth.error?.code]).toEqual([409, "WAKE_REFUSED"]);
    // Nothing is left that would wake it: it rests until a person speaks.
    sent = [];
    advance(5 * MINUTE);
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);

    await say(dm, "go on");
    await turnEnds(run.id);
    expect(await comeBack(run.id)).toBe(1);
  });

  it("starts over when a person spoke in the conversation after the wake was set", async () => {
    const run = await runAtRest();
    expect(await comeBack(run.id)).toBe(1);
    expect(await comeBack(run.id)).toBe(2);
    await setWake(run.id, 600);

    // The person's message is handled by a turn of its own, and the wake comes due after it.
    await say(dm, "any news?");
    await turnEnds(run.id);
    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect((await runsOf(database.db))[0]?.wakeDepth).toBe(1);
  });

  it("does not start over when a person calls off another wake of its: only what a person says counts", async () => {
    const run = await runAtRest();
    expect(await comeBack(run.id)).toBe(1);
    expect(await comeBack(run.id)).toBe(2);
    const kept = await setWake(run.id, 600);
    const calledOff = await setWake(run.id, 1_200);

    expect((await api.cancelWake(workspace.owner, calledOff)).status).toBe(200);
    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect(await wakeRow(kept)).toMatchObject({ firedAt: expect.any(Date) });
    expect((await runsOf(database.db))[0]?.wakeDepth).toBe(3);
  });

  it("does not start over for what Pier itself posts in the agent's name, such as that a Run failed", async () => {
    const run = await runAtRest();
    expect(await comeBack(run.id)).toBe(1);
    await setWake(run.id, 600);
    // A notice as `recordFailure` posts it: an event of the agent's, stored with depth 0.
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: run.conversationId,
        senderId: workspace.agentId,
        kind: "event",
        content: "Run failed (x). Pier will try again in 15 s.",
        countsUnread: true,
        breaksFreshness: false,
      }),
    );

    advance(10 * MINUTE);
    await orchestrator.reconcile();

    expect((await runsOf(database.db))[0]?.wakeDepth).toBe(2);
  });

  it("is woken by a wake it was allowed to set, even where the limit on hops has been lowered since", async () => {
    const run = await runAtRest();
    await database.db.update(runs).set({ wakeDepth: 7 }).where(eq(runs.id, run.id));
    const number = await setWake(run.id, 60);
    expect(await wakeRow(number)).toMatchObject({ wakeDepth: 8 });

    // With two hops for chat, a wake goes to hop 8 at most: this one could not be set now.
    await orchestrator.stop();
    build({ depthLimit: 2 });
    await ready([run.id]);
    expect((await api.setWake(asRunOf(run.id), { in_seconds: 60, reason: "x" })).error?.code).toBe("WAKE_REFUSED");
    sent = [];
    advance(MINUTE);
    await orchestrator.reconcile();

    expect(deliveries()).toMatchObject([{ run_id: run.id, mode: "inline" }]);
    expect((await runsOf(database.db)).find((candidate) => candidate.id === run.id)?.wakeDepth).toBe(8);
  });
});

describe("calling a wake off", () => {
  let run: { readonly id: string; readonly conversationId: string };
  let number: number;
  let otherAgent: TestActor;

  beforeEach(async () => {
    run = await runAtRest();
    number = await setWake(run.id);
    otherAgent = await database.db.transaction(async (tx) => {
      const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, agent.id);
      return agent;
    });
  });

  it("is for a person who sees the conversation: it is recorded there, and the agent does not come back", async () => {
    const canceled = await api.cancelWake(workspace.owner, number);

    expect(canceled.status).toBe(200);
    expect(canceled.body.wake).toMatchObject({ number, agent_handle: workspace.agent.handle, reason: "see whether the build is green" });
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.owner.handle} (event) called off @${workspace.agent.handle}'s return at 2026-12-05 12:10 UTC (wake ${number})`,
    );
    expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledAt: now, canceledBy: workspace.ownerId });

    // Calling it off does not wake the agent either.
    await orchestrator.reconcile();
    advance(HOUR);
    await orchestrator.reconcile();
    expect([starts(), deliveries()]).toEqual([[], []]);
    expect((await lines(run.conversationId)).filter((line) => line.includes("is back"))).toEqual([]);
  });

  it("is for the agent itself, from any of its sessions", async () => {
    const canceled = await api.cancelWake(workspace.agent, number);

    expect(canceled.status).toBe(200);
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.agent.handle} (event) called off its return at 2026-12-05 12:10 UTC (wake ${number})`,
    );
  });

  it("is not for another agent, nor for a person who cannot see the conversation", async () => {
    // A direct conversation is seen by its two members only.
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));
    for (const caller of [otherAgent, stranger]) {
      const refused = await api.cancelWake(caller, number);
      expect([refused.status, refused.error?.code]).toEqual([404, "WAKE_NOT_FOUND"]);
    }

    // In a channel both agents see, the other agent is told whose it is.
    await database.db.update(runs).set({ targetConversationId: workspace.channelId }).where(eq(runs.id, run.id));
    const inChannel = await setWake(run.id);
    const refused = await api.cancelWake(otherAgent, inChannel);
    expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
    expect(await wakeRow(inChannel)).toMatchObject({ canceledAt: null });
    expect((await api.cancelWake(stranger, inChannel)).status).toBe(200);
  });

  it("is refused for a wake that was called off or has come due, and for one that does not exist", async () => {
    expect((await api.cancelWake(workspace.owner, number)).status).toBe(200);
    const again = await api.cancelWake(workspace.owner, number);
    expect([again.status, again.error?.message]).toEqual([409, `Wake ${number} was called off already.`]);

    const due = await setWake(run.id, 60);
    advance(MINUTE);
    await orchestrator.reconcile();
    const tooLate = await api.cancelWake(workspace.owner, due);
    expect([tooLate.status, tooLate.error?.message]).toEqual([409, `Wake ${due} has come due already: @${workspace.agent.handle} was woken by it.`]);

    for (const missing of [due + 100, "x", "0"]) {
      expect((await api.cancelWake(workspace.owner, missing)).error?.code).toBe("WAKE_NOT_FOUND");
    }
  });
});

describe("the wakes still to come", () => {
  it("are listed soonest first: to an agent its own, to a person those where the person can see", async () => {
    const run = await runAtRest();
    const later = await setWake(run.id, 1_200, "later");
    const sooner = await setWake(run.id, 300, "sooner");
    const gone = await setWake(run.id, 60, "called off");
    await api.cancelWake(workspace.owner, gone);

    const other = await database.db.transaction(async (tx) => {
      const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, agent.id);
      return agent;
    });
    const [otherRun] = await database.db
      .insert(runs)
      .values({ agentId: other.id, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, status: "idle" })
      .returning({ id: runs.id });
    const inChannel = await setWake(otherRun?.id ?? "", 600, "in the channel");
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));

    const numbers = async (caller: { token: string }, query = "") => (await api.wakes(caller, query)).body.wakes.map((wake) => wake.number);
    expect(await numbers(workspace.owner)).toEqual([sooner, inChannel, later]);
    expect(await numbers(workspace.agent)).toEqual([sooner, later]);
    expect(await numbers(other)).toEqual([inChannel]);
    expect(await numbers(stranger)).toEqual([inChannel]);
    expect(await numbers(workspace.owner, `?conversation=${encodeURIComponent(`#${workspace.channelName}`)}`)).toEqual([inChannel]);
    expect(await numbers(workspace.owner, `?conversation=${encodeURIComponent(dm)}`)).toEqual([sooner, later]);
    expect((await api.wakes(stranger, `?conversation=${run.conversationId}`)).error?.code).toBe("CONVERSATION_NOT_FOUND");
  });
});

const DAY = 24 * HOUR;
/** `now` starts at 2026-12-05 12:00 UTC: `day@13:00` comes due an hour later, and every day after. */
async function setEvery(runId: string, every = "day@13:00", reason = "post the list of pull requests to merge"): Promise<number> {
  const set = await api.setWake(asRunOf(runId), { every, reason });
  expect(set.status, JSON.stringify(set.body)).toBe(201);
  return set.body.wake.number;
}
const backLines = async (conversationId: string) => (await lines(conversationId)).filter((line) => line.includes("is back"));
/** Lets the next time come, and answers with the depth of the Run it woke; the turn is then over. */
async function nextReturn(runId: string, wait = DAY): Promise<number> {
  // The daemon reports on its Run all the while, as it would over a day.
  await database.db.update(runs).set({ leaseExpiresAt: new Date(now.getTime() + wait + HOUR) }).where(eq(runs.id, runId));
  advance(wait);
  await orchestrator.reconcile();
  const run = (await runsOf(database.db)).find((candidate) => candidate.id === runId);
  await turnEnds(runId);
  return run?.wakeDepth ?? -1;
}

describe("a wake that comes back by a rule", () => {
  it("says when it comes back and by which rule, and is listed with it", async () => {
    const run = await runAtRest();
    const set = await api.setWake(asRunOf(run.id), { every: " Day@13:00 ", reason: "post the list" });

    expect(set.status, JSON.stringify(set.body)).toBe(201);
    expect(set.body.wake).toMatchObject({ due_at: "2026-12-05T13:00:00.000Z", every: "day@13:00" });
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.agent.handle} (event) will come back here every day at 13:00 UTC, first at 2026-12-05 13:00 UTC (wake ${set.body.wake.number}): post the list`,
    );
    expect((await api.wakes(workspace.owner)).body.wakes).toMatchObject([{ number: set.body.wake.number, every: "day@13:00" }]);
  });

  it("is refused for a rule that is not one, and for a time and a rule together", async () => {
    const run = await runAtRest();
    const bad = await api.setWake(asRunOf(run.id), { every: "daily@08:30", reason: "x" });
    expect([bad.status, bad.error?.code, bad.error?.message]).toEqual([400, "INVALID_REQUEST", expect.stringContaining('"daily" is not a day')]);
    const often = await api.setWake(asRunOf(run.id), { every: "30m", reason: "x" });
    expect([often.status, often.error?.message]).toEqual([400, expect.stringContaining("every 1 h at the most often")]);
    const both = await api.setWake(asRunOf(run.id), { in_seconds: 60, every: "6h", reason: "x" });
    expect(both.status).toBe(400);
    const neither = await api.setWake(asRunOf(run.id), { reason: "x" });
    expect(neither.status).toBe(400);
    expect((await api.wakes(workspace.owner)).body.wakes).toEqual([]);
  });

  it("wakes the agent each time the rule names, under the same number, until it is called off", async () => {
    const run = await runAtRest();
    const number = await setEvery(run.id);

    await nextReturn(run.id, HOUR);
    expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledAt: null, dueAt: new Date("2026-12-06T13:00:00Z") });
    // The delivery lists it still to come, with its next time.
    expect(deliveries().at(-1)?.text).toContain(`wake ${number} at 2026-12-06 13:00 UTC, then every day at 13:00 UTC`);

    await nextReturn(run.id);
    expect(await backLines(run.conversationId)).toEqual([
      `@${workspace.agent.handle} (event) is back, as it comes every day at 13:00 UTC (wake ${number}): post the list of pull requests to merge`,
      `@${workspace.agent.handle} (event) is back, as it comes every day at 13:00 UTC (wake ${number}): post the list of pull requests to merge`,
    ]);
    expect(deliveries()).toHaveLength(2);

    // Read, each return names its wake (T-629), so a list can fold them; what set it and what called it off do not.
    const read = await api.read(workspace.owner, run.conversationId);
    expect(read.body.messages.filter((message) => message.content.includes("is back")).map((message) => message.wake_return)).toEqual([number, number]);
    expect(read.body.messages.filter((message) => !message.content.includes("is back")).map((message) => message.wake_return)).not.toContain(number);

    expect((await api.cancelWake(workspace.owner, number)).status).toBe(200);
    expect(await lastLine(run.conversationId)).toBe(
      `@${workspace.owner.handle} (event) called off @${workspace.agent.handle}'s return every day at 13:00 UTC (wake ${number})`,
    );
    await nextReturn(run.id);
    expect(await backLines(run.conversationId)).toHaveLength(2);
    expect(deliveries()).toHaveLength(2);
  });

  it("comes back at the hop it was set at, every time: set straight after a person's message, hop 1", async () => {
    const run = await runAtRest();
    await setEvery(run.id);
    expect([await nextReturn(run.id, HOUR), await nextReturn(run.id), await nextReturn(run.id)]).toEqual([1, 1, 1]);
  });

  it("comes back at the hop it was set at, every time: set at hop 4, past the limit for chat, hop 5", async () => {
    const run = await runAtRest();
    await database.db.update(runs).set({ wakeDepth: 4 }).where(eq(runs.id, run.id));
    await setEvery(run.id, "1h", "look at the queue");
    expect([await nextReturn(run.id, HOUR), await nextReturn(run.id, HOUR)]).toEqual([5, 5]);
  });

  it("comes back at the hop it was set at, every time: set at hop 3, hop 4, until a person speaks there", async () => {
    const run = await runAtRest();
    expect([await comeBack(run.id), await comeBack(run.id), await comeBack(run.id)]).toEqual([1, 2, 3]);
    // Set three minutes on: due at 13:00 still.
    await setEvery(run.id);
    expect([await nextReturn(run.id, HOUR - 3 * MINUTE), await nextReturn(run.id)]).toEqual([4, 4]);

    await say(dm, "thanks, carry on");
    await turnEnds(run.id);
    expect([await nextReturn(run.id), await nextReturn(run.id)]).toEqual([1, 1]);
  });

  it("is posted once for each time that comes due, however many passes find it", async () => {
    const run = await runAtRest();
    const number = await setEvery(run.id);
    advance(HOUR);

    const posted = await Promise.all([fireDueWakes(database.db, now), fireDueWakes(database.db, now)]);

    expect(posted.flat()).toEqual([run.conversationId]);
    expect(await backLines(run.conversationId)).toHaveLength(1);
    expect(await wakeRow(number)).toMatchObject({ dueAt: new Date("2026-12-06T13:00:00Z") });
  });

  it("is not posted again by a pass that found it due before another pass moved it on", async () => {
    const run = await runAtRest();
    const number = await setEvery(run.id);
    const id = (await wakeRow(number))?.id ?? "";
    advance(HOUR);
    await orchestrator.reconcile();
    // The agent was given that return: only the time it is due keeps a late pass from posting it again.
    await turnEnds(run.id);

    expect(await database.db.transaction((tx) => fireWake(tx, id, now))).toBeUndefined();
    expect(await backLines(run.conversationId)).toHaveLength(1);
  });

  it("comes back once for the times that came while it could not be given to the agent", async () => {
    const run = await runAtRest();
    const number = await setEvery(run.id);
    await database.db.update(runs).set({ status: "stopped", endedAt: now }).where(eq(runs.id, run.id));
    connected = false;
    orchestrator.runnerDisconnected(workspace.runnerId);

    // Three days with the daemon away: the first time is posted, the next two only move it on.
    advance(HOUR);
    await orchestrator.reconcile();
    advance(DAY);
    announced = [];
    await orchestrator.reconcile();
    // The pages that show when it comes back next hear that it moved on.
    expect(announced).toEqual([run.conversationId]);
    advance(DAY);
    await orchestrator.reconcile();
    expect(await backLines(run.conversationId)).toHaveLength(1);
    expect(await wakeRow(number)).toMatchObject({ canceledAt: null, dueAt: new Date("2026-12-08T13:00:00Z") });

    connected = true;
    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    const [back] = await runsOf(database.db).then((all) => all.filter((candidate) => candidate.status !== "stopped"));
    await turnEnds(back?.id ?? "");

    // Given to the agent now: the next time is posted again.
    advance(DAY);
    await orchestrator.reconcile();
    expect(await backLines(run.conversationId)).toHaveLength(2);
  });

  it("ends when the Task whose workroom it is was closed, and says so there", async () => {
    const created = await api.createTask(workspace.owner, { title: "Watch the nightly build", assignee: workspace.agent.handle });
    await orchestrator.reconcile();
    const taskRun = (await runsOf(database.db)).find((candidate) => candidate.taskId === created.body.task.id)?.id ?? "";
    const number = await setEvery(taskRun, "6h", "look at the nightly build");
    await turnEnds(taskRun);
    expect(await nextReturn(taskRun, 6 * HOUR)).toBe(1);

    expect((await api.updateTask(workspace.owner, created.body.task.ref, { status: "canceled" })).status).toBe(200);
    expect(await lastLine(created.body.task.workroom_conversation_id)).toContain(`canceled; called off @${workspace.agent.handle}'s wake ${number}`);
    await orchestrator.reconcile();
    sent = [];
    advance(6 * HOUR);
    await orchestrator.reconcile();

    expect(deliveries()).toEqual([]);
    expect(await wakeRow(number)).toMatchObject({ firedAt: null, canceledBy: workspace.ownerId });
  });
});
