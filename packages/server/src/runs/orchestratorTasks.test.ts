// Runs for Tasks, the session they continue and the workspace they are given. See orchestrator.test.ts.

import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FRESH_SESSION_FEATURE, RUN_ID_HEADER, SEEN_UP_TO_SEQ_HEADER, type TaskDto } from "@pier/shared/protocol";

import { obligations, runners, runs, wakes } from "../db/schema.ts";
import { createActor, createConversation, messagesOf, seedWorkspace } from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import {
  advance,
  agentHandle,
  ago,
  allRuns,
  announced,
  tasksAnnounced,
  anotherAgent,
  api,
  asRunOf,
  build,
  changeTask,
  channel,
  database,
  deliveries,
  forgetAnnounced,
  forgetSent,
  give,
  HOUR,
  mention,
  MINUTE,
  NO_USAGE,
  notices,
  now,
  orchestrator,
  pause,
  ready,
  runFor,
  runsFor,
  say,
  sent,
  starts,
  stops,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";
import * as wake from "./wake.ts";

useOrchestrator();

/** The text with every timestamp replaced, since the database sets them. */
const timeless = (text: string | undefined) => text?.replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "<time>");

describe("a Task an agent has", () => {
  beforeEach(() => ready());

  it("gets a Run of its own for it, in the Task's workroom, and is shown how the Task stands", async () => {
    const asked = (await api.send(workspace.owner, channel, "the build is red again")).body.message;
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);

    const task = await give({ from_message: { target: channel, seq: asked.conv_seq } });

    const [run] = await allRuns();
    expect(run).toMatchObject({
      agentId: workspace.agentId,
      taskId: task.id,
      targetConversationId: task.workroom_conversation_id,
      status: "starting",
      wakeDepth: 0,
      pendingDeliveries: { [task.workroom_conversation_id]: { delivered: 1, read: { from: 0, to: 1 } } },
    });
    const [delivery] = deliveries();
    // Nothing about the channel's unread message: that is for the agent's other Run, should it be needed there.
    expect(timeless(delivery?.text)).toBe(
      [
        `<pier-task ref="${task.ref}" status="todo" assignee="@${agentHandle()}" home="${channel}">`,
        "Title:",
        "  │ Fix the flaky test",
        `From message [1] in ${channel} by @${workspace.owner.handle}:`,
        "  │ the build is red again",
        "</pier-task>",
        "",
        "Woken by: your Task. Hops since a person's message: 0 of 4.",
        "",
        `<pier-messages conversation="${task.ref}">`,
        `[1] @${workspace.owner.handle} (event)  <time>`,
        `  │ Created this Task for @${agentHandle()}: Fix the flaky test`,
        "</pier-messages>",
      ].join("\n"),
    );
    expect(delivery?.seen).toEqual([
      {
        conversation_id: task.workroom_conversation_id,
        target: task.ref,
        read_seq: 0,
        messages: [{ id: expect.any(String), conv_seq: 1 }],
        continuous: { from_seq: 0, up_to_seq: 1 },
      },
      { conversation_id: workspace.channelId, target: channel, read_seq: 0, messages: [{ id: asked.id, conv_seq: 1 }] },
    ]);
  });

  it("is worked on beside whatever else the agent is doing, and each Run is given only its own", async () => {
    await say(channel, `${mention} a question`);
    advance(1_000);
    const task = await give();
    advance(1_000);
    const second = await give({ title: "Another" });

    const live = await allRuns();
    expect(live.map((run) => [run.taskId, run.targetConversationId])).toEqual([
      [null, workspace.channelId],
      [task.id, task.workroom_conversation_id],
      [second.id, second.workroom_conversation_id],
    ]);

    forgetSent();
    await say(task.ref, "start with the logs");
    // To the Task's Run in full, though it is at work: a person said it. No notice to the other two.
    expect(deliveries()).toMatchObject([{ run_id: live[1]?.id, mode: "inline", text: expect.stringContaining("start with the logs") }]);
  });

  it("is left alone while the Task is not its to work on: in the backlog, or held up by another", async () => {
    const later = await give({ backlog: true });
    const first = await give({ title: "First", assignee: undefined });
    const heldUp = await give({ title: "Second", depends_on: [first.ref] });
    expect(await allRuns()).toEqual([]);

    await changeTask(workspace.owner, later, { status: "todo" });
    expect((await runsFor(later)).length).toBe(1);

    await changeTask(workspace.owner, first, { status: "in_progress" });
    expect(await runsFor(heldUp)).toEqual([]);
    forgetSent();
    await changeTask(workspace.owner, first, { status: "done" });

    expect((await runsFor(heldUp)).length).toBe(1);
    expect(deliveries()[0]?.text).toContain(`  │ ${first.ref}, which this needed first, is done. Nothing holds this up now.`);
    expect(deliveries()[0]?.text).toContain(`Needs first: ${first.ref} (done)`);
  });

  it("is left alone when what its Task in the backlog needed is done, and hears of it once the Task is moved to todo (T-1551)", async () => {
    const first = await give({ title: "First", assignee: undefined });
    const later = await give({ title: "Later", backlog: true, depends_on: [first.ref] });
    await changeTask(workspace.owner, first, { status: "in_progress" });
    await changeTask(workspace.owner, first, { status: "done" });
    expect(await allRuns()).toEqual([]);

    await changeTask(workspace.owner, later, { status: "todo" });
    expect((await runsFor(later)).length).toBe(1);
    expect(deliveries()[0]?.text).toContain(`${first.ref}, which this needed first, is done. This is still in the backlog: it is not picked up until it is moved to todo.`);
  });

  it("is told that nothing holds its Task up any more, even when it has seen all else that happened to it", async () => {
    const first = await give({ title: "First", assignee: undefined });
    const heldUp = await give({ title: "Second", depends_on: [first.ref] });
    // Spoken to, it has a Run for the Task already, and that Run has been given all there was.
    await say(heldUp.ref, "this one is yours once the first is in");
    const run = await runFor(heldUp);
    await turnEnds(run?.id ?? "");
    await changeTask(workspace.owner, first, { status: "in_progress" });
    forgetSent();

    await changeTask(workspace.owner, first, { status: "done" });

    expect(deliveries()).toMatchObject([
      { run_id: run?.id, text: expect.stringContaining(`${first.ref}, which this needed first, is done. Nothing holds this up now.`) },
    ]);
  });

  it("hears in the Task's Run what was said there while it could not work on it", async () => {
    const task = await give({ backlog: true });
    await say(task.ref, "before you start: the logs are in /var/log");

    // Spoken to, it is woken even now, and what happened to the Task before comes with it.
    const [delivery] = deliveries();
    expect(delivery?.text).toContain(`<pier-task ref="${task.ref}" status="backlog"`);
    expect(delivery?.text).toContain("Created this Task for");
    expect(delivery?.text).toContain("the logs are in /var/log");
  });

  it("is not woken by what the Task's own Run does to it, and is by what it does to it from elsewhere", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();
    expect(deliveries()).toHaveLength(1);

    // In another conversation the agent makes itself a second Task, and puts the first one back:
    // each Task's own Run has to hear of it.
    await say(channel, `${mention} split it up`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null);
    forgetSent();
    const own = await give({ title: "The other half" }, asRunOf(elsewhere?.id ?? ""));
    await changeTask(asRunOf(elsewhere?.id ?? ""), task, { title: "The first half" });

    expect(starts().map((frame) => frame.run_id)).toEqual([(await runFor(own))?.id]);
    expect(deliveries().map((frame) => [frame.run_id, frame.text.includes("renamed to: The first half")])).toEqual([
      [(await runFor(own))?.id, false],
      [run?.id, true],
    ]);
  });

  it("starts the Task's Run with the brief it made the Task with from elsewhere, and tells the Run that made it nothing", async () => {
    await say(channel, `${mention} hand this to a Task`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null);
    forgetSent();

    const task = await give({ brief: "Start in src/clock.ts; the owner wants it on a branch." }, asRunOf(elsewhere?.id ?? ""));

    const run = await runFor(task);
    expect(starts().map((frame) => frame.run_id)).toEqual([run?.id]);
    expect(deliveries().map((frame) => frame.run_id)).toEqual([run?.id]);
    expect(deliveries()[0]?.text).toContain("  │ Start in src/clock.ts; the owner wants it on a branch.");
  });

  it("is woken in the Task's own Run when it reopens the Task from elsewhere, with what it asked", async () => {
    const task = await give();
    const first = await runFor(task);
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(first?.id ?? ""), task, { status: "done", result: "Fixed." });
    await turnEnds(first?.id ?? "");
    await say(channel, `${mention} the review found a race`);
    const elsewhere = (await allRuns()).find((candidate) => candidate.taskId === null && ["starting", "running", "idle"].includes(candidate.status));
    forgetSent();

    const reopened = await api.call(workspace.runnerToken, "POST", `/api/tasks/${task.ref}/reopen`, {
      body: { note: "Fix the race in the retry, on the same branch." },
      headers: { [RUN_ID_HEADER]: elsewhere?.id ?? "" },
    });
    expect(reopened.status).toBe(200);
    await orchestrator.reconcile();

    // The Task's live Run, resting or started anew, and nobody else. Not "the latest": the test's clock stands still.
    const live = (await runsFor(task)).filter((candidate) => ["starting", "running", "idle"].includes(candidate.status));
    expect(live).toHaveLength(1);
    expect(deliveries().map((frame) => frame.run_id)).toEqual([live[0]?.id]);
    expect(deliveries()[0]?.text).toContain("  │ Fix the race in the retry, on the same branch.");
  });

  it("hears at work of what is new in the workroom of a Task it only follows, as it would of a thread", async () => {
    const task = await give({ assignee: undefined });
    await say(task.ref, `${mention} keep an eye on this`);
    await turnEnds((await allRuns())[0]?.id ?? "");
    await say(channel, `${mention} and now this`);
    forgetSent();

    await say(task.ref, "an update for whoever follows");

    expect(notices()).toMatchObject([{ urgent: false, text: expect.stringContaining(`in ${task.ref}: pier read '${task.ref}' --unread`) }]);
  });

  it("is not woken for bookkeeping: a change of labels alone", async () => {
    const task = await give();
    await turnEnds((await runFor(task))?.id ?? "");
    forgetSent();

    await changeTask(workspace.owner, task, { labels: { area: "ci" } });
    expect(deliveries()).toEqual([]);

    await changeTask(workspace.owner, task, { labels: { area: "infra" }, title: "Fix the flaky clock test" });
    expect(deliveries()).toHaveLength(1);
  });

  it("gets a person's answer as the next turn of the Run that asked", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "waiting", waiting_on: "approval", waiting_note: "Force-push?" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    forgetSent();

    await say(task.ref, "No. Open a PR instead.");

    expect(starts()).toEqual([]);
    expect(deliveries()).toMatchObject([{ run_id: run?.id, mode: "inline", text: expect.stringContaining("Open a PR instead") }]);
    // A turn in the same session: the Task is not shown again.
    expect(deliveries()[0]?.text).not.toContain("<pier-task");
    expect((await runFor(task))?.status).toBe("running");
  });

  it("loses its Run the moment the Task goes to someone else, and theirs starts", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    forgetSent();
    forgetAnnounced();
    advance(1_000);

    await changeTask(workspace.owner, task, { assignee: other.handle });

    const [old, next] = await runsFor(task);
    expect([old?.id, old?.status, old?.endedAt]).toEqual([run?.id, "fenced", expect.any(Date)]);
    expect(next).toMatchObject({ agentId: other.id, status: "starting" });
    expect(stops()).toEqual([{ type: "run:stop", run_id: run?.id, reason: "ended" }]);
    expect(announced.filter((entry) => entry === "runs").length).toBeGreaterThanOrEqual(2);
    // Whatever the old Run still tries is refused.
    expect((await api.updateTask(asRunOf(run?.id ?? ""), task.ref, { status: "done" })).error?.code).toBe("LEASE_FENCED");
    expect((await api.send(asRunOf(run?.id ?? ""), task.ref, { content: "almost done", force: true })).error?.code).toBe("LEASE_FENCED");
  });

  it.each([
    { status: "todo", owes: "nothing any more" },
    { status: "in_progress", owes: "nothing any more" },
    { status: "in_progress", owes: "what woke it" },
  ])("given to another agent by its own Run, $status and with that Run owing $owes, wakes the other once, with what was said before (T-1770)", async ({ status, owes }) => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    const own = asRunOf(run?.id ?? "");
    if (status === "in_progress") await changeTask(own, task, { status });
    // Said having seen all there is, as a session does, the note answers what woke the Run: nothing is left to hand on.
    const last = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1)?.seq ?? 0;
    const seen = owes === "nothing any more" ? last : 0;
    const note = await api.send(own, task.ref, { content: "The fixture is the cause: start in src/clock.ts.", force: true }, { [SEEN_UP_TO_SEQ_HEADER]: String(seen) });
    expect(note.status).toBe(201);
    const owed = await database.db.select().from(obligations).where(and(eq(obligations.debtorId, workspace.agentId), isNull(obligations.settledAt)));
    expect(owed.length > 0).toBe(owes === "what woke it");
    forgetSent();
    advance(1_000);

    await changeTask(own, task, { assignee: other.handle });
    await orchestrator.reconcile();

    const [old, next, ...more] = await runsFor(task);
    expect(more).toEqual([]);
    expect([old?.id, old?.status]).toEqual([run?.id, "fenced"]);
    expect(next).toMatchObject({ agentId: other.id, status: "starting" });
    expect(deliveries().map((frame) => frame.run_id)).toEqual([next?.id]);
    expect(deliveries()[0]?.text).toContain("  │ The fixture is the cause: start in src/clock.ts.");
    expect(deliveries()[0]?.text).toContain(`  │ gave it to @${other.handle}`);
  });

  it("loses its Run when someone else closes the Task or puts it away, and keeps it when the Task stays its to work on", async () => {
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const [closed, putAway, onHold] = [await give(), await give({ title: "Two" }), await give({ title: "Three" })];
    const [goOn, startOver] = [await give({ title: "Four" }), await give({ title: "Five" })];
    for (const started of [onHold, startOver]) {
      await changeTask(asRunOf((await runFor(started))?.id ?? ""), started, { status: "in_progress" });
    }
    forgetSent();

    await changeTask(workspace.owner, closed, { status: "canceled" });
    await changeTask(workspace.owner, putAway, { status: "backlog" });
    await changeTask(workspace.owner, onHold, { status: "waiting", waiting_on: "external" });
    await changeTask(workspace.owner, goOn, { status: "in_progress" });
    await changeTask(workspace.owner, startOver, { status: "todo" });

    const statuses = [];
    for (const task of [closed, putAway, onHold, goOn, startOver]) statuses.push((await runsFor(task)).map((run) => run.status));
    expect(statuses).toEqual([["fenced"], ["fenced"], ["fenced"], ["starting"], ["starting"]]);
    expect(stops().map((frame) => frame.run_id)).toEqual([
      (await runFor(closed))?.id,
      (await runFor(putAway))?.id,
      (await runFor(onHold))?.id,
    ]);
    // What the person did reaches the turn in flight of the Runs that go on.
    expect(deliveries().map((frame) => frame.run_id)).toEqual([(await runFor(goOn))?.id, (await runFor(startOver))?.id]);
  });

  it("finishes the turn in which its own Run closes the Task; the Run ends once it rests", async () => {
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "It was the clock." });
    expect((await runFor(task))?.status).toBe("starting");
    expect((await api.send(asRunOf(run?.id ?? ""), task.ref, { content: "Closed. Details above.", force: true })).status).toBe(201);
    forgetSent();

    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();

    expect((await runFor(task))?.status).toBe("stopped");
    expect(stops()).toEqual([{ type: "run:stop", run_id: run?.id, reason: "requested" }]);
  });

  it("never has a Run for a Task that is another's: one started as the Task changed hands is ended by the next pass", async () => {
    const task = await give({ assignee: undefined });
    await database.db.insert(runs).values({
      agentId: workspace.agentId,
      taskId: task.id,
      targetConversationId: task.workroom_conversation_id,
      runnerId: workspace.runnerId,
      status: "running",
      leaseExpiresAt: new Date(now.getTime() + MINUTE),
    });

    await orchestrator.reconcile();

    expect((await runFor(task))?.status).toBe("fenced");
    expect(stops()).toMatchObject([{ run_id: (await runFor(task))?.id }]);
  });

  it("takes a slot for Tasks, of which the last one on the machine is never theirs", async () => {
    // The default: four Runs for Tasks at work, and one more Run for anything else.
    const tasks = [];
    for (const title of ["One", "Two", "Three", "Four", "Five"]) tasks.push(await give({ title }));
    const [one, , , , five] = tasks;
    const started = [];
    for (const task of tasks) started.push((await runsFor(task)).length);
    expect(started).toEqual([1, 1, 1, 1, 0]);

    await say(channel, `${mention} are you there?`);
    expect((await allRuns()).filter((run) => run.taskId === null)).toHaveLength(1);
    expect(await runsFor(five!)).toEqual([]);

    // A Run between turns holds no slot.
    await turnEnds((await runFor(one!))?.id ?? "");
    await orchestrator.reconcile();
    expect((await runsFor(five!)).length).toBe(1);
  });

  it("shows on a Task, and in the Runs, that it waits for a slot for Tasks, and which Runs hold them (T-11)", async () => {
    await database.db.update(runners).set({ config: { task_slots: 1 } }).where(eq(runners.id, workspace.runnerId));
    const first = await give({ title: "One" });
    const second = await give({ title: "Two" });
    const holder = await runFor(first);

    expect((await api.task(workspace.owner, second.ref)).body.task).toMatchObject({
      active_run: null,
      queued_wake: { agent_handle: agentHandle(), reason: "no_task_slot", until: null },
    });
    expect((await api.task(workspace.owner, first.ref)).body.task).toMatchObject({ queued_wake: null });
    expect((await api.runs(workspace.owner)).body.queued).toMatchObject([
      {
        runner_id: workspace.runnerId,
        runtime: "claude",
        for_task: true,
        conversation: { target: second.ref },
        reason: "no_task_slot",
        held_by: [holder?.id],
      },
    ]);

    await turnEnds(holder?.id ?? "");
    await orchestrator.reconcile();
    expect((await api.task(workspace.owner, second.ref)).body.task.queued_wake).toBeNull();
  });

  it("adjusts task_slots live across runtimes without interrupting turns in flight, and redacts hidden conversations on /api/runs (T-76)", async () => {
    const codexAgent = await anotherAgent("codex");
    const secret = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "secret" }, [workspace.ownerId, workspace.agentId, codexAgent.id]),
    );
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { handle: "outsider", role: "member" }));

    // Lowering to 1 while 2 Claude Task Runs are already in flight keeps both running and queues a 3rd.
    const t1 = await give({ title: "Claude 1", home: "#secret" });
    const t2 = await give({ title: "Claude 2" });
    const r1 = await runFor(t1);
    const r2 = await runFor(t2);
    expect([r1?.status, r2?.status]).toEqual(["starting", "starting"]);

    const lowered = await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 1 } });
    expect(lowered.status).toBe(200);
    // Wait for the background pass triggered by onRunnerChanged.
    await orchestrator.reconcile();
    expect(stops()).toEqual([]);

    const t3 = await give({ title: "Claude 3", home: "#secret" });
    expect(await runsFor(t3)).toEqual([]);

    // Codex on the same computer counts its own 1 Task slot + 1 non-Task slot independently.
    const codexTask = await give({ title: "Codex 1", assignee: codexAgent.handle });
    const codexRun = await runFor(codexTask);
    expect(codexRun?.status).toBe("starting");

    // An outsider who cannot see #secret sees runner_id, runtime, and for_task without any conversation or Task leak.
    const outsiderRuns = (await api.runs(outsider)).body;
    const hiddenRun = outsiderRuns.runs.find((run) => run.id === r1?.id);
    expect(hiddenRun).toMatchObject({
      runner_id: workspace.runnerId,
      runtime: "claude",
      for_task: true,
      conversation: null,
    });
    const visibleRun = outsiderRuns.runs.find((run) => run.id === r2?.id);
    expect(visibleRun).toMatchObject({
      runner_id: workspace.runnerId,
      runtime: "claude",
      for_task: true,
      conversation: { target: t2.ref },
    });
    expect(outsiderRuns.queued).toMatchObject([
      {
        agent_handle: workspace.agent.handle,
        runner_id: workspace.runnerId,
        runtime: "claude",
        for_task: true,
        conversation: null,
        // 2 Task Runs are still in flight under a lowered cap of 1 (total 2), so even total slots are full until one finishes.
        reason: "no_slot",
      },
    ]);
    expect(secret.id).toBeTruthy();

    // Setting task_slots to 0 keeps turns in flight, refuses new Tasks (with no_task_slot once the 1 total slot is free),
    // and still lets each runtime take 1 non-Task turn.
    await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 0 } });
    expect((await runFor(codexTask))?.status).toBe("starting");
    await turnEnds(r1?.id ?? "");
    await turnEnds(r2?.id ?? "");
    await turnEnds(codexRun?.id ?? "");
    await orchestrator.reconcile();
    expect(await runsFor(t3)).toEqual([]);
    expect((await api.runs(outsider)).body.queued).toMatchObject([
      { agent_handle: workspace.agent.handle, for_task: true, conversation: null, reason: "no_task_slot" },
    ]);

    await say(channel, `${mention} @${codexAgent.handle} quick question`);
    const liveAfterZero = (await api.runs(workspace.owner)).body.runs.filter((run) => run.status !== "idle");
    expect(liveAfterZero.map((run) => [run.runtime, run.agent_handle, run.for_task]).toSorted()).toEqual([
      ["claude", workspace.agent.handle, false],
      ["codex", codexAgent.handle, false],
    ]);

    // Raising task_slots triggers an immediate pass that starts the queued Task without waiting for the 5 s timer.
    await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 2 } });
    await vi.waitFor(async () => expect((await runsFor(t3)).length).toBe(1));
  });

  it("takes its slot from what is left for Tasks also when several start in one pass", async () => {
    orchestrator.runnerDisconnected(workspace.runnerId);
    const waiting = [];
    for (const title of ["One", "Two", "Three", "Four", "Five"]) waiting.push(await give({ title }));
    expect(await allRuns()).toEqual([]);

    await ready();
    await orchestrator.reconcile();

    const started = [];
    for (const task of waiting) started.push((await runsFor(task)).length);
    expect(started).toEqual([1, 1, 1, 1, 0]);
  });

  it("continues the Task's own session, and only as the Task's Run: spoken to there without having the Task, it starts afresh", async () => {
    const other = await anotherAgent();
    const task = await give();
    const run = await runFor(task);
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    await turnEnds(run?.id ?? "", "ok", { session: "task-session" });
    advance(MINUTE);
    await changeTask(workspace.owner, task, { assignee: other.handle });
    forgetSent();
    advance(MINUTE);

    // The Task is another's now. Named in its workroom, the agent is there like anyone, in a session that is not the Task's.
    await say(task.ref, `${mention} what had you found?`);
    const asGuest = (await allRuns()).find((candidate) => candidate.agentId === workspace.agentId && candidate.endedAt === null);
    expect([asGuest?.taskId, starts().find((frame) => frame.run_id === asGuest?.id)?.resume]).toEqual([null, undefined]);
    await turnEnds(asGuest?.id ?? "", "ok", { session: "guest-session" });
    advance(MINUTE);

    // Given the Task back, it goes on where it had left off with the Task, not where it was a guest.
    forgetSent();
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    const again = await runFor(task);
    expect([again?.agentId, starts().find((frame) => frame.run_id === again?.id)?.resume]).toEqual([workspace.agentId, "task-session"]);
  });

  it("is woken by an agent's doing only within the limit on agents waking agents, four times as far as chat", async () => {
    await orchestrator.stop();
    build({ wakeDepthLimit: 2 });
    await ready();
    // Slots enough that none of what follows waits for one.
    await database.db.update(runners).set({ config: { task_slots: 5 } }).where(eq(runners.id, workspace.runnerId));
    const other = await anotherAgent();
    await say(channel, `${mention} hand this out`);
    const [first] = await allRuns();

    // One hop from the person's message: the other agent is woken, in a Run one hop in.
    const handedOn = await give({ title: "One hop", assignee: other.handle }, asRunOf(first?.id ?? ""));
    const second = await runFor(handedOn);
    expect(second).toMatchObject({ agentId: other.id, wakeDepth: 1 });

    // Two hops, where chat wakes nobody: what happens to a Task still does, up to four times the limit.
    const twoHops = await give({ title: "Two hops" }, asRunOf(second?.id ?? ""));
    expect(await runFor(twoHops)).toMatchObject({ wakeDepth: 2 });

    // Eight hops: recorded, and nobody is woken for it.
    await database.db.update(runs).set({ wakeDepth: 7 }).where(eq(runs.id, second?.id ?? ""));
    const tooDeep = await give({ title: "Eight hops" }, asRunOf(second?.id ?? ""));
    expect(await runsFor(tooDeep)).toEqual([]);
    // A person's word starts over.
    await say(tooDeep.ref, "go ahead");
    expect(await runFor(tooDeep)).toMatchObject({ agentId: workspace.agentId, wakeDepth: 0 });

    // The same for a change to a Task as for its making. The other agent has seen all that happened to this
    // Task so far; a change eight hops in does not bring it back, and one a single hop in does.
    const watched = await give({ title: "Watched", assignee: other.handle });
    const watching = await runFor(watched);
    await turnEnds(watching?.id ?? "");
    forgetSent();
    await changeTask(asRunOf(second?.id ?? ""), watched, { title: "Renamed eight hops in" });
    expect(deliveries()).toEqual([]);
    await changeTask(asRunOf(first?.id ?? ""), watched, { title: "Renamed one hop in" });
    expect(deliveries()).toMatchObject([{ run_id: watching?.id, text: expect.stringContaining("renamed to: Renamed one hop in") }]);
    expect((await runFor(watched))?.wakeDepth).toBe(1);
  });
});

