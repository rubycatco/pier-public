/** What the server does with a process started by `pier bg --wake`: whether it may wake, what its end says, and whom that wakes. */

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BackgroundProcessDto, BackgroundWakeDto, BackgroundWakeGrant, RunsResponse, ServerFrame, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createPgliteDatabase, messagesOf, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { actors, conversationMembers, conversations, runs } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { findNeeds } from "../runs/wake.ts";
import { createBackgroundRegistry, type BackgroundRegistry } from "./backgroundRegistry.ts";
import type { SettledEnd } from "./backgroundWakes.ts";

const LIMIT = 4;

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

let workspace: Workspace;
let api: ApiClient;
let registry: BackgroundRegistry;
let sent: ServerFrame[];
let said: SettledEnd[];
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  sent = [];
  said = [];
  registry = createBackgroundRegistry({ db: database.db, send: (_runnerId, frame) => sent.push(frame) > 0, onEndSaid: (each) => said.push(each), wakeDepthLimit: LIMIT });
  api = apiClient(createApp({ db: database.db, isDraining: () => false, background: registry }));
});

interface Working {
  readonly task: TaskDto;
  readonly runId: string;
  readonly room: string;
}

/** The workspace's agent at work on a Task, `depth` hops from a person's message. */
async function atWork(depth = 2): Promise<Working> {
  const task = (await api.createTask(workspace.owner, { title: "Ship the loader", assignee: workspace.agent.handle })).body.task;
  const room = task.workroom_conversation_id;
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: room, wakeDepth: depth }));
  expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  return { task, runId: run.id, room };
}

async function ask(runId: string, runnerId = workspace.runnerId) {
  await registry.wakeRequested(runnerId, { type: "bg:wake_request", request_id: "r", run_id: runId });
  const answer = sent.pop();
  if (answer?.type !== "bg:wake_answer") throw new Error("Not answered");
  return answer;
}
async function granted(runId: string): Promise<BackgroundWakeGrant> {
  const { grant, refused } = await ask(runId);
  if (grant === null) throw new Error(refused ?? "refused");
  return grant;
}

const endOf = (id: string, runId: string, grant: BackgroundWakeGrant, values: Partial<BackgroundWakeDto> = {}): BackgroundWakeDto => ({
  id, name: "check", agent_handle: "keel", run_id: runId, started_at: "2026-12-05T12:00:00.000Z", ended_at: "2026-12-05T12:12:05.000Z",
  outcome: "exited", exit_code: 1, signal: null, ...grant, reason: "rerun what failed", log_path: `/home/me/.pier/bg/keel/runs/check.${id}.log`, ...values,
});
const tell = (...ends: BackgroundWakeDto[]) => registry.endedToWake(workspace.runnerId, ends);
/** What was said of ends in the conversation. */
const linesIn = async (room: string) => (await messagesOf(database.db, room)).map(({ content }) => content).filter((content) => content.includes("background process"));
const needed = async (room: string) => (await findNeeds(database.db, LIMIT)).filter((need) => need.conversationId === room).map((need) => need.agentId);
const reported = (runId: string, wake: BackgroundWakeGrant | undefined, id = "p1"): BackgroundProcessDto => ({
  id, name: "check", agent_handle: "keel", run_id: runId, command: ["pnpm", "check"], cwd: "/work", pid: 4242,
  started_at: "2026-12-05T12:00:00.000Z", log_path: "/x.log", ...(wake === undefined ? {} : { wake }),
});
const awaited = async () => (await api.call<RunsResponse>(workspace.owner.token, "GET", "/api/runs")).body.background?.map((each) => each.awaited);

