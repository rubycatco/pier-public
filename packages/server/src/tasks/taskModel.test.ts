// A Task written with a model chosen for it (taskModel.ts, T-2545): choosing it, going over to another in the middle, and what
// its assignee passes on to it from another session.

import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { CLAUDE_ACCOUNTS_FEATURE, type TaskDto } from "@pier/shared/protocol";

import { actors, messages, obligations, runners, runs, tasks } from "../db/schema.ts";
import { createConversation } from "../db/testing.ts";
import { namedModels } from "../execs/names.ts";
import { reviewAssigneeOf } from "../panels/runnerSelection.ts";
import { choose, connect, key, OWN, report, setDefault, SPARE, stoppedAtRest, TEAM } from "../runs/claudeAccountsTesting.ts";
import {
  accountHas,
  advance,
  agentHandle,
  allRuns,
  anotherAgent,
  api,
  asRunOf,
  type Caller,
  changeTask,
  channel,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  mention,
  now,
  orchestrator,
  pause,
  queued,
  ready,
  runFor,
  runsFor,
  say,
  starts,
  stops,
  turnEnds,
  used,
  useOrchestrator,
  workspace,
} from "../runs/orchestratorTesting.ts";
import * as two from "../runs/placementTesting.ts";
import { ASKED_BY_RUN_KEY } from "./taskModel.ts";

useOrchestrator();