const worktree = (task: TaskDto) => ({ repo_path: "/code/app", path: `/pier/worktrees/${task.ref}/app`, branch: `pier/${task.ref}` });
const settles = () => sent.filter((frame) => frame.type === "workspace:settle");

const stoppedIdle = (runId: string) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: runId, reason: "idle", usage: NO_USAGE });

/** What the agent's next Run in the same place was started with, and recorded. */
async function nextStart(runId: string): Promise<{ resume: string | undefined; sessionStart: string | null | undefined }> {
  const frame = starts().find((start) => start.run_id === runId);
  const row = (await allRuns()).find((run) => run.id === runId);
  return { resume: frame?.resume, sessionStart: row?.sessionStart };
}

/**
 * A Run in the channel, or for a Task, whose last turn ended with this context; it is stopped as idle at once,
 * and the agent is woken there again after `gapMs`. Resolves to the new Run's start.
 */
async function wakeAgainAfter(place: "channel" | "task", tokens: number | null, gapMs: number) {
  const task = place === "task" ? await give() : undefined;
  if (task === undefined) await say(channel, `${mention} first`);
  const first = task === undefined ? (await allRuns())[0] : await runFor(task);
  await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens, endedAt: now } });
  await stoppedIdle(first?.id ?? "");
  advance(gapMs);
  forgetSent();
  if (task === undefined) await say(channel, `${mention} again`);
  else await say(task.ref, `${mention} again`);
  const second = (await allRuns()).find((run) => run.endedAt === null);
  expect(second?.id).toBeDefined();
  return nextStart(second?.id ?? "");
}