describe("the end of a process started with a wake", () => {
  it("is said once where it was started, however often the daemon tells it, and wakes the agent that started it", async () => {
    const { runId, room } = await atWork();
    const end = endOf("p1", runId, await granted(runId));
    await tell(end);
    await tell(end, end);
    await Promise.all([tell(end), tell(end)]);

    expect(await linesIn(room)).toEqual([
      "is back, as it said, now that its background process check exited with code 1 after 12 min 5 s (log: /home/me/.pier/bg/keel/runs/check.p1.log): rerun what failed",
    ]);
    expect(said).toEqual([{ conversationId: room, wakes: true }]);
    // Taken each time: the answer before may have been lost.
    expect(sent).toHaveLength(4);
    expect(sent[1]).toEqual({ type: "bg:wakes_taken", ids: ["p1", "p1"] });
    expect(await needed(room)).toEqual([workspace.agentId]);
  });

  it("says each end as far as it is known, and makes up no time nobody saw", async () => {
    const { runId, room } = await atWork();
    const grant = await granted(runId);
    await tell(
      endOf("a", runId, grant, { exit_code: null, signal: "SIGKILL" }),
      endOf("b", runId, grant, { outcome: "unknown", exit_code: null }),
      endOf("c", runId, grant, { outcome: "unknown", exit_code: null, ended_at: null }),
    );
    expect((await linesIn(room)).map((line) => line.replace(/^.*?check /, "").replace(/ \(log.*$/, ""))).toEqual([
      "was ended by SIGKILL after 12 min 5 s",
      "ended after 12 min 5 s; its exit code is not known, as Pier's daemon restarted while it ran",
      "ended, started at 2026-12-05 12:00 UTC; its exit code and when it ended are not known, as Pier's daemon was away",
    ]);
  });

  it("is a hop past the Run that started it, not past the one another end led to", async () => {
    const { runId, room } = await atWork(14);
    const [one, two] = [await granted(runId), await granted(runId)];
    expect([one.wake_depth, two.wake_depth]).toEqual([15, 15]);
    await tell(endOf("p1", runId, one));
    // The first brought it back, at hop 15, from which nothing new is granted: the second was, before.
    await database.db.update(runs).set({ wakeDepth: 15 }).where(eq(runs.id, runId));
    expect((await ask(runId)).refused).toContain("This Run is hop 15");
    await tell(endOf("p2", runId, two));
    expect(said.map(({ wakes }) => wakes)).toEqual([true, true]);
    expect((await messagesOf(database.db, room)).slice(-2).map(({ wakeDepth }) => wakeDepth)).toEqual([15, 15]);
  });

  it("starts the hops over once a person spoke, and wakes nobody when they are used up all the same", async () => {
    const { runId, room, task } = await atWork(9);
    const grant = await granted(runId);
    await tell(endOf("p1", runId, grant));
    expect((await api.send(workspace.owner, task.ref, { content: "go on", force: true })).status).toBe(201);
    await tell(endOf("p2", runId, grant));
    // As when the limit was lowered since: an own wake is not weighed again where it is handed over.
    const later = await granted(runId);
    await tell(endOf("p3", runId, { ...later, wake_depth: 16 }));
    const ends = (await messagesOf(database.db, room)).filter(({ content }) => content.includes("background process"));
    expect(ends.map(({ wakeDepth }) => wakeDepth)).toEqual([10, 1, 16]);
    expect(said.map(({ wakes }) => wakes)).toEqual([true, true, false]);
    expect(ends.at(-1)?.content).toMatch(/^does not come back as it said, .*: no person has spoken here for too many hops$/);
  });

  it("wakes nobody once the Task was closed, also when it is open again before the end is told", async () => {
    const { runId, room, task } = await atWork();
    const grant = await granted(runId);
    expect((await api.updateTask(workspace.owner, task.ref, { status: "done", result: "shipped" })).status).toBe(200);
    await tell(endOf("p1", runId, grant));
    expect((await api.updateTask(workspace.owner, task.ref, { status: "todo" })).status).toBe(200);
    const before = (await messagesOf(database.db, room)).length;
    await tell(endOf("p2", runId, grant), endOf("p1", runId, grant));

    expect((await linesIn(room)).map((line) => line.replace(/^(does not come back as it said).*: /, "$1: "))).toEqual([
      "does not come back as it said: the Task is closed",
      "does not come back as it said: the Task was closed since it started",
    ]);
    expect(await messagesOf(database.db, room)).toHaveLength(before + 1);
    expect(said.map(({ wakes }) => wakes)).toEqual([false, false]);
  });

  it("says nothing and is done with when the conversation is archived, the agent sees it no more or is archived, or the Run is another machine's", async () => {
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    const grant = await granted(run.id);
    await database.db.update(conversations).set({ archivedAt: new Date() }).where(eq(conversations.id, workspace.channelId));
    await tell(endOf("p1", run.id, grant));
    expect((await ask(run.id)).grant).toBeNull();

    await database.db.update(conversations).set({ archivedAt: null, kind: "private" }).where(eq(conversations.id, workspace.channelId));
    await database.db.delete(conversationMembers).where(eq(conversationMembers.actorId, workspace.agentId));
    await tell(endOf("p2", run.id, grant));

    const other = await database.db.transaction(seedWorkspace);
    const theirs = await database.db.transaction((tx) => startRun(tx, other));
    expect((await ask(theirs.id)).refused).toContain("not one of this machine's");
    await tell(endOf("p3", theirs.id, grant));

    const { runId, room } = await atWork();
    const last = await granted(runId);
    await database.db.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, workspace.agentId));
    await tell(endOf("p4", runId, last));

    expect(said).toEqual([]);
    expect([...(await linesIn(workspace.channelId)), ...(await linesIn(other.channelId)), ...(await linesIn(room))]).toEqual([]);
    expect(sent.flatMap((frame) => (frame.type === "bg:wakes_taken" ? frame.ids : []))).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("is refused for a closed Task before anything is started, and one that cannot be recorded is not taken", async () => {
    const { runId, task } = await atWork();
    const grant = await granted(runId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // No such day: writing the hop it is at fails, and the daemon tells it again.
    await tell(endOf("bad", runId, { ...grant, wake_depth: 2 ** 40 }), endOf("good", runId, grant));
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
    expect(sent).toEqual([{ type: "bg:wakes_taken", ids: ["good"] }]);

    expect((await api.updateTask({ token: workspace.runnerToken, runId }, task.ref, { status: "done", result: "shipped" })).status).toBe(200);
    const { grant: none, refused } = await ask(runId);
    expect(none).toBeNull();
    expect(refused).toContain(`${task.ref} is done`);
  });
});

describe("a process that runs with its wake", () => {
  it("is awaited in a Task's workroom while its agent has the Task and it was not closed since", async () => {
    const { runId, room, task } = await atWork();
    const grant = await granted(runId);
    const brings = async (agentId = workspace.agentId) => (await registry.bringsBack())(agentId, room);

    registry.reported(workspace.runnerId, [reported(runId, undefined)]);
    expect([await brings(), await awaited()]).toEqual([false, [false]]);
    registry.reported(workspace.runnerId, [reported(runId, grant)]);
    expect([await brings(), await awaited()]).toEqual([true, [true]]);
    // Its machine is away for now: nothing says that it ended.
    registry.disconnected(workspace.runnerId);
    expect(await brings()).toBe(true);
    // Only what the command left behind runs: the daemon takes the wake off it.
    registry.reported(workspace.runnerId, [reported(runId, undefined)]);
    expect(await brings()).toBe(false);

    // Handed on, it still wakes the agent that started it, and does not keep Pier from checking in on the other.
    registry.reported(workspace.runnerId, [reported(runId, grant)]);
    const other = await database.db.transaction((tx) => createActor(tx, "agent", { runtime: "claude", defaultRunnerId: workspace.runnerId }));
    expect((await api.updateTask(workspace.owner, task.ref, { assignee: other.handle })).status).toBe(200);
    expect([await brings(), await brings(other.id), await awaited()]).toEqual([false, false, [false]]);
    await tell(endOf("p1", runId, grant));
    const [line] = (await messagesOf(database.db, room)).filter(({ content }) => content.includes("background process"));
    expect(line?.sender).toBe(workspace.agent.handle);
    expect(await needed(room)).toContain(workspace.agentId);

    // Back with it, but closed in between.
    expect((await api.updateTask(workspace.owner, task.ref, { assignee: workspace.agent.handle })).status).toBe(200);
    expect(await brings()).toBe(true);
    expect((await api.updateTask(workspace.owner, task.ref, { status: "canceled" })).status).toBe(200);
    expect((await api.updateTask(workspace.owner, task.ref, { status: "todo" })).status).toBe(200);
    expect(await brings()).toBe(false);
  });
});
