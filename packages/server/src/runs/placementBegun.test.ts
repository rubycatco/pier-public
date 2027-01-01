// Where a Task goes on that was begun, by its agent or another, and what counts as begun (placement.ts, T-2503).

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import { actors, runs, taskWorkspaces } from "../db/schema.ts";
import type { TestActor } from "../db/testing.ts";
import { advance, agentHandle, api, build, changeTask, database, give, MINUTE, now, orchestrator, startedOn, useOrchestrator, workspace } from "./orchestratorTesting.ts";
import { agentOn, alive, beganAway, change, type Computer, computer, connect, hasWorktree, home, mini, moveTo, over, placed, REPO, runOf, say, shownOf, startFails, turnBegins, turnEnds, useTwoComputers, waits, worksOn } from "./placementTesting.ts";

useOrchestrator();
useTwoComputers();

/** A Task the agent worked on, on `mini`. */
async function begunOnMini(): Promise<TaskDto> {
  const task = await give({ labels: { ...REPO, computer: "mini" } });
  await worksOn(task, mini);
  return changeTask(workspace.owner, task, { labels: { computer: null } });
}
const again = async (): Promise<string[]> => {
  await orchestrator.reconcile();
  expect(placed(), "it waits first").toEqual([]);
  advance(10 * MINUTE);
  await orchestrator.reconcile();
  return placed();
};
const started = async () => {
  const task = await give({ labels: { ...REPO, computer: "mini" } });
  return (await runOf(task)).id;
};

describe("a Task its agent has begun", () => {
  it("goes on where its worktree is, in its session, also when that computer was closed since", async () => {
    const task = await begunOnMini();
    const before = await runOf(task);
    await change(mini, { config: {} });
    await say(task);
    expect(startedOn).toHaveLength(1);
    expect(startedOn[0]).toMatchObject({ runnerId: mini.id, frame: { away: true, resume: `session-${before.id}` } });
  });

  it("waits for that computer while it is away, and begins nowhere else", async () => {
    const task = await begunOnMini();
    orchestrator.runnerDisconnected(mini.id);
    await say(task);
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["runner_offline", "mini"]]);
  });

  it("does not go back to a computer whose daemon would start it without its memory", async () => {
    const task = await begunOnMini();
    await connect(mini, { features: [] });
    await say(task);
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["computer_unfit", "mini", "old_daemon"]]);
  });

  it("goes back to the computer the agent was moved away from, though nobody ever opened that one", async () => {
    await change(home, { config: {} });
    await change(mini, { config: {} });
    const [begun, untouched] = [await give({ title: "Begun" }), await give({ title: "Without a worktree" })];
    placed();
    await turnEnds(home, (await runOf(untouched)).id);
    await over(home, (await runOf(untouched)).id);
    await worksOn(begun, home);

    await moveTo(mini);
    expect(await shownOf(begun), "not its own any more").toEqual(["home", true, {}]);
    await say(begun);
    expect(placed()).toEqual(["home away"]);
    await say(untouched);
    expect(placed()).toEqual(["mini"]);
  });

  it("goes along with the agent when nothing was done in the worktree", async () => {
    const task = await give();
    const run = await runOf(task);
    placed();
    await hasWorktree(home, task, run.id);
    // The daemon said that it lives, and no more.
    await alive(home, run.id);
    await over(home, run.id);
    await change(home, { config: {} });
    await moveTo(mini);
    await say(task);
    expect(placed()).toEqual(["mini"]);
  });

  it("goes back to the worktree when its first turn there was interrupted, of which the daemon said only that it began", async () => {
    const task = await give();
    const run = await runOf(task);
    placed();
    await hasWorktree(home, task, run.id);
    // A sign of life came first and put the Run to work.
    await alive(home, run.id);
    await turnBegins(home, run.id);
    // The daemon was started anew: how much the turn spent, and in which session, is never said. The next Run does not start.
    advance(1_000);
    await connect(home);
    await orchestrator.reconcile();
    expect(placed()).toEqual(["home"]);
    const failed = (await runOf(task)).id;
    await startFails(home, failed);
    expect(await beganAway(failed)).toEqual({ away: null, turnBegan: false });

    await change(home, { config: {} });
    await moveTo(mini);
    expect(await again()).toEqual(["home away"]);
  });

  it("goes on in the worktree last worked in, when several computers have one", async () => {
    const task = await begunOnMini();
    // From before there was a choice: a second worktree on the agent's own, made later and never worked in.
    await database.db.insert(taskWorkspaces).values({ taskId: task.id, runnerId: home.id, repoPath: "/src/pier", path: "/w", branch: "b", madeBy: workspace.agentId, createdAt: new Date(Date.now() + MINUTE) });
    await say(task);
    expect(placed()).toEqual(["mini away"]);
    await turnBegins(mini, (await runOf(task)).id);
    await turnEnds(mini, (await runOf(task)).id);
    await over(mini, (await runOf(task)).id);

    // A Run at home did more there since: a resumed one that only gave signs of life does not count, one that spent tokens does.
    const at = { agentId: workspace.agentId, taskId: task.id, targetConversationId: task.workroom_conversation_id, runnerId: home.id, status: "stopped", runtime: "claude", runtimeSessionId: "s", sessionStart: "resumed", startedAt: new Date(now.getTime() + 1_000), endedAt: new Date(now.getTime() + 2_000) } as const;
    const [idle] = await database.db.insert(runs).values(at).returning({ id: runs.id });
    advance(5_000);
    await say(task);
    expect(placed()).toEqual(["mini away"]);
    await over(mini, (await runOf(task)).id);
    await database.db.update(runs).set({ outputTokens: 9, startedAt: new Date(now.getTime() + 1_000) }).where(eq(runs.id, idle?.id ?? ""));
    await say(task);
    expect(placed()).toEqual(["home"]);
  });

  it("without its worktree goes back to its session's computer while that would do, and else is a new Task", async () => {
    const task = await begunOnMini();
    await database.db.delete(taskWorkspaces);
    await say(task);
    expect(placed()).toEqual(["mini away"]);
    const run = await runOf(task);
    await turnBegins(mini, run.id);
    await turnEnds(mini, run.id);
    await over(mini, run.id);
    await change(mini, { config: {} });
    await say(task);
    expect(placed()).toEqual(["home"]);
  });
});