const recordedContext = async () => {
  const row = (await allRuns())[0];
  return [row?.lastContextTokens, row?.lastTurnEndedAt?.getTime()];
};

describe("a session gone cold with a large context (T-26)", () => {
  const LARGE = 200_000;
  const SMALL = 50_000;
  beforeEach(() => ready());

  describe.each(["channel", "task"] as const)("in a %s", (place) => {
    it.each([
      { gap: "30 minutes", gapMs: 30 * MINUTE, size: "large", tokens: LARGE, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "30 minutes", gapMs: 30 * MINUTE, size: "small", tokens: SMALL, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "2 hours", gapMs: 2 * HOUR, size: "small", tokens: SMALL, expected: { resume: "the-session", sessionStart: "resumed" } },
      { gap: "2 hours", gapMs: 2 * HOUR, size: "large", tokens: LARGE, expected: { resume: undefined, sessionStart: "fresh_cold" } },
    ])("after $gap with a $size context", async ({ gapMs, tokens, expected }) => {
      expect(await wakeAgainAfter(place, tokens, gapMs)).toEqual(expected);
    });

    it("is resumed whatever its age when its size is not known, as after a compaction", async () => {
      expect(await wakeAgainAfter(place, null, 30 * HOUR)).toEqual({ resume: "the-session", sessionStart: "resumed" });
    });
  });

  it("is resumed when a daemon too old to say reported its turns", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", usage: { ...NO_USAGE, cache_read: LARGE } });
    await stoppedIdle(first?.id ?? "");
    advance(30 * HOUR);

    await say(channel, `${mention} again`);

    expect(starts().at(-1)?.resume).toBe("the-session");
  });

  it("is judged by when its last turn ended, not when its Run was stopped", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    // The process sat idle for a long time and was stopped only just now.
    advance(3 * HOUR);
    await stoppedIdle(first?.id ?? "");
    advance(MINUTE);
    forgetSent();

    await say(channel, `${mention} again`);

    const second = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(second?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
  });

  it("keeps the time its turn ended when the daemon repeats the report after a reconnection", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    const endedAt = now;
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt } });
    advance(10 * HOUR);
    // Overnight the connection went; the daemon sends the same frame again.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt } });
    // An even older report reaching the server late does not move it back either.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: SMALL, endedAt: ago(11 * 60) } });
    expect((await allRuns())[0]).toMatchObject({ lastTurnEndedAt: endedAt, lastContextTokens: LARGE });
    await stoppedIdle(first?.id ?? "");
    forgetSent();

    await say(channel, `${mention} again`);

    expect(starts().at(-1)?.resume).toBeUndefined();
  });

  it("is recorded as the last turn left it, smaller after a compaction and unknown when the runtime cannot say", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();

    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    expect(await recordedContext()).toEqual([LARGE, now.getTime()]);
    advance(MINUTE);
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: SMALL, endedAt: now } });
    expect(await recordedContext()).toEqual([SMALL, now.getTime()]);
    advance(MINUTE);
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: null, endedAt: now } });
    expect(await recordedContext()).toEqual([null, now.getTime()]);
  });

  it("is weighed alone: one judged cold is not passed over for an older session, nor for another machine's", async () => {
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runnerId: workspace.runnerId, runtime: "claude" };
    const elsewhere = await database.db.transaction(seedWorkspace);
    await database.db.insert(runs).values([
      // Another machine's session, the latest and warm: not this machine's to resume.
      { ...ended, runnerId: elsewhere.runnerId, status: "stopped", runtimeSessionId: "on-another-machine", startedAt: ago(5), endedAt: ago(1), lastContextTokens: SMALL, lastTurnEndedAt: ago(2) },
      { ...ended, status: "stopped", runtimeSessionId: "cold-and-large", startedAt: ago(300), endedAt: ago(10), lastContextTokens: LARGE, lastTurnEndedAt: ago(240) },
      { ...ended, status: "stopped", runtimeSessionId: "an-older-small-one", startedAt: ago(600), endedAt: ago(500), lastContextTokens: SMALL, lastTurnEndedAt: ago(500) },
    ]);
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await say(channel, `${mention} once more`);

    const started = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(started?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/fresh session instead of resuming cold-and-large: last turn 4h00m ago, context 200000 tokens >= 128000/));
    log.mockRestore();
  });

  it("follows the server's settings", async () => {
    await orchestrator.stop();
    build({ freshSession: { afterMs: 10 * MINUTE, minContextTokens: 40_000 } });
    await ready();
    expect(await wakeAgainAfter("channel", SMALL, 20 * MINUTE)).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
  });

  it("is new, and recorded so, where the agent has none", async () => {
    await say(channel, `${mention} first`);
    expect(await nextStart((await allRuns())[0]?.id ?? "")).toEqual({ resume: undefined, sessionStart: "fresh" });
  });

  it("is resumed after its Run ended in the middle of a turn: in use until then, whenever its last turn before ended", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    for (let beat = 0; beat < 2 * 6; beat += 1) {
      advance(10 * MINUTE - 1);
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: first?.id ?? "" });
    }
    // Two hours on, a message is delivered into the live Run, and its daemon goes silent mid-turn.
    await say(channel, `${mention} again`);
    advance(30 * MINUTE + 1);
    await orchestrator.reconcile();
    expect((await allRuns())[0]).toMatchObject({ status: "failed", lastContextTokens: null, lastTurnEndedAt: now });
    // Reconnecting, the daemon repeats its report of the turn before: older than the Run's end, it changes nothing.
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: ago(2 * 60 + 31) } });
    expect((await allRuns())[0]).toMatchObject({ lastContextTokens: null, lastTurnEndedAt: now });
    forgetSent();

    advance(15_001);
    await orchestrator.reconcile();

    const retry = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(retry?.id ?? "")).toEqual({ resume: "the-session", sessionStart: "resumed" });
  });

  it("is resumed after a Run that resumed it ended before its first turn did, not judged by an older Run's last turn", async () => {
    await say(channel, `${mention} first`);
    const [first] = await allRuns();
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    await stoppedIdle(first?.id ?? "");
    advance(50 * MINUTE);
    await say(channel, `${mention} again`);
    const resumed = (await allRuns()).find((run) => run.endedAt === null);
    expect(resumed).toMatchObject({ runtimeSessionId: "the-session", sessionStart: "resumed" });
    // Its daemon goes silent before the turn ends: more than an hour has passed since the first Run's last turn.
    advance(30 * MINUTE + 1);
    await orchestrator.reconcile();
    forgetSent();

    advance(15_001);
    await orchestrator.reconcile();

    const retry = (await allRuns()).find((run) => run.endedAt === null);
    expect(await nextStart(retry?.id ?? "")).toEqual({ resume: "the-session", sessionStart: "resumed" });
  });

  it("is left alone while its Run is still live: a message there past the gap is delivered into it", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    // Its process waits, idle, and its daemon keeps saying so.
    for (let beat = 0; beat < 5 * 6; beat += 1) {
      advance(10 * MINUTE - 1);
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });
    }
    forgetSent();

    await say(channel, `${mention} again`);

    expect(await allRuns()).toMatchObject([{ id: run?.id, status: "running" }]);
    expect(stops()).toEqual([]);
    expect(starts()).toEqual([]);
    expect(deliveries().at(-1)).toMatchObject({ run_id: run?.id });
  });

  // T-34: a session that starts afresh in a thread the agent has read is shown what it said there; one that goes on is not.
  it.each([
    { gap: "2 hours", gapMs: 2 * HOUR, sessionStart: "fresh_cold", showsQuestion: true },
    { gap: "30 minutes", gapMs: 30 * MINUTE, sessionStart: "resumed", showsQuestion: false },
  ])("in a thread the agent read, after $gap, gives a $sessionStart session the question only if it cannot remember it", async ({ gapMs, sessionStart, showsQuestion }) => {
    const rootMessage = (await api.send(workspace.owner, channel, { content: "Two ways to go", force: true })).body.message;
    const thread = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "thread", parentConversationId: workspace.channelId, parentMessageId: rootMessage.id }),
    );
    const target = `${channel}:${rootMessage.conv_seq}`;
    await say(thread.id, `${mention} which do you pick?`);
    const first = (await allRuns()).find((run) => run.targetConversationId === thread.id);
    await say(target, "Which one do you mean?", asRunOf(first?.id ?? ""));
    expect((await api.read(asRunOf(first?.id ?? ""), target)).status).toBe(200);
    await turnEnds(first?.id ?? "", "ok", { session: "the-session", context: { tokens: LARGE, endedAt: now } });
    await stoppedIdle(first?.id ?? "");
    advance(gapMs);
    forgetSent();

    await say(thread.id, "The second");

    const second = (await allRuns()).find((run) => run.endedAt === null);
    expect((await nextStart(second?.id ?? "")).sessionStart).toBe(sessionStart);
    const [delivery] = deliveries();
    expect(delivery?.text).toContain("  │ The second");
    expect(delivery?.text.includes("  │ Which one do you mean?")).toBe(showsQuestion);
  });
});