const CODEX = "codex-gpt-6.3-astra-xhigh";
const OPUS = "claude-opus-5.6-high";
const FABLE = "claude-fable-5.2-high";
const claude = {
  status: "ok" as const,
  models: [
    { id: "opus", display_name: "Opus 5.6", default: true, effort_levels: ["high", "max"] },
    { id: "fable", display_name: "Fable 5.2", default: false, effort_levels: ["high"] },
  ],
};
const codex = { status: "ok" as const, models: [{ id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", default: true, effort_levels: ["high", "xhigh"] }], exec: {} };
const grok = { status: "ok" as const, models: [{ id: "grok-4.7", display_name: "Grok 4.7", default: true }], exec: {} };
const OFFERED = { claude, codex, grok };

const event = async (task: TaskDto, holding: string) =>
  (await database.db.select().from(messages).where(and(eq(messages.conversationId, task.workroom_conversation_id), eq(messages.kind, "event"))).orderBy(messages.convSeq)).find(({ content }) => content.includes(holding));
const taskNow = async (task: TaskDto) => (await api.task(workspace.owner, task.ref)).body.task;
const text = (runId: string) => deliveries().filter((frame) => frame.run_id === runId).map((frame) => frame.text).join("\n");
/** All that a Run was given since it was started. */
const given = (frame: { readonly run_id: string } | undefined): string => text(frame?.run_id ?? "");
const steers = () => deliveries().filter((frame) => frame.mode === "steer");
const writtenWith = async (task: TaskDto) => (await runsFor(task)).map((run) => [run.runtime, run.askedModel, run.askedEffort, run.askedByTask, run.status]);
/** The Task's Run now, and that no other is live beside it. */
const theRun = async (task: TaskDto) => {
  const live = (await runsFor(task)).filter((run) => ["starting", "running", "idle"].includes(run.status));
  expect(live).toHaveLength(1);
  return live[0]!;
};
/** The Run finishes its turn, and its daemon, told to end it once at rest, does. */
async function finishes(runId: string, session = `session-${runId}`): Promise<void> {
  await turnEnds(runId, "ok", { session });
  await stoppedAtRest(runId);
  advance(1_000);
}
/** The agent's session outside its Tasks, at work on what the owner wrote in the channel. */
async function elsewhere(words = "look at this"): Promise<Caller> {
  await say(channel, `${mention} ${words}`);
  return asRunOf((await allRuns()).find((run) => run.agentId === workspace.agentId && run.taskId === null && run.status !== "stopped")!.id);
}
const tells = async (as: Caller, target: string, words: string): Promise<number> => {
  const told = await api.send(as, target, { content: words, force: true });
  expect(told.status, JSON.stringify(told.error)).toBe(201);
  await orchestrator.reconcile();
  return told.body.message.conv_seq;
};

/** What the page would list to choose from. */
const listedFor = (query: string, as: Caller = workspace.owner) => api.taskModels(as, query);

/** What waits: why, for which runtime, and for which Runs. */
const waitsFor = async () => (await queued()).map((wake) => [wake.reason, wake.runtime, wake.held_by]);

/** The Task's Run at work, told to leave, and the agent's other session. */
async function leaving() {
  const task = await give();
  const run = await theRun(task);
  const chat = await elsewhere("hold on");
  await changeTask(workspace.owner, task, { model: CODEX });
  forgetSent();
  return { task, run, chat };
}
/** What the next session is given once that one has finished. */
const next = async (task: TaskDto, runId: string) => {
  await finishes(runId);
  await orchestrator.reconcile();
  expect((await theRun(task)).runtime).toBe("codex");
  return given(starts().at(-1));
};

/** What the agent itself is set to. */
const own = (values: { readonly runtime?: string; readonly model: string | null; readonly effort: string | null }) => database.db.update(actors).set(values).where(eq(actors.id, workspace.agentId));

/** Its daemon says the Run took what it was started with. */
const turnBegins = async (task: TaskDto) => orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: (await theRun(task)).id, turn_seq: 1 });
/** The choice as a transaction beside the pass stores it. */
const chosenMeanwhile = (task: TaskDto) =>
  database.db.update(tasks).set({ runtime: "codex", model: "gpt-6.3-astra", effort: "xhigh", updatedAt: new Date() }).where(eq(tasks.id, task.id));

beforeEach(async () => {
  await database.db.update(runners).set({ name: "studio", runtimeModels: OFFERED }).where(eq(runners.id, workspace.runnerId));
  await connect();
});

describe("choosing the model of a Task", () => {
  it("starts its Runs with that model, and says so on the Task, to people and to the session", async () => {
    const task = await give({ model: CODEX });
    const run = await theRun(task);
    expect(starts().map((frame) => [frame.runtime, frame.model, frame.effort])).toEqual([["codex", "gpt-6.3-astra", "xhigh"]]);
    expect(await writtenWith(task)).toEqual([["codex", "gpt-6.3-astra", "xhigh", true, "starting"]]);
    expect(await taskNow(task)).toMatchObject({
      assignee: agentHandle(),
      model: { name: CODEX, runtime: "codex", effort: "xhigh" },
      active_run: { id: run.id, agent_handle: agentHandle(), model: { name: CODEX, runtime: "codex", effort: "xhigh" } },
    });
    expect((await api.runs(workspace.owner)).body.runs.map((live) => [live.runtime, live.model])).toEqual([["codex", { name: CODEX, runtime: "codex", effort: "xhigh" }]]);
    expect((await event(task, "Created this Task"))?.content).toContain(`\nIt is written by ${CODEX}.`);
    // The agent's own runtime is Claude: what a person let it do once does not go for Codex.
    expect(given(starts()[0])).toContain(`Written by: ${CODEX}, chosen for this Task`);
    expect(given(starts()[0])).toContain("does not count here: only one written in this Task does");
  });

  it("leaves a Task without a choice as it was, and one on the agent's own runtime without the line on permissions", async () => {
    const plain = await give();
    expect(await writtenWith(plain)).toEqual([["claude", null, null, false, "starting"]]);
    expect(await taskNow(plain)).toMatchObject({ model: null, active_run: { model: null } });
    expect(given(starts()[0])).not.toContain("Written by:");
    forgetSent();
    await give({ model: FABLE });
    expect(given(starts()[0])).toContain(`Written by: ${FABLE}`);
    expect(given(starts()[0])).not.toContain("does not count here");
  });

  it("refuses a name nobody offers and a runtime that writes no Task, and says what there is", async () => {
    const before = (await api.tasks(workspace.owner)).body.tasks.length;
    const none = await api.createTask(workspace.owner, { title: "x", assignee: agentHandle(), model: "codex-gpt-9-high" });
    expect([none.status, none.error?.message]).toEqual([400, expect.stringContaining("studio does not offer a model called codex-gpt-9-high")]);
    expect(none.error?.message).toContain(`\n- ${OPUS}`);
    expect(none.error?.message).toContain(`\n- ${CODEX}`);
    expect(none.error?.message).not.toContain("- grok-4.7");
    const cannot = await api.createTask(workspace.owner, { title: "x", assignee: agentHandle(), model: "grok-4.7" });
    expect([cannot.status, cannot.error?.message]).toEqual([400, expect.stringContaining("cannot begin in a Task's worktree")]);
    expect((await api.tasks(workspace.owner)).body.tasks).toHaveLength(before);
    // Which may be called with `pier exec` is another matter: Claude is not offered for that here, and Grok is.
    expect([namedModels("claude", claude).size, namedModels("grok", grok).size]).toEqual([0, 1]);
  });

  it("refuses one whose runtime is turned off there", async () => {
    await database.db.update(runners).set({ config: { disabled_runtimes: ["codex"] } }).where(eq(runners.id, workspace.runnerId));
    const off = await api.createTask(workspace.owner, { title: "x", assignee: agentHandle(), model: CODEX });
    expect(off.status).toBe(400);
  });

  it("lists for a Task, or for whom one is to be made, what can be chosen for it: each name it lists is taken, and no other", async () => {
    await database.db.update(actors).set({ model: "opus", effort: "max" }).where(eq(actors.id, workspace.agentId));
    const task = await give({ backlog: true });
    const forTask = await listedFor(`?task=${task.ref}`);
    expect([forTask.status, forTask.body.own]).toEqual([200, { name: "claude-opus-5.6-max", runtime: "claude", effort: "max" }]);
    expect(forTask.body.models).toEqual([
      { name: FABLE, runtime: "claude", model: "Fable 5.2", effort: "high" },
      { name: OPUS, runtime: "claude", model: "Opus 5.6", effort: "high" },
      { name: "claude-opus-5.6-max", runtime: "claude", model: "Opus 5.6", effort: "max" },
      { name: "codex-gpt-6.3-astra-high", runtime: "codex", model: "GPT-6.3 Astra", effort: "high" },
      { name: CODEX, runtime: "codex", model: "GPT-6.3 Astra", effort: "xhigh" },
    ]);
    expect((await listedFor(`?assignee=${agentHandle()}`)).body).toEqual(forTask.body);
    for (const { name, runtime, effort } of forTask.body.models) {
      // oxlint-disable-next-line no-await-in-loop -- one Task, chosen for again each time.
      expect((await api.updateTask(workspace.owner, task.ref, { model: name })).body.task.model).toEqual({ name, runtime, effort });
    }
    // Offered there, for `pier exec`.
    expect((await api.updateTask(workspace.owner, task.ref, { model: "grok-4.7" })).status).toBe(400);
    // A model left to the runtime has no name.
    expect((await listedFor(`?assignee=${(await anotherAgent()).handle}`)).body.own).toBeNull();
  });

  it("lists nothing of a Task to whom may not see it, and nothing when it is not said for what", async () => {
    const outsider = await anotherAgent();
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const task = await give({ home: `#${secret.name}`, backlog: true });
    expect((await listedFor(`?task=${task.ref}`)).status).toBe(200);
    const hidden = await listedFor(`?task=${task.ref}`, outsider);
    expect([hidden.status, hidden.error?.code]).toEqual([404, "TASK_NOT_FOUND"]);
    for (const query of ["", `?task=${task.ref}&assignee=${agentHandle()}`, "?assignee=nobody-here"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await listedFor(query)).status).toBe(400);
    }
  });

  it("is for whoever has the Task and for the owner, on an open Task", async () => {
    const task = await give();
    const other = await anotherAgent();
    const refused = await api.updateTask(other, task.ref, { model: CODEX });
    expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining("Only whoever has")]);
    expect(await taskNow(task)).toMatchObject({ model: null });
    expect(stops()).toEqual([]);
    await changeTask(workspace.owner, task, { status: "canceled", result: "Not needed." });
    const closed = await api.updateTask(workspace.owner, task.ref, { model: CODEX });
    expect([closed.status, closed.error?.message]).toEqual([409, expect.stringContaining("Reopen it first")]);
  });

  it("goes with the Task to whom it is given, or keeps it from an agent whose computer does not offer it", async () => {
    const task = await give({ model: CODEX, backlog: true });
    const other = await anotherAgent();
    await changeTask(workspace.owner, task, { assignee: other.handle, status: "todo" });
    expect(await taskNow(task)).toMatchObject({ assignee: other.handle, model: { name: CODEX } });
    expect((await theRun(task)).runtime).toBe("codex");
    await database.db.update(runners).set({ runtimeModels: { claude } }).where(eq(runners.id, workspace.runnerId));
    const refused = await api.updateTask(workspace.owner, task.ref, { assignee: agentHandle() });
    expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining("which studio does not offer")]);
  });

  it("shows what waits with the runtime it will run on, while its computer is paused", async () => {
    await pause();
    const task = await give({ model: CODEX });
    expect(await runsFor(task)).toEqual([]);
    expect((await queued()).map((wake) => [wake.reason, wake.runtime])).toEqual([["runner_paused", "codex"]]);
  });

  it("has a review go by the model that wrote it last, not by its assignee's", async () => {
    const task = await give({ model: CODEX });
    const writer = async () => (await reviewAssigneeOf(database.db, task.id))?.runtime;
    // Nothing is written yet: by what it is to be written with.
    expect(await writer()).toBe("codex");
    await turnBegins(task);
    await changeTask(workspace.owner, task, { model: FABLE });
    expect(await writer()).toBe("codex");
    await finishes((await theRun(task)).id);
    await orchestrator.reconcile();
    // The next one is about to start, and then could not: it wrote nothing.
    const second = await theRun(task);
    expect([second.runtime, await writer()]).toEqual(["claude", "codex"]);
    await two.startFails({ id: workspace.runnerId, token: workspace.runnerToken }, second.id);
    expect(await writer()).toBe("codex");
    advance(2 * HOUR);
    await orchestrator.reconcile();
    await turnBegins(task);
    expect(await writer()).toBe("claude");
  });

  it("puts on a request for approval which Run asked it, on which model", async () => {
    const task = await give({ model: CODEX });
    const run = await theRun(task);
    await changeTask(asRunOf(run.id), task, { status: "in_progress" });
    await changeTask(asRunOf(run.id), task, { status: "waiting", waiting_on: "approval", waiting_note: "Merge #81?" });
    expect((await event(task, "waits for a person's approval"))?.metadata).toMatchObject({ [ASKED_BY_RUN_KEY]: { id: run.id, name: CODEX } });
  });

  it("calls a Run by the name its model had when it started, whatever its computer or another shows since", async () => {
    const task = await give({ model: OPUS });
    const run = await theRun(task);
    const renamed = { ...claude, models: claude.models.map((model) => (model.id === "opus" ? { ...model, display_name: "Opus 5.7" } : model)) };
    await database.db.update(runners).set({ runtimeModels: { ...OFFERED, claude: renamed } }).where(eq(runners.id, workspace.runnerId));
    // The Task goes by what its next Run would be, and that is the new one.
    expect(await taskNow(task)).toMatchObject({ model: { name: "claude-opus-5.7-high" }, active_run: { model: { name: OPUS }, ending: false } });
    expect((await api.runs(workspace.owner)).body.runs.map((live) => live.model?.name)).toEqual([OPUS]);
    await changeTask(asRunOf(run.id), task, { status: "in_progress" });
    await changeTask(asRunOf(run.id), task, { status: "waiting", waiting_on: "approval", waiting_note: "Merge #81?" });
    expect((await event(task, "waits for a person's approval"))?.metadata).toMatchObject({ [ASKED_BY_RUN_KEY]: { id: run.id, name: OPUS } });
  });

  it("puts only which Run asked where its computer did not list the model when it started", async () => {
    await database.db.update(actors).set({ model: "opus-next", effort: "high" }).where(eq(actors.id, workspace.agentId));
    const task = await give();
    const run = await theRun(task);
    expect(run.askedName).toBeNull();
    // Listed since: that says nothing of the Run.
    await database.db.update(runners).set({ runtimeModels: { claude: { ...claude, models: [{ id: "opus-next", display_name: "Opus 6", default: true, effort_levels: ["high"] }] } } }).where(eq(runners.id, workspace.runnerId));
    expect((await taskNow(task)).active_run?.model?.name).toBe("claude-opus-next-high");
    await changeTask(asRunOf(run.id), task, { status: "in_progress" });
    await changeTask(asRunOf(run.id), task, { status: "waiting", waiting_on: "approval", waiting_note: "Merge #81?" });
    expect((await event(task, "waits for a person's approval"))?.metadata).toHaveProperty(ASKED_BY_RUN_KEY, { id: run.id });
  });
});