describe("a Task that changes hands", () => {
  let bob: TestActor;
  let task: TaskDto;
  /** The agent has worked on the Task on `mini`; `bob` lives on a third computer. */
  let studio: Computer;
  beforeEach(async () => {
    studio = await computer("studio");
    await connect(studio);
    bob = await agentOn(studio);
    task = await give({ labels: { ...REPO, computer: "mini" } });
    await worksOn(task, mini);
    task = await changeTask(workspace.owner, task, { labels: { computer: null } });
  });
  const toBob = () => api.updateTask(workspace.owner, task.ref, { assignee: bob.handle });

  it("goes on in its worktree, with a session of the new agent's own", async () => {
    expect((await toBob()).status).toBe(200);
    await orchestrator.reconcile();
    expect(startedOn).toHaveLength(1);
    expect(startedOn[0]).toMatchObject({ runnerId: mini.id, frame: { agent_handle: bob.handle, away: true } });
    expect(startedOn[0]?.frame.resume).toBeUndefined();
  });

  it("is no Run away for an agent that lives there, open or not", async () => {
    await change(mini, { config: {} });
    await database.db.update(actors).set({ defaultRunnerId: mini.id }).where(eq(actors.id, bob.id));
    expect((await toBob()).status).toBe(200);
    await orchestrator.reconcile();
    expect(placed()).toEqual(["mini"]);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["is closed", () => change(mini, { config: {} }), "mini does not share new Tasks with other computers"],
    ["has the runtime turned off", () => change(mini, { config: { open: true, disabled_runtimes: ["claude"] } }), "the owner turned off its runtime on mini"],
    ["does not have the runtime", () => change(mini, { runtimeModels: {} }), "its runtime is not installed or not signed in on mini"],
    ["no longer lists the repository", () => change(mini, { machine: { repositories: [] } }), "the Task's repository is not among those listed on mini"],
  ])("is refused to an agent that cannot go where the worktree is, as that computer %s", async (_why, spoil, says) => {
    // At work, and asking something: neither is touched.
    await say(task);
    const run = await runOf(task);
    expect((await api.updateTask({ token: mini.token, runId: run.id }, task.ref, { status: "in_progress" })).status).toBe(200);
    const asked = await api.updateTask({ token: mini.token, runId: run.id }, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which port?" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    await spoil();
    const before = (await api.task(workspace.owner, task.ref)).body.task;

    const refused = await toBob();
    expect(refused.status).toBe(409);
    expect(refused.error?.message).toBe(
      `${task.ref} cannot go to @${bob.handle}: its worktree is on mini, and ${says}. Nothing was changed. Ask an owner to change that, or have @${agentHandle()} push its branch pier/${task.ref} and make another Task that names the branch.`,
    );
    expect((await api.task(workspace.owner, task.ref)).body.task).toEqual(before);
    expect((await runOf(task)).status).toBe("starting");
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["away", async () => orchestrator.runnerDisconnected(mini.id), "runner_offline"],
    ["paused", () => orchestrator.pauseRunner(mini.id, { id: "p", by: "owner", reason: "" }), "runner_paused"],
    ["full", () => change(mini, { config: { open: true, task_slots: 0 } }), "no_task_slot"],
  ])("is taken by an agent that only has to wait there, the computer being %s", async (_why, spoil, reason) => {
    await spoil();
    expect((await toBob()).status).toBe(200);
    await orchestrator.reconcile();
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([[reason, "mini"]]);
  });

  it("waits, and begins nowhere, when the computer is closed before the new agent starts", async () => {
    orchestrator.runnerDisconnected(mini.id);
    expect((await toBob()).status).toBe(200);
    await change(mini, { config: {} });
    await connect(mini);
    await orchestrator.reconcile();
    expect(placed()).toEqual([]);
    expect(await waits()).toEqual([["computer_unfit", "mini", "closed"]]);

    // The one that worked there may have it back, and goes on.
    expect((await api.updateTask(workspace.owner, task.ref, { assignee: agentHandle() })).status).toBe(200);
    await orchestrator.reconcile();
    expect(placed()).toEqual(["mini away"]);
  });

  it("is not claimed by an agent that cannot go there, once nobody has it", async () => {
    await change(mini, { config: {} });
    expect((await api.updateTask(workspace.owner, task.ref, { status: "todo", assignee: null })).status).toBe(200);
    const refused = await api.updateTask(bob, task.ref, { status: "in_progress" });
    expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining(`${task.ref} cannot go to @${bob.handle}: its worktree is on mini`)]);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "todo", assignee: null });
  });

  it("goes to a person whatever the computer", async () => {
    await change(mini, { config: {} });
    expect((await api.updateTask(workspace.owner, task.ref, { assignee: workspace.owner.handle })).status).toBe(200);
  });

  it("without a worktree is a new Task of the new agent's", async () => {
    await database.db.delete(taskWorkspaces);
    await change(mini, { config: {} });
    expect((await toBob()).status).toBe(200);
    await orchestrator.reconcile();
    expect(startedOn.map(({ runnerId }) => runnerId === studio.id || runnerId === home.id)).toEqual([true]);
  });
});