describe("the workspace of a Task", () => {
  beforeEach(() => ready());

  it("can be made by the daemon, which is told the Task of a Run it starts; a later Run of the Task is shown where it is", async () => {
    await say(channel, `${mention} a question`);
    const task = await give();
    expect(starts().map((frame) => frame.task_ref)).toEqual([undefined, task.ref]);
    const run = await runFor(task);
    expect((await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task))).status).toBe(200);

    // Put away and taken out again by the owner: the Task's next Run starts from how the Task stands.
    await changeTask(workspace.owner, task, { status: "backlog" });
    forgetSent();
    await changeTask(workspace.owner, task, { status: "todo" });

    expect(starts()).toMatchObject([{ task_ref: task.ref }]);
    expect(deliveries()[0]?.text).toContain(`\nWorkspace: /pier/worktrees/${task.ref}/app on laptop-${workspace.owner.handle} (branch pier/${task.ref} of /code/app)\n`);
  });

  it("is named to the daemon by the Task's repo label, as the label stands when each Run starts (T-583)", async () => {
    const task = await give({ labels: { repo: "webapp", area: "ci" } });
    expect(starts()).toEqual([expect.objectContaining({ task_ref: task.ref, repo: "webapp" })]);

    const unlabelled = await give({ assignee: undefined });
    await changeTask(workspace.owner, unlabelled, { assignee: agentHandle() });
    expect(starts().filter((frame) => frame.task_ref === unlabelled.ref)).toEqual([expect.not.objectContaining({ repo: expect.anything() })]);
  });

  it("is left to the daemon to settle once the Task is closed and its Run has ended, asked at each pass until it answers", async () => {
    const task = await give();
    const run = await runFor(task);
    await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task));
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "in_progress" });
    forgetSent();
    await changeTask(asRunOf(run?.id ?? ""), task, { status: "done", result: "It was the clock." });
    // Closed, and its Run is still finishing its turn.
    expect(settles()).toEqual([]);

    await turnEnds(run?.id ?? "");
    await orchestrator.reconcile();
    const settle = { type: "workspace:settle", task_ref: task.ref, repo_path: "/code/app", path: worktree(task).path };
    expect(sent.slice(-2)).toEqual([{ type: "run:stop", run_id: run?.id, reason: "requested" }, settle]);

    forgetSent();
    await orchestrator.reconcile();
    expect(sent).toEqual([settle]);

    // A paused machine is asked once it is resumed: settling changes its files.
    await pause();
    forgetSent();
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    expect(sent).toEqual([{ type: "runner:resumed" }, settle]);

    forgetAnnounced();
    await orchestrator.handleFrame(workspace.runnerId, { type: "workspace:settled", task_ref: task.ref, path: worktree(task).path, outcome: "removed" });
    // The workroom got a line, and the Task has a worktree less: an open page shows both.
    expect(announced).toEqual([task.workroom_conversation_id, "tasks"]);
    expect(tasksAnnounced).toEqual([[task.workroom_conversation_id]]);
    expect((await api.task(workspace.owner, task.ref)).body.task.workspaces).toEqual([]);

    // Said again, of a worktree that is no longer on record: nothing changed, nothing is announced.
    forgetAnnounced();
    await orchestrator.handleFrame(workspace.runnerId, { type: "workspace:settled", task_ref: task.ref, path: worktree(task).path, outcome: "removed" });
    expect(announced).toEqual([]);
    forgetSent();
    await orchestrator.reconcile();
    expect(sent).toEqual([]);
  });

  it("is not asked about while its machine's daemon is away", async () => {
    const task = await give();
    const run = await runFor(task);
    await api.recordWorkspace(asRunOf(run?.id ?? ""), task.ref, worktree(task));
    await changeTask(workspace.owner, task, { status: "canceled" });
    expect(settles().length).toBeGreaterThan(0);

    orchestrator.runnerDisconnected(workspace.runnerId);
    forgetSent();
    await orchestrator.reconcile();
    expect(sent).toEqual([]);

    await ready();
    await orchestrator.reconcile();
    expect(settles().length).toBeGreaterThan(0);
  });
});