describe("going over to another model", () => {
  it("lets the session at work finish its turn, and only then begins the next, on the same Task", async () => {
    const task = await give();
    const first = await theRun(task);
    const other = await anotherAgent();
    forgetSent();
    await changeTask(workspace.owner, task, { model: CODEX });
    expect(stops()).toEqual([expect.objectContaining({ run_id: first.id, when_quiet: true })]);
    expect((await event(task, "chose"))?.content).toBe(`chose ${CODEX} to write this Task from now on`);
    await tells(other, task.ref, "The fixture moved.");
    // Nothing new goes to the one that leaves, and nothing starts beside it.
    expect([starts(), deliveries()]).toEqual([[], []]);
    // It waits for that one, as work for the other: among what waits for Codex.
    expect(await waitsFor()).toEqual([["busy", "codex", [first.id]]]);
    expect(await taskNow(task)).toMatchObject({ model: { name: CODEX }, active_run: { id: first.id, model: null } });

    await finishes(first.id);
    await orchestrator.reconcile();
    const second = await theRun(task);
    expect(await writtenWith(task)).toEqual([["claude", null, null, false, "stopped"], ["codex", "gpt-6.3-astra", "xhigh", true, "starting"]]);
    // Another runtime: a session of its own, which is given what the first was not.
    expect(starts().map((frame) => [frame.run_id, frame.resume])).toEqual([[second.id, undefined]]);
    expect(given(starts()[0])).toContain("The fixture moved.");
    expect((await taskNow(task)).assignee).toBe(agentHandle());
  });

  it("has the next one start once when its own session changes it, whatever that still reads, says and ends", async () => {
    const task = await give();
    const first = await theRun(task);
    await changeTask(asRunOf(first.id), task, { status: "in_progress" });
    await changeTask(asRunOf(first.id), task, { model: CODEX });
    forgetSent();
    expect((await api.read(asRunOf(first.id), task.ref)).status).toBe(200);
    await tells(asRunOf(first.id), task.ref, "Handing over: the test is in runs/.");
    await finishes(first.id);
    await orchestrator.reconcile();
    const second = await theRun(task);
    expect([second.runtime, starts()].flat()).toHaveLength(2);
    expect(given(starts()[0])).toContain(`chose ${CODEX} to write this Task`);
    expect(given(starts()[0])).toContain("Handing over");
    await turnEnds(second.id);
    await orchestrator.reconcile();
    expect(await runsFor(task)).toHaveLength(2);
    expect(deliveries()).toHaveLength(1);
  });

  it("gives the next one what the last said from the first change on, when it is changed again before that ended", async () => {
    const task = await give();
    const first = await theRun(task);
    await changeTask(workspace.owner, task, { model: "codex-gpt-6.3-astra-high" });
    await tells(asRunOf(first.id), task.ref, "Handing over: the test is in runs/.");
    await changeTask(workspace.owner, task, { model: CODEX });
    await tells(asRunOf(first.id), task.ref, "And nothing is committed.");
    const told = await next(task, first.id);
    expect(told).toContain("Handing over: the test is in runs/.");
    expect(told).toContain("And nothing is committed.");
    // Once: what it was given, it is not given again.
    const second = await theRun(task);
    await turnEnds(second.id, "ok", { session: "its-own" });
    await say(task.ref, "One more thing.");
    expect(deliveries().at(-1)?.text).toContain("One more thing.");
    expect(deliveries().at(-1)?.text).not.toContain("Handing over");
  });

  it("says of the Task's own Run whether it is ending, and of no other", async () => {
    const task = await give();
    const first = await theRun(task);
    const ending = async () => (await taskNow(task)).active_run?.ending;
    expect(await ending()).toBe(false);
    // The agent's own model is changed: the Run stays, and so it is said, though the models differ.
    await database.db.update(actors).set({ model: "fable" }).where(eq(actors.id, workspace.agentId));
    expect(await ending()).toBe(false);
    await changeTask(workspace.owner, task, { model: CODEX });
    expect(await ending()).toBe(true);
    // In fields too: nothing of a change that the server decides by (taskChange.ts).
    expect((await event(task, "chose"))?.metadata).toMatchObject({ model_changed: true, task_change: {} });
    await finishes(first.id);
    await orchestrator.reconcile();
    expect(await ending()).toBe(false);
    // Back to the assignee's own: no choice is left on the Task, and the Run ends all the same.
    await changeTask(workspace.owner, task, { model: "default" });
    expect(await taskNow(task)).toMatchObject({ model: null, active_run: { ending: true } });
  });

  it("says of another agent at work in the workroom that it stays, whatever it runs on", async () => {
    const task = await give({ model: CODEX, assignee: undefined });
    const other = await anotherAgent();
    await say(task.ref, `@${other.handle} what do you think?`);
    expect((await taskNow(task)).active_run).toMatchObject({ agent_handle: other.handle, ending: false });
  });

  it("shows what waits for one that goes back to the assignee's own with that runtime, and what a Run at work takes itself with its own", async () => {
    const task = await give({ model: CODEX });
    const run = await theRun(task);
    const other = await anotherAgent();
    await changeTask(workspace.owner, task, { model: "default" });
    expect(await waitsFor()).toEqual([["busy", "claude", [run.id]]]);
    await finishes(run.id);
    await orchestrator.reconcile();
    // The agent goes over to Codex, and the Task, which has no choice, stays with the Run it has.
    await database.db.update(actors).set({ runtime: "codex" }).where(eq(actors.id, workspace.agentId));
    await tells(other, task.ref, "The fixture moved.");
    expect((await queued()).every((wake) => wake.runtime === "claude")).toBe(true);
  });

  it("counts a hop for each session that hands over by itself, until none may, and from the start once a person speaks", async () => {
    const task = await give();
    // As far on as twelve handovers would bring it: that takes long to do.
    await database.db.update(runs).set({ wakeDepth: 12 }).where(eq(runs.id, (await theRun(task)).id));
    const hops: number[] = [];
    let refused: Awaited<ReturnType<typeof api.updateTask>> | undefined;
    for (let turn = 0; turn < 20 && refused === undefined; turn += 1) {
      // oxlint-disable no-await-in-loop -- one session after the other.
      const run = await theRun(task);
      hops.push(run.wakeDepth);
      const answer = await api.updateTask(asRunOf(run.id), task.ref, { model: turn % 2 === 0 ? CODEX : FABLE });
      if (answer.status !== 200) refused = answer;
      else {
        await orchestrator.reconcile();
        await finishes(run.id);
        await orchestrator.reconcile();
      }
      // oxlint-enable no-await-in-loop
    }
    expect(hops).toEqual([12, 13, 14, 15]);
    expect([refused?.status, refused?.error?.message]).toEqual([409, expect.stringContaining("hop 16 since a person's message")]);
    const last = await theRun(task);
    await turnEnds(last.id);
    await say(task.ref, "Go on.");
    expect((await theRun(task)).wakeDepth).toBe(0);
    expect((await api.updateTask(asRunOf(last.id), task.ref, { model: CODEX })).status).toBe(200);
  });

  it("goes on with the session it has where only the effort or the model of one runtime changes, and hands over once each time", async () => {
    const task = await give({ model: OPUS });
    const sessions: (string | undefined)[] = [];
    for (const model of ["claude-opus-5.6-max", FABLE, "default"]) {
      const before = await theRun(task);
      forgetSent();
      await changeTask(workspace.owner, task, { model });
      await finishes(before.id, "the-session");
      await orchestrator.reconcile();
      expect(starts()).toHaveLength(1);
      sessions.push(starts()[0]?.resume);
    }
    expect(sessions).toEqual(["the-session", "the-session", "the-session"]);
    expect((await writtenWith(task)).map(([, model, effort, byTask]) => [model, effort, byTask])).toEqual([["opus", "high", true], ["opus", "max", true], ["fable", "high", true], [null, null, false]]);
    expect((await event(task, "own model"))?.content).toBe("chose the assignee's own model to write this Task from now on");
    expect((await taskNow(task)).model).toBeNull();
  });

  it("goes on with the same session when it is changed back at once", async () => {
    const task = await give();
    const first = await theRun(task);
    await changeTask(asRunOf(first.id), task, { model: CODEX });
    await changeTask(asRunOf(first.id), task, { model: "default" });
    forgetSent();
    await finishes(first.id, "the-session");
    await orchestrator.reconcile();
    // It was told to leave already: at most one more turn, in the session it had.
    expect(starts().map((frame) => [frame.runtime, frame.resume])).toEqual([["claude", "the-session"]]);
    await turnEnds((await theRun(task)).id);
    await orchestrator.reconcile();
    expect(await runsFor(task)).toHaveLength(2);
  });

  it("says nothing and hands nothing over when the choice stays as it is", async () => {
    const task = await give({ model: CODEX });
    forgetSent();
    await changeTask(workspace.owner, task, { model: CODEX });
    expect(stops()).toEqual([]);
    expect(await event(task, "chose")).toBeUndefined();
  });

  it("ends an idle session at once on a daemon that cannot be asked to wait, and starts the next in the same pass", async () => {
    const task = await give();
    const first = await theRun(task);
    await turnEnds(first.id, "ok", { session: "old" });
    await ready([first.id]);
    advance(1_000);
    forgetSent();
    await changeTask(workspace.owner, task, { model: CODEX });
    expect(stops().map((frame) => frame.run_id)).toEqual([first.id]);
    expect((await writtenWith(task)).map(([runtime, , , , status]) => [runtime, status])).toEqual([["claude", "stopped"], ["codex", "starting"]]);
  });

  it("leaves a Run at work alone when the agent's own model changes and the Task has no choice", async () => {
    const task = await give();
    const run = await theRun(task);
    expect((await api.call(workspace.owner.token, "PATCH", `/api/agents/${agentHandle()}`, { body: { model: "fable" } })).status).toBe(200);
    await turnEnds(run.id);
    forgetSent();
    await say(task.ref, "One more thing.");
    expect(deliveries().map((frame) => frame.run_id)).toEqual([run.id]);
    expect([stops(), starts()]).toEqual([[], []]);
  });

  it("is refused at the hop where nobody would be woken to go on", async () => {
    const task = await give();
    const run = await theRun(task);
    await database.db.update(runs).set({ wakeDepth: 15 }).where(eq(runs.id, run.id));
    const refused = await api.updateTask(asRunOf(run.id), task.ref, { model: CODEX });
    expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining("hop 16 since a person's message")]);
    expect((await taskNow(task)).model).toBeNull();
    expect(stops()).toEqual([]);
  });

  it("begins no Run on the old model, and gives the old one nothing, when it changes as one is about to", async () => {
    // Changed between the pass's reading and the Run's start, or a delivery: the row itself, without a pass of its own.
    const made = await api.createTask(workspace.owner, { title: "x", assignee: agentHandle() });
    await Promise.all([orchestrator.reconcile(), chosenMeanwhile(made.body.task)]);
    await orchestrator.reconcile();
    const live = (await runsFor(made.body.task)).filter((run) => run.status !== "stopped");
    expect(live.every((run) => run.runtime === "codex" || stops().some((frame) => frame.run_id === run.id))).toBe(true);
  });

  it("puts nothing said of the Task elsewhere into a turn that is on the old model", async () => {
    const task = await give();
    await turnBegins(task);
    forgetSent();
    await say(channel, `${task.ref} can wait`);
    expect(steers()).toHaveLength(1);
    await chosenMeanwhile(task);
    forgetSent();
    await say(channel, `${task.ref} can wait longer`);
    expect(steers()).toEqual([]);
  });
});

