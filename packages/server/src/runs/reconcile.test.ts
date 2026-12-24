// What a pass leaves unread, asks for in one go or does only now and then, with who is woken, when and why unchanged
// (T-1748). See orchestrator.test.ts for what a pass does.

import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { SEEN_UP_TO_SEQ_HEADER } from "@pier/shared/protocol";

import { conversations, messages, obligations, runners, runs, wakeTraces } from "../db/schema.ts";
import { insertTask, startRun } from "../db/testing.ts";
import {
  advance,
  allRuns,
  anotherAgent,
  api,
  asRunOf,
  changeTask,
  channel,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  mention,
  MINUTE,
  now,
  orchestrator,
  queued,
  ready,
  runFor,
  say,
  starts,
  stops,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";
import { runsToEnd } from "./runsToEnd.ts";

useOrchestrator();

const BACKOFF = 15_001;
const inAnHour = () => new Date(now.getTime() + HOUR);

/** A thread in the channel, where an answer settles what it answers. */
let thread: { readonly target: string; readonly id: string };
beforeEach(async () => {
  const topic = (await api.send(workspace.owner, channel, "a topic")).body.message;
  const target = `${channel}:${topic.conv_seq}`;
  thread = { target, id: (await api.send(workspace.owner, target, "Here is more on it")).body.message.conversation_id };
});

/** A live Run of the agent's in the thread that was handed nothing there. */
const runThere = (status: "idle" | "running") =>
  database.db.transaction((tx) => startRun(tx, workspace, { status, targetConversationId: thread.id, leaseExpiresAt: inAnHour() }));

/** The agent is given a message in the thread, answers it or not, and its turn then fails. */
async function failedTurn({ answered }: { readonly answered: boolean }): Promise<void> {
  await say(thread.target, `${mention} the first request`);
  const runId = (await allRuns()).at(-1)?.id ?? "";
  if (answered) {
    const seen = { [SEEN_UP_TO_SEQ_HEADER]: String(deliveries().at(-1)?.delivery_seq) };
    expect((await api.send(asRunOf(runId), thread.target, { content: "Here is what I found", force: true }, seen)).status).toBe(201);
  }
  await turnEnds(runId, "error", { reason: "it broke" });
  forgetSent();
}

/** What the Run was given: a colleague that spoke in the thread follows it, and is woken there too. */
const givenTo = (runId: string | undefined) => deliveries().filter((frame) => frame.run_id === runId);

const openRows = async () =>
  (await database.db.select().from(obligations).where(eq(obligations.debtorId, workspace.agentId))).filter((row) => row.settledAt === null);

/** The Runs whose turn in flight held the agent up, as recorded. */
const heldByTurnOf = async () =>
  (await database.db
    .select({ runId: wakeTraces.runId })
    .from(wakeTraces)
    .where(and(eq(wakeTraces.agentId, workspace.agentId), eq(wakeTraces.reason, "turn_in_flight")))).map(({ runId }) => runId);

describe("a failed turn still to be done again where the agent has a Run already", () => {
  beforeEach(() => ready());

  it("is given to the Run between turns, though nothing new was said and nothing is owed", async () => {
    await failedTurn({ answered: true });
    expect(await openRows()).toEqual([]);
    const { id } = await runThere("idle");

    advance(BACKOFF);
    await orchestrator.reconcile();
    await orchestrator.reconcile();

    expect(starts()).toEqual([]);
    expect(deliveries()).toMatchObject([{ run_id: id, text: expect.stringContaining("ended before it finished (it broke)") }]);
    expect(deliveries()[0]?.text).toContain("the first request");
  });

  it("waits for the turn in flight of a Run that was not handed it, with nothing new said, and is given to it after", async () => {
    await failedTurn({ answered: true });
    const { id } = await runThere("running");

    advance(BACKOFF);
    await orchestrator.reconcile();
    expect([starts(), deliveries()]).toEqual([[], []]);
    expect(await heldByTurnOf()).toEqual([id]);

    await turnEnds(id);
    await orchestrator.reconcile();
    expect(deliveries()).toMatchObject([{ run_id: id, text: expect.stringContaining("the first request") }]);
  });

  it.each([true, false])("comes with what was said since, in one delivery (the first request answered: %s)", async (answered) => {
    const colleague = await anotherAgent();
    await failedTurn({ answered });
    await say(thread.target, `${mention} a second request`, colleague);
    expect([starts(), deliveries()]).toEqual([[], []]);
    const { id } = await runThere("idle");

    advance(BACKOFF);
    await orchestrator.reconcile();
    await orchestrator.reconcile();

    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]).toMatchObject({ run_id: id });
    for (const part of ["ended before it finished", "the first request", "a second request"]) expect(deliveries()[0]?.text).toContain(part);
  });

  it("once handed over, is not handed over again: what an agent says waits for the turn to end, what a person says does not", async () => {
    const colleague = await anotherAgent();
    await failedTurn({ answered: false });
    advance(BACKOFF);
    await orchestrator.reconcile();
    const run = (await allRuns()).at(-1);
    expect(deliveries()).toMatchObject([{ run_id: run?.id, text: expect.stringContaining("ended before it finished") }]);
    forgetSent();

    await say(thread.target, `${mention} from a colleague`, colleague);
    expect(givenTo(run?.id)).toEqual([]);
    expect(await heldByTurnOf()).toEqual([run?.id]);

    await say(thread.target, `${mention} from a person`);
    await orchestrator.reconcile();
    expect(givenTo(run?.id)).toHaveLength(1);
    for (const part of ["from a colleague", "from a person"]) expect(givenTo(run?.id)[0]?.text).toContain(part);
    for (const part of ["ended before it finished", "the first request"]) expect(givenTo(run?.id)[0]?.text).not.toContain(part);
  });
});

