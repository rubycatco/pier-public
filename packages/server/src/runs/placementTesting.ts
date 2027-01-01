// What the tests of where a Task's Run starts share (placement.ts, T-2503): two computers, the workspace's own, `home`, and
// `mini`, with what their daemons say. On top of orchestratorTesting.ts.

import { eq } from "drizzle-orm";
import { beforeEach, expect } from "vitest";

import { AWAY_RUNS_FEATURE, type TaskDto } from "@pier/shared/protocol";

import { generateToken, hashToken } from "../auth/tokens.ts";
import { actors, runners, runs } from "../db/schema.ts";
import { createActor, joinConversation, type TestActor } from "../db/testing.ts";
import { advance, api, database, give, NO_USAGE, orchestrator, queued, runFor, startedOn, workspace } from "./orchestratorTesting.ts";

export const REPO = { repo: "pier" };
export interface Computer {
  readonly id: string;
  readonly token: string;
}
/** The agent's own computer, and another; both open and alike unless a test says otherwise. */
export let home: Computer;
export let mini: Computer;

export const catalog = { status: "ok" as const, models: [] };
export const FIT = { runtimeModels: { claude: catalog, codex: catalog }, machine: { repositories: ["pier", "webapp"] }, config: { open: true } };
export const change = (at: Computer, values: Partial<typeof runners.$inferInsert>) => database.db.update(runners).set(values).where(eq(runners.id, at.id));
export async function computer(name: string, values: Partial<typeof runners.$inferInsert> = {}): Promise<Computer> {
  const token = generateToken("pier_rnr");
  const [made] = await database.db
    .insert(runners)
    .values({ name, kind: "local_daemon", tokenHash: hashToken(token), ownerActorId: workspace.ownerId, ...FIT, ...values })
    .returning({ id: runners.id });
  return { id: made?.id ?? "", token };
}
export const connect = (at: Computer, { active = [], features = [AWAY_RUNS_FEATURE] }: { active?: string[]; features?: string[] } = {}) =>
  orchestrator.handleFrame(at.id, { type: "runner:ready", runner_version: "test", active_run_ids: active, features });
export const nameOf = (id: string): string => (id === home.id ? "home" : id === mini.id ? "mini" : id);
/** Where each Run began since last asked, and whether as away. */
export const placed = () => startedOn.splice(0).map(({ runnerId, frame }) => `${nameOf(runnerId)}${frame.away === true ? " away" : ""}`);
/** What the Task says of the computer of its last Run: which, whether away, and why none of the others. */
export const shownOf = async (task: TaskDto) => {
  const { computer: at } = (await api.task(workspace.owner, task.ref)).body.task;
  const names = await database.db.select({ id: runners.id, name: runners.name }).from(runners);
  const called = (name: string) => nameOf(names.find((each) => each.name === name)?.id ?? name);
  return at && [called(at.name), at.away, Object.fromEntries(Object.entries(at.passed_over ?? {}).map(([name, why]) => [called(name), why]))];
};
export const waits = async () =>
  (await queued()).map(({ reason, computer: named, computer_obstacle: obstacle, runner_id: at }) =>
    reason === "computer_unfit" ? [reason, named, obstacle] : [reason, nameOf(at ?? "")],
  );

export const turnBegins = (at: Computer, runId: string, seq = 1) => orchestrator.handleFrame(at.id, { type: "run:turn_start", run_id: runId, turn_seq: seq });
export const alive = (at: Computer, runId: string) => orchestrator.handleFrame(at.id, { type: "run:event", run_id: runId });
export const turnEnds = (at: Computer, runId: string, { ok = true, session = `session-${runId}` }: { ok?: boolean; session?: string } = {}) =>
  orchestrator.handleFrame(at.id, { type: "run:turn_end", run_id: runId, turn_seq: 1, outcome: ok ? "ok" : "error", usage: { ...NO_USAGE, output: 5 }, runtime_session_id: session, ...(ok ? {} : { reason: "it broke" }) });
export const over = (at: Computer, runId: string) => orchestrator.handleFrame(at.id, { type: "run:stopped", run_id: runId, reason: "idle", usage: NO_USAGE });
/** The daemon could not start it: no turn began. */
export const startFails = (at: Computer, runId: string) =>
  orchestrator.handleFrame(at.id, { type: "run:turn_end", run_id: runId, outcome: "error", usage: NO_USAGE, error_class: "start_failed", reason: "no worktree could be made" });

export const runOf = async (task: TaskDto) => {
  const run = await runFor(task);
  if (run === undefined) throw new Error(`${task.ref} has no Run`);
  return run;
};
export const hasWorktree = (at: Computer, task: TaskDto, runId: string) =>
  api.recordWorkspace({ token: at.token, runId }, task.ref, { repo_path: "/src/pier", path: `/worktrees/${task.ref}/pier`, branch: `pier/${task.ref}` });
/** The Task's Run does a turn there in a worktree, and is over. */
export async function worksOn(task: TaskDto, at: Computer): Promise<string> {
  const run = await runOf(task);
  expect(run.runnerId).toBe(at.id);
  await turnBegins(at, run.id);
  expect((await hasWorktree(at, task, run.id)).status).toBe(200);
  await turnEnds(at, run.id);
  await over(at, run.id);
  advance(1_000);
  startedOn.splice(0);
  return run.id;
}
export const say = async (task: TaskDto, text = "Go on.") => {
  expect((await api.send(workspace.owner, task.ref, { content: text, force: true })).status).toBe(201);
  await orchestrator.reconcile();
};
/** Makes `home` the busier one, so that a new Task goes to `mini` when it may. */
export const busyAtHome = async () => {
  await give({ title: "Something long" });
  expect(placed()).toEqual(["home"]);
};
export const agentOn = (at: Computer, runtime = "claude"): Promise<TestActor> =>
  database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: at.id, runtime });
    await joinConversation(tx, workspace.channelId, agent.id);
    return agent;
  });
export const moveTo = (at: Computer) => database.db.update(actors).set({ defaultRunnerId: at.id }).where(eq(actors.id, workspace.agentId));
/** Whether the Run is away, and whether a turn began in it. */
export const beganAway = async (runId: string) => (await database.db.select({ away: runs.away, turnBegan: runs.turnBegan }).from(runs).where(eq(runs.id, runId)))[0];

/** Gives each test both computers, connected. Call it once, after `useOrchestrator`. */
export function useTwoComputers(): void {
  beforeEach(async () => {
    home = { id: workspace.runnerId, token: workspace.runnerToken };
    await change(home, { name: "home", ...FIT });
    mini = await computer("mini");
    await connect(home);
    await connect(mini);
  });
}