describe("a Task of an agent with several Claude accounts, not all of which offer the model chosen", () => {
  beforeEach(async () => {
    await report(OWN, { ...TEAM, catalog: { ...claude, models: [{ ...claude.models[0]!, display_name: "Opus 5.5" }] } }, { ...SPARE, catalog: claude });
    await choose([TEAM, SPARE]);
  });

  it("begins on the first that does, takes what is said there into its turn, and waits for that one alone", async () => {
    const task = await give({ model: FABLE });
    const run = await theRun(task);
    expect([starts().at(-1)?.model, starts().at(-1)?.claude_account?.name, run.credentialKey]).toEqual(["fable", "spare", key("spare")]);
    // It is on the account it is to use: what a person says of the Task goes into its turn, and it is not told to leave.
    await turnBegins(task);
    forgetSent();
    await say(channel, `${task.ref} can wait`);
    expect([steers().length, stops()]).toEqual([1, []]);
    // Used up: it waits for that account, though the first of the order has all of its own left.
    await turnEnds(run.id);
    accountHas("spare", used(0.99, new Date(now.getTime() + 2 * HOUR)));
    advance(1_000);
    await say(task.ref, "One more thing.");
    expect((await queued()).map((wake) => [wake.reason, wake.account])).toEqual([["usage_limit", "spare"]]);
    expect((await runsFor(task)).filter((each) => each.credentialKey !== key("spare"))).toEqual([]);
  });

  it("tells the last turn on it what a person says there, and begins on the first of the order what every account offers", async () => {
    const task = await give({ model: FABLE });
    const run = await theRun(task);
    await changeTask(workspace.owner, task, { model: OPUS });
    forgetSent();
    await say(task.ref, "Do not merge yet.");
    expect(steers().map((frame) => frame.run_id)).toEqual([run.id]);
    await finishes(run.id);
    await orchestrator.reconcile();
    // By the name that this account gives it.
    expect(await theRun(task)).toMatchObject({ credentialKey: key("team"), askedName: "claude-opus-5.5-high" });
  });

  it("goes back to the assignee's own model on the first account that offers that, and leaves a Run on its account when the own changes", async () => {
    await own({ model: "fable", effort: "high" });
    const task = await give({ model: CODEX });
    const run = await theRun(task);
    expect((await listedFor(`?task=${task.ref}`)).body).toMatchObject({ own: { name: FABLE }, own_offered: true });
    await changeTask(workspace.owner, task, { model: "default" });
    await finishes(run.id);
    await orchestrator.reconcile();
    const its = await theRun(task);
    expect([its.askedModel, its.credentialKey]).toEqual(["fable", key("spare")]);
    await turnBegins(task);
    await own({ model: "opus", effort: "high" });
    forgetSent();
    await say(task.ref, "And the tests.");
    expect([(await theRun(task)).id, stops()]).toEqual([its.id, []]);
  });
});