/** A daemon that heeds `fresh_session`, unless told it is older. */
const readyAs = (features: string[] = [FRESH_SESSION_FEATURE]) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [], features });

/** A wake of the agent's own in the workroom that comes due now: `pier wake --every 1h`, or `--in` without `every`. */
const comesDue = async (task: TaskDto, every: string | null = "1h"): Promise<void> => {
  await database.db.insert(wakes).values({
    agentId: workspace.agentId,
    conversationId: task.workroom_conversation_id,
    dueAt: now,
    reason: "look for a new release; with none, end",
    every,
    wakeDepth: 1,
    setSeq: 0,
  });
};

/** What the Task's pull request did while it waited: an own wake that names no wake (tasks/prWatch.ts). */
const prResult = (task: TaskDto) =>
  database.db.transaction((tx) =>
    appendMessage(tx, {
      conversationId: task.workroom_conversation_id,
      senderId: workspace.agentId,
      kind: "event",
      content: "PR #3 was merged",
      metadata: { by_server: true, ...wake.SELF_WAKE },
      wakeDepth: 1,
      countsUnread: false,
      breaksFreshness: false,
    }),
  );

/** The agent's Task, its Run's first turn ended with this context, and the Run left idle. */
async function idleWith(tokens: number | null): Promise<{ task: TaskDto; runId: string }> {
  const task = await give();
  const run = await runFor(task);
  await turnEnds(run?.id ?? "", "ok", { session: "the-session", context: { tokens, endedAt: now } });
  forgetSent();
  return { task, runId: run?.id ?? "" };
}