describe("a Run in a turn that was handed all a person said", () => {
  beforeEach(() => ready());

  it("gets nothing for what an agent says after it, and that with a person's next words", async () => {
    const colleague = await anotherAgent();
    await say(thread.target, `${mention} the first request`);
    const [run] = await allRuns();
    forgetSent();

    await say(thread.target, `${mention} from a colleague`, colleague);
    await orchestrator.reconcile();
    expect(givenTo(run?.id)).toEqual([]);
    expect(await heldByTurnOf()).toEqual([run?.id]);

    await say(thread.target, `${mention} from a person`);
    await orchestrator.reconcile();
    expect(givenTo(run?.id)).toHaveLength(1);
    for (const part of ["from a colleague", "from a person"]) expect(givenTo(run?.id)[0]?.text).toContain(part);
    expect(givenTo(run?.id)[0]?.text).not.toContain("the first request");
  });
});

describe("a Run between turns on a machine whose slots are all taken", () => {
  beforeEach(() => ready());

  it.each([
    ["a new message", false],
    ["a failed turn to be done again", true],
  ])("waits for a slot, and says which Runs hold them, with %s", async (_what, failed) => {
    await database.db.update(runners).set({ config: { task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    const other = await anotherAgent();
    if (failed) await failedTurn({ answered: true });
    const { id } = await runThere("idle");
    await say(channel, `@${other.handle} take the slot`);
    const holder = (await allRuns()).find((run) => run.agentId === other.id);
    forgetSent();
    if (!failed) await say(thread.target, `${mention} please`);
    advance(BACKOFF);
    await orchestrator.reconcile();

    expect([starts(), deliveries(), stops()]).toEqual([[], [], []]);
    expect(await queued()).toMatchObject([{ agent_handle: workspace.agent.handle, reason: "no_slot", held_by: [holder?.id] }]);

    await turnEnds(holder?.id ?? "");
    await orchestrator.reconcile();
    expect(deliveries()).toMatchObject([{ run_id: id }]);
    expect(await queued()).toEqual([]);
  });
});

/** A Task's Run between turns, for another agent each time: an agent has one live Run in a Task, and a Task one. */
async function taskRun(
  { reassigned = false, closed = false, archived = false }: { reassigned?: boolean; closed?: boolean; archived?: boolean },
  values: Partial<typeof runs.$inferInsert> = {},
): Promise<string> {
  const agent = await anotherAgent();
  return database.db.transaction(async (tx) => {
    const task = await insertTask(tx, workspace.ownerId, {
      homeId: workspace.channelId, status: closed ? "done" : "in_progress", assigneeId: reassigned ? workspace.ownerId : agent.id,
    });
    if (archived) await tx.update(conversations).set({ archivedAt: now }).where(eq(conversations.id, task.workroomId));
    const run = { agentId: agent.id, taskId: task.id, targetConversationId: task.workroomId, status: "idle", leaseExpiresAt: inAnHour(), ...values } as const;
    return (await startRun(tx, workspace, run)).id;
  });
}
/** A Run outside Tasks, of an agent of its own. */
const runOutsideTasks = async (values: Partial<typeof runs.$inferInsert>) => {
  const agentId = (await anotherAgent()).id;
  return (await database.db.transaction((tx) => startRun(tx, workspace, { agentId, leaseExpiresAt: inAnHour(), ...values }))).id;
};

describe("the Runs a pass ends first", () => {
  it("are each ended once, for the first reason of those that hold", async () => {
    await ready();
    const past = { leaseExpiresAt: new Date(now.getTime() - 1) };
    const everything = await taskRun({ reassigned: true, closed: true, archived: true }, past);
    const notItsTask = await taskRun({ reassigned: true, closed: true, archived: true });
    const closed = await taskRun({ closed: true, archived: true });
    const archived = await taskRun({ archived: true });

    expect(await runsToEnd(database.db, now)).toEqual([
      { id: everything, reason: "lease_expired" },
      { id: notItsTask, reason: "task_reassigned" },
      { id: closed, reason: "task_closed" },
      { id: archived, reason: "channel_archived" },
    ]);

    await orchestrator.reconcile();
    await orchestrator.reconcile();
    expect(stops().map((frame) => [frame.run_id, frame.reason])).toEqual([
      [everything, "ended"],
      [notItsTask, "requested"],
      [closed, "requested"],
      [archived, "requested"],
    ]);
    const statuses = new Map((await allRuns()).map((each) => [each.id, each.status]));
    expect([everything, notItsTask, closed, archived].map((id) => statuses.get(id))).toEqual(["failed", "fenced", "stopped", "fenced"]);
    expect(await runsToEnd(database.db, now)).toEqual([]);
  });

  it("are not those at work in a closed Task of theirs, at rest elsewhere, or ended already", async () => {
    await taskRun({ closed: true }, { status: "running" });
    await taskRun({});
    await runOutsideTasks({ status: "idle" });
    await runOutsideTasks({ status: "stopped", endedAt: now, leaseExpiresAt: new Date(now.getTime() - 1) });
    // Not said until when, as for a Run just made.
    await runOutsideTasks({ status: "starting", leaseExpiresAt: null });
    expect(await runsToEnd(database.db, now)).toEqual([]);
  });

  it("are also those in a thread whose channel is archived", async () => {
    const inThread = await runOutsideTasks({ targetConversationId: thread.id });
    expect(await runsToEnd(database.db, now)).toEqual([]);
    await database.db.update(conversations).set({ archivedAt: now }).where(eq(conversations.id, workspace.channelId));
    expect(await runsToEnd(database.db, now)).toEqual([{ id: inThread, reason: "channel_archived" }]);
  });
});

describe("a question an agent was given and has not answered", () => {
  it("is looked for every 30 seconds, and asked again once two hours have gone by", async () => {
    await ready();
    const asked = await anotherAgent();
    const task = await give();
    const asker = asRunOf((await runFor(task))?.id ?? "");
    await changeTask(asker, task, { status: "in_progress" });
    await changeTask(asker, task, { status: "waiting", waiting_on: "answer", waiting_for: asked.handle, waiting_note: "Which schema?" });
    await turnEnds((await allRuns()).find((run) => run.agentId === asked.id)?.id ?? "");
    // The database's clock sets when it was given; here it goes by the test's.
    await database.db.update(obligations).set({ givenAt: now }).where(eq(obligations.debtorId, asked.id));
    const reminders = async () =>
      (await database.db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id)))
        .filter(({ content }) => content.includes("still waits for your answer"));

    advance(2 * HOUR - 10_000);
    await orchestrator.reconcile();
    expect(await reminders()).toEqual([]);
    // Due by now, and last looked for less than 30 seconds ago.
    advance(29_999);
    await orchestrator.reconcile();
    expect(await reminders()).toEqual([]);
    advance(1);
    await orchestrator.reconcile();
    expect(await reminders()).toHaveLength(1);
    advance(MINUTE);
    await orchestrator.reconcile();
    expect(await reminders()).toHaveLength(1);
  });
});