describe("what the assignee passes on to its Task from another session", () => {
  it("goes into the turn at work there, as the agent's own word and a hop further", async () => {
    const task = await give();
    const run = await theRun(task);
    const chat = await elsewhere("not that one, leave it unmerged");
    forgetSent();
    const seq = await tells(chat, task.ref, "The owner says: do not merge yet.");
    expect(deliveries().map((frame) => [frame.run_id, frame.mode])).toEqual([[run.id, "inline"]]);
    expect(text(run.id)).toContain("do not merge yet");
    expect(text(run.id)).toContain(`@${agentHandle()}`);
    expect((await runFor(task))?.wakeDepth).toBe(1);
    const [said] = await database.db.select({ depth: messages.wakeDepth, id: messages.id }).from(messages).where(eq(messages.convSeq, seq)).limit(1);
    expect(said?.depth).toBeGreaterThan(0);
  });

  it("starts a turn there when none is under way, and reaches it once", async () => {
    const task = await give();
    const run = await theRun(task);
    await turnEnds(run.id);
    const chat = await elsewhere();
    forgetSent();
    await tells(chat, task.ref, "Use the new API.");
    await tells(chat, task.ref, "And keep the old name.");
    expect(text(run.id)).toContain("Use the new API.");
    expect(text(run.id)).toContain("And keep the old name.");
    await turnEnds(run.id);
    forgetSent();
    await orchestrator.reconcile();
    expect([deliveries(), starts()]).toEqual([[], []]);
  });

  it("leaves the Task's own session asleep for what that says itself, and a closed Task for good", async () => {
    const task = await give();
    const run = await theRun(task);
    await tells(asRunOf(run.id), task.ref, "Do not merge yet, I say to myself.");
    await turnEnds(run.id);
    forgetSent();
    await orchestrator.reconcile();
    expect(deliveries()).toEqual([]);
    await changeTask(workspace.owner, task, { status: "canceled", result: "Not needed." });
    const chat = await elsewhere();
    forgetSent();
    const seq = await tells(chat, task.ref, "For the record.");
    // Nor does it wait there for the Task to be reopened.
    const owed = await database.db.select({ id: obligations.id }).from(obligations).where(and(eq(obligations.conversationId, task.workroom_conversation_id), eq(obligations.causeSeq, seq)));
    expect(owed).toEqual([]);
    expect((await runsFor(task)).length + starts().length + deliveries().filter((frame) => frame.run_id === run.id).length).toBe(1);
  });

  it("counts a hop for each time two Tasks of one agent tell each other something", async () => {
    const [one, another] = [await give({ title: "one" }), await give({ title: "another" })];
    const [first, second] = [await theRun(one), await theRun(another)];
    const depths: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      await tells(asRunOf(first.id), another.ref, `ping ${round}`);
      await tells(asRunOf(second.id), one.ref, `pong ${round}`);
      depths.push((await runFor(one))?.wakeDepth ?? -1);
    }
    expect(depths).toEqual([2, 4, 6]);
  });

  describe("while its session makes way for another model", () => {
    it("goes into its last turn once, as a person's word there does, and to the next session in full", async () => {
      const { task, run, chat } = await leaving();
      const other = await anotherAgent();
      await tells(chat, task.ref, "The owner says: do not merge yet.");
      await tells(other, task.ref, "By the way, CI is slow.");
      await say(task.ref, "Really not yet.");
      await orchestrator.reconcile();
      expect(steers().map((frame) => frame.run_id)).toEqual([run.id, run.id]);
      expect(steers()[0]?.text).toContain("do not merge yet");
      expect(steers()[0]?.text).toContain(`@${agentHandle()}`);
      expect(steers()[1]?.text).toContain("Really not yet.");
      expect(steers()[1]?.text).not.toContain("do not merge yet");
      expect(deliveries()).toHaveLength(2);
      expect(text(run.id)).not.toContain("CI is slow");
      const words = await next(task, run.id);
      for (const each of ["do not merge yet", "Really not yet.", "CI is slow", "to write this Task from now on"]) expect(words).toContain(each);
    });

    it("reaches the next session when that turn had just ended, or the computer was away", async () => {
      const { task, run, chat } = await leaving();
      await tells(chat, task.ref, "Do not merge yet, whatever it says.");
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:steer_refused", run_id: run.id, steer_id: steers()[0]?.steer_id ?? "" });
      expect(steers()).toHaveLength(1);
      expect(await next(task, run.id)).toContain("Do not merge yet, whatever it says.");
    });

    it("waits for the computer when that is away, and is lost to nobody", async () => {
      const { task, run, chat } = await leaving();
      orchestrator.runnerDisconnected(workspace.runnerId);
      await tells(chat, task.ref, "Do not merge yet, though you are away.");
      expect(steers()).toEqual([]);
      await connect([run.id, chat.runId ?? ""]);
      await orchestrator.reconcile();
      expect(stops().map((frame) => [frame.run_id, frame.when_quiet])).toEqual([[run.id, true]]);
      expect(steers().map((frame) => frame.run_id)).toEqual([run.id]);
      expect(await next(task, run.id)).toContain("Do not merge yet, though you are away.");
    });

    it("makes what that turn says to another Task of the agent's a hop further each time", async () => {
      const { task, run } = await leaving();
      const another = await give({ title: "another" });
      const its = await theRun(another);
      const depths: number[] = [];
      for (let round = 0; round < 2; round += 1) {
        await tells(asRunOf(run.id), another.ref, `ping ${round}`);
        await tells(asRunOf(its.id), task.ref, `pong ${round}`);
        depths.push((await runFor(task))?.wakeDepth ?? -1);
      }
      expect(depths).toEqual([2, 4]);
    });
  });
});