describe("a Run away that did not begin", () => {
  it("is tried again after the usual wait, on the computer where it did not fail last", async () => {
    const task = await give({ labels: { ...REPO, computer: "mini" } });
    expect(placed()).toEqual(["mini away"]);
    await changeTask(workspace.owner, task, { labels: { computer: null } });
    build({ giveUpAfterFailures: 10 });
    await connect(home);
    await connect(mini, { active: [(await runOf(task)).id] });

    await startFails(mini, (await runOf(task)).id);
    expect(await again()).toEqual(["home"]);
    expect(await shownOf(task)).toEqual(["home", false, { mini: "failed_there" }]);
    // A Run at home that failed to start leaves no session either.
    await startFails(home, (await runOf(task)).id);
    expect(await again()).toEqual(["mini away"]);
    // Repaired: there it goes on, and nothing was chosen.
    await worksOn(task, mini);
    advance(1_000);
    await say(task);
    expect(placed()).toEqual(["mini away"]);
    expect(await shownOf(task)).toEqual(["mini", true, {}]);
  });

  it("stays with the worktree the daemon had made, while that computer would do", async () => {
    const task = await give({ labels: { ...REPO, computer: "mini" } });
    placed();
    const { id } = await runOf(task);
    await hasWorktree(mini, task, id);
    await startFails(mini, id);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(placed()).toEqual(["mini away"]);

    await startFails(mini, (await runOf(task)).id);
    await change(mini, { config: {} });
    await changeTask(workspace.owner, task, { labels: { computer: null } });
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(placed()).toEqual(["home"]);
  });
});

const statusOf = async (runId: string) => (await database.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]?.status;

describe("whether a turn began in a Run", () => {
  it("is not told by a sign of life, and is by the first turn, also when that is interrupted", async () => {
    const runId = await started();
    await alive(mini, runId);
    expect([await statusOf(runId), await beganAway(runId)]).toEqual(["running", { away: true, turnBegan: false }]);
    await turnBegins(mini, runId);
    expect(await beganAway(runId)).toEqual({ away: true, turnBegan: true });
    await connect(mini);
    expect([await statusOf(runId), await beganAway(runId)]).toEqual(["failed", { away: true, turnBegan: true }]);
  });

  it("is not told by what comes after the Run ended", async () => {
    const runId = await started();
    await over(mini, runId);
    await turnBegins(mini, runId);
    await turnEnds(mini, runId);
    expect(await beganAway(runId)).toEqual({ away: true, turnBegan: false });
  });

  it("is not told by another computer, and is of a Run at home too, which is not away for it", async () => {
    const runId = await started();
    await turnBegins(home, runId);
    expect(await beganAway(runId)).toEqual({ away: true, turnBegan: false });
    const own = await give({ labels: { computer: "home" } });
    await turnBegins(home, (await runOf(own)).id);
    expect(await beganAway((await runOf(own)).id)).toEqual({ away: null, turnBegan: true });
  });
});