/** Context sizes over and under the floor of `DEFAULT_FRESH_SESSION_POLICY`. */
const WAKE_LARGE = 200_000;
const WAKE_SMALL = 50_000;

/** The agent's Task, its Run left idle with a large context and then stopped; within the hour, `setUp` wakes it there again. */
async function nextRunAfter(setUp: (task: TaskDto) => Promise<unknown>) {
  await readyAs();
  const { task, runId } = await idleWith(WAKE_LARGE);
  await stoppedIdle(runId);
  // Well within the hour after which a large session is not resumed anyway.
  advance(30 * MINUTE);
  await setUp(task);
  await orchestrator.reconcile();
  return nextStart((await runFor(task))?.id ?? "");
}

describe("a session given only the agent's own wakes with a rule (T-629)", () => {
  describe("in an idle Run", () => {
    it("is given in a new session asked of the daemon, shown how the Task stands", async () => {
      await readyAs();
      const { task, runId } = await idleWith(WAKE_LARGE);
      await comesDue(task);
      const log = vi.spyOn(console, "info").mockImplementation(() => undefined);

      await orchestrator.reconcile();

      expect(deliveries()).toMatchObject([{ run_id: runId, fresh_session: true, text: expect.stringContaining("<pier-task") }]);
      expect(stops()).toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/a new session asked of Run .*: woken only by its own --every wake, context 200000 tokens/));
      log.mockRestore();
    });

    it.each([
      { what: "a small context", tokens: WAKE_SMALL, setUp: (task: TaskDto) => comesDue(task) },
      { what: "a context of unknown size", tokens: null, setUp: (task: TaskDto) => comesDue(task) },
      { what: "a wake that comes due once", tokens: WAKE_LARGE, setUp: (task: TaskDto) => comesDue(task, null) },
      { what: "what a pull request did", tokens: WAKE_LARGE, setUp: (task: TaskDto) => prResult(task) },
      {
        what: "a person's message beside the wake",
        tokens: WAKE_LARGE,
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await api.send(workspace.owner, task.ref, { content: "and look at the logs", force: true });
        },
      },
      {
        what: "a wake that comes due once beside the one with a rule",
        tokens: WAKE_LARGE,
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await comesDue(task, null);
        },
      },
    ])("goes on in the same session with $what", async ({ tokens, setUp }) => {
      await readyAs();
      const { task, runId } = await idleWith(tokens);
      await setUp(task);

      await orchestrator.reconcile();

      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.run_id).toBe(runId);
      expect(deliveries()[0]?.fresh_session).toBeUndefined();
      expect(deliveries()[0]?.text).not.toContain("<pier-task");
    });

    it("goes on in the same session on a daemon that does not heed fresh_session", async () => {
      await readyAs([]);
      const { task } = await idleWith(WAKE_LARGE);
      await comesDue(task);

      await orchestrator.reconcile();

      expect(deliveries()).toHaveLength(1);
      expect(deliveries()[0]?.fresh_session).toBeUndefined();
    });
  });

  describe("after its Run ended, within the hour", () => {
    it("starts anew with only a wake with a rule", async () => {
      const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
      expect(await nextRunAfter((task) => comesDue(task))).toEqual({ resume: undefined, sessionStart: "fresh_cold" });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/fresh session instead of resuming the-session: woken only by its own --every wake, context 200000 tokens >= 128000/));
      log.mockRestore();
    });

    it.each([
      { what: "a wake that comes due once", setUp: (task: TaskDto) => comesDue(task, null) },
      { what: "what a pull request did", setUp: (task: TaskDto) => prResult(task) },
      {
        what: "a person's message beside the wake",
        setUp: async (task: TaskDto) => {
          await comesDue(task);
          await api.send(workspace.owner, task.ref, { content: "and look at the logs", force: true });
        },
      },
    ])("resumes with $what", async ({ setUp }) => {
      expect(await nextRunAfter(setUp)).toEqual({ resume: "the-session", sessionStart: "resumed" });
    });
  });
});