const onlyOpus = { ...claude, models: [claude.models[0]!] };
/** A runtime that offers one model. */
const only = (id: string, name: string, effort: string) => ({ status: "ok" as const, models: [{ id, display_name: name, default: true, effort_levels: [effort] }] });
/** A Task whose first Run is about to start there. */
const startsAt = async (at: two.Computer) => {
  if (at === two.mini) await two.busyAtHome();
  const task = await give({ labels: two.REPO });
  expect((await theRun(task)).runnerId).toBe(at.id);
  return task;
};
/** Its Run does a turn there, without a worktree, and is over. */
const works = async (task: TaskDto, at: two.Computer) => {
  const { id } = await theRun(task);
  await two.turnBegins(at, id);
  await two.turnEnds(at, id);
  await two.over(at, id);
  advance(1_000);
};
/** The runtime is turned off at home, while its Runs go on. */
const turnedOff = async (runtime: string) => {
  await two.change(two.home, { config: { open: true, disabled_runtimes: [runtime] } });
  const active = (await allRuns()).filter((run) => run.runnerId === two.home.id && run.status !== "stopped").map(({ id }) => id);
  await two.connect(two.home, { features: ["away_runs", CLAUDE_ACCOUNTS_FEATURE], active });
};

describe("a Task that is worked on on another computer than its agent's", () => {
  two.useTwoComputers();
  beforeEach(async () => {
    const features = ["away_runs", CLAUDE_ACCOUNTS_FEATURE];
    await two.change(two.home, { runtimeModels: { claude, codex } });
    await two.change(two.mini, { runtimeModels: { claude } });
    await two.connect(two.home, { features });
    await two.connect(two.mini, { features });
  });

  it("is refused what that computer does not offer, with what it does, and waits for it when it has it no more", async () => {
    const task = await give({ labels: { ...two.REPO, computer: "mini" } });
    await two.worksOn(task, two.mini);
    const refused = await api.updateTask(workspace.owner, task.ref, { model: CODEX });
    expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(`mini does not offer a model called ${CODEX}`)]);
    expect(refused.error?.message).toContain(`\n- ${FABLE}`);
    expect(refused.error?.message).not.toContain("- codex-");
    await two.change(two.mini, { runtimeModels: { claude, codex } });
    await changeTask(workspace.owner, task, { model: CODEX });
    expect(two.placed()).toEqual(["mini away"]);
    await two.turnEnds(two.mini, (await theRun(task)).id);
    await two.over(two.mini, (await theRun(task)).id);
    await two.change(two.mini, { runtimeModels: { claude, codex: { status: "ok", models: [] } } });
    await two.say(task);
    expect(await two.waits()).toEqual([["computer_unfit", "mini", "model_missing"]]);
    expect((await queued())[0]?.runtime).toBe("codex");
  });

  it("begins only where the model is", async () => {
    await two.busyAtHome();
    const task = await give({ labels: two.REPO, model: CODEX });
    expect(two.placed()).toEqual(["home"]);
    expect(await two.shownOf(task)).toEqual(["home", false, { mini: "runtime_missing" }]);
  });

  it("is refused its assignee's own model where that cannot run, and keeps the one it has", async () => {
    await two.change(two.mini, { runtimeModels: { codex } });
    const task = await give({ labels: { ...two.REPO, computer: "mini" }, model: CODEX });
    await two.worksOn(task, two.mini);
    expect((await listedFor(`?task=${task.ref}`)).body).toMatchObject({ own: null, own_offered: false });
    for (const model of ["default", null]) {
      // oxlint-disable-next-line no-await-in-loop -- one Task, asked again.
      const refused = await api.updateTask(workspace.owner, task.ref, { model });
      expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining("cannot go back to its assignee's own model: its runtime is not installed or not signed in on mini")]);
      expect(refused.error?.message).toContain(`\n- ${CODEX}`);
    }
    await orchestrator.reconcile();
    expect([(await taskNow(task)).model?.name, two.placed()]).toEqual([CODEX, []]);
    await two.change(two.mini, { runtimeModels: { claude, codex } });
    expect((await listedFor(`?task=${task.ref}`)).body.own_offered).toBe(true);
    await changeTask(workspace.owner, task, { model: "default" });
    expect([two.placed(), (await theRun(task)).runtime]).toEqual([["mini away"], "claude"]);
  });

  it("is refused the assignee's own model where its runtime is, and that model is not, unless not even its own computer lists it", async () => {
    await two.change(two.mini, { runtimeModels: { claude: onlyOpus, codex } });
    const task = await give({ labels: { ...two.REPO, computer: "mini" }, model: CODEX });
    await two.worksOn(task, two.mini);
    await own({ model: "fable", effort: "high" });
    const refused = await api.updateTask(workspace.owner, task.ref, { model: "default" });
    expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(`${FABLE} is not among the models offered on mini`)]);
    // On its own computer it is listed for the account that is the default there, and not for the computer's own sign-in.
    await two.change(two.home, { runtimeModels: { claude: onlyOpus, codex } });
    await report(OWN, { ...TEAM, catalog: claude });
    await setDefault(TEAM);
    expect((await listedFor(`?task=${task.ref}`)).body.own_offered).toBe(false);
    expect([(await api.updateTask(workspace.owner, task.ref, { model: null })).status, (await taskNow(task)).model?.name]).toEqual([400, CODEX]);
    // Typed in by the owner: no list says anything of it.
    await own({ model: "claude-next", effort: null });
    await changeTask(workspace.owner, task, { model: "default" });
    expect(two.placed()).toEqual(["mini away"]);
  });

  it("begins with the assignee's own model only where that is, chosen before or not", async () => {
    await two.change(two.mini, { runtimeModels: { claude: onlyOpus, codex } });
    await own({ model: "fable", effort: "high" });
    await two.busyAtHome();
    const task = await give({ labels: two.REPO, model: CODEX, backlog: true });
    await changeTask(workspace.owner, task, { model: "default", status: "todo" });
    const plain = await give({ labels: two.REPO });
    expect(two.placed()).toEqual(["home", "home"]);
    for (const each of [task, plain]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await two.shownOf(each)).toEqual(["home", false, { mini: "model_missing" }]);
    }
  });

  it("does not go back to a runtime that starts on its agent's own computer only, when it goes on on another", async () => {
    await two.change(two.home, { runtimeModels: { claude, codex, grok } });
    await two.change(two.mini, { runtimeModels: { claude, codex, grok } });
    await own({ runtime: "grok", model: "grok-4.7", effort: null });
    const away = await give({ labels: { ...two.REPO, computer: "mini" }, model: CODEX });
    await two.worksOn(away, two.mini);
    const refused = await api.updateTask(workspace.owner, away.ref, { model: "default" });
    expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining("its runtime cannot begin in a worktree")]);
    await changeTask(workspace.owner, await give({ labels: two.REPO, model: CODEX, backlog: true }), { model: "default", status: "todo" });
    expect(two.placed()).toEqual(["home"]);
  });

  it("does not go back to an agent that worked there on a runtime chosen for it, when its own is not there", async () => {
    await two.change(two.mini, { runtimeModels: { codex } });
    const task = await give({ labels: { ...two.REPO, computer: "mini" }, model: CODEX });
    await two.worksOn(task, two.mini);
    const other = await two.agentOn(two.mini, "codex");
    await changeTask(workspace.owner, task, { assignee: other.handle, model: null });
    const refused = await api.updateTask(workspace.owner, task.ref, { assignee: agentHandle() });
    expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining("its runtime is not installed or not signed in on mini")]);
  });

  it("waits for a place where the model is, when only that is full, and not for the model at home", async () => {
    await two.change(two.home, { runtimeModels: { claude } });
    await two.change(two.mini, { runtimeModels: { claude, codex }, config: { open: true, task_slots: 1 } });
    await two.connect(two.mini, { features: ["away_runs", CLAUDE_ACCOUNTS_FEATURE] });
    const first = await give({ labels: two.REPO, model: CODEX });
    const second = await give({ labels: two.REPO, model: CODEX });
    expect(two.placed()).toEqual(["mini away"]);
    expect(await two.waits()).toEqual([["no_task_slot", "mini"]]);
    await two.worksOn(first, two.mini);
    await orchestrator.reconcile();
    expect((await theRun(second)).runnerId).toBe(two.mini.id);
  });

  describe("when its runtime is turned off at home", () => {
    beforeEach(() => two.change(two.mini, { runtimeModels: { claude, codex } }));

    it("waits for a place on the other computer, and not for the one at home", async () => {
      await two.change(two.mini, { config: { open: true, task_slots: 1 } });
      await turnedOff("codex");
      await give({ labels: two.REPO, model: CODEX });
      await give({ labels: two.REPO, model: CODEX });
      expect([two.placed(), await two.waits()]).toEqual([["mini away"], [["no_task_slot", "mini"]]]);
    });

    it("leaves a worktree nobody worked in, and a session without one, for the other", async () => {
      const failed = await startsAt(two.home);
      await two.hasWorktree(two.home, failed, (await theRun(failed)).id);
      await two.startFails(two.home, (await theRun(failed)).id);
      const begun = await give({ labels: two.REPO, model: CODEX });
      await works(begun, two.home);
      await turnedOff("codex");
      await changeTask(workspace.owner, failed, { model: CODEX });
      advance(2 * HOUR);
      await two.say(begun);
      expect([(await theRun(failed)).runnerId, (await theRun(begun)).runnerId]).toEqual([two.mini.id, two.mini.id]);
    });

    it("stays where it was worked on, and waits until it is turned on again", async () => {
      const task = await give({ labels: { ...two.REPO, computer: "home" }, model: CODEX });
      await two.worksOn(task, two.home);
      await turnedOff("codex");
      await two.say(task);
      expect([two.placed(), await two.waits()]).toEqual([[], [["runtime_disabled", "home"]]]);
    });
  });

  it("takes a choice where the computer it names lacks the repository, and waits for that as a Task without one does", async () => {
    await two.change(two.mini, { runtimeModels: { claude, codex }, machine: { repositories: ["webapp"] } });
    const labels = { ...two.REPO, computer: "mini" };
    const plain = await give({ labels });
    const chosen = await give({ labels, model: CODEX });
    expect(await two.waits()).toEqual(Array.from({ length: 2 }, () => ["computer_unfit", "mini", "repository_missing"]));
    await two.change(two.mini, { machine: { repositories: ["pier"] } });
    await orchestrator.reconcile();
    expect([(await theRun(plain)).runtime, (await theRun(chosen)).runtime, two.placed()]).toEqual(["claude", "codex", ["mini away", "mini away"]]);
  });

  it("says that the daemon is too old where only that computer has the model", async () => {
    await two.change(two.home, { runtimeModels: { claude } });
    await two.change(two.mini, { runtimeModels: { claude, codex } });
    await two.connect(two.mini, { features: [CLAUDE_ACCOUNTS_FEATURE] });
    await give({ labels: two.REPO, model: CODEX });
    expect(await two.waits()).toEqual([["computer_unfit", "mini", "old_daemon"]]);
  });

  describe("at each point it can be at", () => {
    const THERE = "codex-gpt-6-high";
    beforeEach(async () => {
      await two.change(two.home, { runtimeModels: { claude, codex: only("gpt-6.3-astra", "GPT-6.3 Astra", "xhigh") } });
      await two.change(two.mini, { runtimeModels: { claude, codex: only("gpt-6", "GPT-6", "high") } });
    });

    // What it may be chosen, and where it then runs. A choice that is taken is never one that the Task then waits for.
    const POINTS: readonly [string, () => Promise<TaskDto>, Readonly<Record<string, "home" | "mini" | undefined>>][] = [
      ["not begun", () => give({ labels: two.REPO, backlog: true }), { [CODEX]: "home", [THERE]: "mini" }],
      ["about to start on the other computer", () => startsAt(two.mini), { [CODEX]: undefined, [THERE]: "mini" }],
      [
        "about to start there, with its worktree made",
        async () => {
          const task = await startsAt(two.mini);
          expect((await two.hasWorktree(two.mini, task, (await theRun(task)).id)).status).toBe(200);
          return task;
        },
        { [CODEX]: undefined, [THERE]: "mini" },
      ],
      [
        "not started there after all, with a worktree nobody worked in",
        async () => {
          const task = await startsAt(two.mini);
          const { id } = await theRun(task);
          await two.hasWorktree(two.mini, task, id);
          await two.startFails(two.mini, id);
          return task;
        },
        { [CODEX]: "home", [THERE]: "mini" },
      ],
      [
        "worked on there",
        async () => {
          const task = await startsAt(two.mini);
          await two.worksOn(task, two.mini);
          return task;
        },
        { [CODEX]: undefined, [THERE]: "mini" },
      ],
      ["about to start at home", () => startsAt(two.home), { [CODEX]: "home", [THERE]: undefined }],
      [
        "worked on at home, and left no worktree",
        async () => {
          const task = await startsAt(two.home);
          await works(task, two.home);
          return task;
        },
        { [CODEX]: "home", [THERE]: "mini" },
      ],
    ];
    it.each(POINTS.flatMap(([point, at, expected]) => Object.entries(expected).map(([model, where]) => ({ point, at, model, where }))))("$point: $model is taken and runs on $where, or is refused", async ({ at, model, where }) => {
      const task = await at();
      const waiting = async () => (await queued()).filter((wake) => wake.conversation?.id === task.workroom_conversation_id).map(({ reason }) => reason);
      const listed = (await listedFor(`?task=${task.ref}`)).body.models.map(({ name }) => name);
      const answer = await api.updateTask(workspace.owner, task.ref, { model, ...(task.status === "backlog" ? { status: "todo" } : {}) });
      expect([listed.includes(model), answer.status]).toEqual(where === undefined ? [false, 400] : [true, 200]);
      await orchestrator.reconcile();
      const before = (await runsFor(task)).find((run) => run.status === "starting" && run.runtime === "claude");
      if (before !== undefined) await works(task, before.runnerId === two.mini.id ? two.mini : two.home);
      if ((await waiting()).includes("backoff")) advance(2 * HOUR);
      await orchestrator.reconcile();
      if (where !== undefined) {
        const run = await theRun(task);
        expect([run.runtime, two.nameOf(run.runnerId)]).toEqual(["codex", where]);
      }
      expect(await waiting()).toEqual([]);
    });
  });
});
