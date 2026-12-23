import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  BACKGROUND_ENDED_KEPT_MS,
  type BackgroundEndedDto,
  type BackgroundOutputRequestFrame,
  type BackgroundOutputResponse,
  type BackgroundProcessDto,
  type BackgroundProcessesResponse,
  type RunsResponse,
  type ServerFrame,
} from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { tasks } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { createBackgroundRegistry } from "./backgroundRegistry.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

const processOf = (id: string, name: string): BackgroundProcessDto => ({
  id,
  name,
  agent_handle: "keel",
  command: ["pnpm", "dev"],
  cwd: "/work",
  pid: 4242,
  started_at: "2026-12-05T12:00:00.000Z",
  log_path: `/home/me/.pier/bg/keel/${name}.log`,
});

describe("background processes on the server", () => {
  it("are listed to the owner, on every machine, and stopped by asking that machine's daemon", async () => {
    const mine = await database.db.transaction(seedWorkspace);
    const theirs = await database.db.transaction(seedWorkspace);
    const sent: [string, ServerFrame][] = [];
    const connected = new Set([mine.runnerId, theirs.runnerId]);
    const registry = createBackgroundRegistry({
      db: database.db,
      send: (runnerId, frame) => {
        if (!connected.has(runnerId)) return false;
        sent.push([runnerId, frame]);
        return true;
      },
    });
    const api = apiClient(createApp({ db: database.db, isDraining: () => false, background: registry }));
    registry.reported(mine.runnerId, [processOf("p1", "web")]);
    registry.reported(theirs.runnerId, [processOf("p2", "db")]);
    const list = async (token: string) => (await api.call<BackgroundProcessesResponse>(token, "GET", "/api/background")).body.processes;
    const stop = (token: string, id: string) => api.call(token, "POST", `/api/background/${id}/stop`, { body: {} });

    // Whichever machine's row names whom, the owner manages them all; an agent uses pier bg for its own.
    expect((await list(mine.owner.token)).map((entry) => entry.id).toSorted()).toEqual(["p1", "p2"]);
    expect((await api.call(mine.agent.token, "GET", "/api/background")).error?.code).toBe("FORBIDDEN");

    expect((await stop(mine.agent.token, "p1")).error?.code).toBe("FORBIDDEN");
    expect((await stop(mine.owner.token, "p1")).status).toBe(200);
    expect(sent).toEqual([[mine.runnerId, { type: "bg:stop", id: "p1" }]]);

    // A machine whose daemon is gone has nothing to show or stop.
    connected.delete(theirs.runnerId);
    registry.disconnected(theirs.runnerId);
    expect((await list(mine.owner.token)).map((entry) => entry.id)).toEqual(["p1"]);
    expect((await stop(mine.owner.token, "p2")).error?.code).toBe("BACKGROUND_NOT_FOUND");
  });
});

const endedOf = (id: string, name: string, runId: string, end: Partial<BackgroundEndedDto> = {}): BackgroundEndedDto => ({
  id,
  name,
  agent_handle: "keel",
  run_id: runId,
  started_at: "2026-12-05T12:00:00.000Z",
  outcome: "exited",
  exit_code: 0,
  signal: null,
  ended_at: "2026-12-05T12:04:01.000Z",
  ...end,
});

/** A registry whose daemons are those `connected`, behind the HTTP API, with what they were asked. */
function served(connected: ReadonlySet<string>, options: { readonly timeoutMs?: number; readonly now?: () => number } = {}) {
  const asked: { runnerId: string; frame: BackgroundOutputRequestFrame }[] = [];
  const registry = createBackgroundRegistry({
    db: database.db,
    ...options,
    send: (runnerId, frame) => {
      if (!connected.has(runnerId) || frame.type !== "bg:output_request") return false;
      asked.push({ runnerId, frame });
      return true;
    },
  });
  const app = createApp({ db: database.db, isDraining: () => false, background: registry });
  const api = apiClient(app);
  const shown = async (actor: TestActor) => (await api.call<RunsResponse>(actor.token, "GET", "/api/runs")).body.background;
  const output = (actor: TestActor, id: string, query = "") => api.call<BackgroundOutputResponse>(actor.token, "GET", `/api/background/${id}/output${query}`);
  const cacheControl = async (actor: TestActor, id: string) =>
    (await app.request(`/api/background/${id}/output`, { headers: { authorization: `Bearer ${actor.token}` } })).headers.get("cache-control");
  return { registry, api, asked, shown, output, cacheControl };
}

async function eventually(holds: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !holds(); attempt += 1) await new Promise((wake) => setTimeout(wake, 2));
  expect(holds()).toBe(true);
}

describe("a background process in the conversation it was started in", () => {
  let workspace: Workspace;
  let runId: string;
  beforeEach(async () => {
    workspace = await database.db.transaction(seedWorkspace);
    runId = (await database.db.transaction((tx) => startRun(tx, workspace, { status: "stopped" }))).id;
  });

  it("is told to the owner with the Runs, running or ended, without its command, and to nobody else", async () => {
    const { registry, shown } = served(new Set([workspace.runnerId]));
    expect(await shown(workspace.owner)).toBeUndefined();
    const { asRun: _asRun, id: otherRun } = await database.db.transaction((tx) => startRun(tx, workspace));
    registry.reported(
      workspace.runnerId,
      [{ ...processOf("p1", "web"), run_id: runId }, processOf("p2", "from-an-older-daemon")],
      [endedOf("p3", "deploy", otherRun, { exit_code: 1 })],
    );

    const origin = { target: `#${workspace.channelName}`, home_id: workspace.channelId, tasks: [] };
    const common = { origin, agent_handle: workspace.agent.handle, runner_name: `laptop-${workspace.owner.handle}`, conversation_id: workspace.channelId, started_at: "2026-12-05T12:00:00.000Z", online: true, awaited: false };
    // The agent by the handle it has now, whatever its first one was.
    expect(await shown(workspace.owner)).toEqual([
      { id: "p1", name: "web", end: null, ...common },
      { id: "p3", name: "deploy", end: { outcome: "exited", exit_code: 1, signal: null, ended_at: "2026-12-05T12:04:01.000Z" }, ...common },
    ]);
    const admin = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    expect(await shown(admin)).toBeUndefined();
    expect(await shown(workspace.agent)).toBeUndefined();
  });

  it("links a workroom and a thread's root and reply Tasks, including closed work, only where visible", async () => {
    const { api, registry, shown } = served(new Set([workspace.runnerId]));
    const { owner, agent, channelName, channelId } = workspace;
    const channel = `#${channelName}`;
    const post = (await api.send(owner, channel, "Ship the compact layout.")).body.message;
    const thread = `${channel}:${post.conv_seq}`;
    const reply = (await api.send(owner, thread, "And its tests.")).body.message;
    const make = async (title: string, target: string, seq: number) =>
      (await api.createTask(owner, { title, from_message: { target, seq }, assignee: agent.handle })).body.task;
    const first = await make("Ship the layout", channel, post.conv_seq);
    await api.updateTask(agent, first.ref, { status: "in_progress" });
    expect((await api.updateTask(agent, first.ref, { status: "done", result: "Shipped." })).body.task.status).toBe("done");
    const second = await make("Check the layout", thread, reply.conv_seq);
    const another = (await api.send(owner, channel, "A different thread.")).body.message;
    await make("Unrelated", channel, another.conv_seq);

    // Give a Task a different audience to exercise the workroom check independently of its origin's.
    const hidden = await database.db.transaction(async (tx) => {
      const privateChannel = await createConversation(tx, { kind: "private" }, [agent.id]);
      const room = await createConversation(tx, { kind: "task", parentConversationId: privateChannel.id }, []);
      await tx.insert(tasks).values({ title: "Private", workroomConversationId: room.id, originMessageId: post.id, createdBy: agent.id });
      return room.id;
    });
    const started = (targetConversationId: string) =>
      database.db.transaction((tx) => startRun(tx, workspace, { status: "stopped", targetConversationId }));
    const inThread = await started(reply.conversation_id);
    const inTask = await started(first.workroom_conversation_id);
    const inPrivate = await started(hidden);
    registry.reported(workspace.runnerId, [
      { ...processOf("p1", "deploy"), run_id: inThread.id },
      { ...processOf("p2", "dev"), run_id: inTask.id },
      { ...processOf("p3", "secret"), run_id: inPrivate.id },
    ], [endedOf("p4", "check", inThread.id)]);
    const link = { ref: first.ref, title: first.title };
    const fromThread = { target: thread, home_id: channelId, tasks: [link, { ref: second.ref, title: second.title }] };
    expect((await shown(owner))?.map((entry) => entry.origin)).toEqual([
      fromThread, { target: first.ref, home_id: channelId, tasks: [link] }, fromThread,
    ]);
  });

  it("is not shown where another machine, or an unknown Run, is named", async () => {
    const other = await database.db.transaction(seedWorkspace);
    const { registry, shown } = served(new Set([workspace.runnerId, other.runnerId]));
    registry.reported(other.runnerId, [{ ...processOf("p1", "web"), run_id: runId }, { ...processOf("p2", "db"), run_id: "5e000000-0000-4000-8000-000000000001" }]);
    expect(await shown(workspace.owner)).toBeUndefined();
  });

  it("is not known to run once its machine went away, says how it ended when the machine is back, and is dropped after a day", async () => {
    let time = Date.parse("2026-12-05T12:01:00.000Z");
    const { registry, api, shown } = served(new Set(), { now: () => time });
    registry.reported(workspace.runnerId, [{ ...processOf("p1", "deploy"), run_id: runId }]);
    expect(await shown(workspace.owner)).toMatchObject([{ id: "p1", end: null, online: true }]);

    registry.disconnected(workspace.runnerId);
    expect(await shown(workspace.owner)).toMatchObject([{ id: "p1", end: null, online: false }]);
    // Nothing could stop it from here: the Runs page has none.
    expect((await api.call<BackgroundProcessesResponse>(workspace.owner.token, "GET", "/api/background")).body.processes).toEqual([]);

    registry.reported(workspace.runnerId, [], [endedOf("p1", "deploy", runId, { outcome: "unknown", exit_code: null, ended_at: null })]);
    expect(await shown(workspace.owner)).toMatchObject([{ id: "p1", end: { outcome: "unknown", exit_code: null, ended_at: null }, online: true }]);

    registry.disconnected(workspace.runnerId);
    time += BACKGROUND_ENDED_KEPT_MS + 1;
    expect(await shown(workspace.owner)).toBeUndefined();
  });
});

describe("what a background process wrote", () => {
  let workspace: Workspace;
  let running: BackgroundProcessDto;
  let ended: BackgroundEndedDto;
  beforeEach(async () => {
    workspace = await database.db.transaction(seedWorkspace);
    const { id } = await database.db.transaction((tx) => startRun(tx, workspace));
    running = { ...processOf("p1", "web"), run_id: id };
    ended = endedOf("p2", "deploy", id);
  });

  it("is asked of its machine for the owner each time, and never cached", async () => {
    const { registry, asked, output, cacheControl } = served(new Set([workspace.runnerId]));
    registry.reported(workspace.runnerId, [running], [ended]);

    const reading = output(workspace.owner, "p1", "?lines=1");
    await eventually(() => asked.length === 1);
    const { runnerId, frame } = asked[0] as (typeof asked)[number];
    expect(runnerId).toBe(workspace.runnerId);
    expect(frame).toMatchObject({ type: "bg:output_request", id: "p1", lines: 1 });
    registry.answered(workspace.runnerId, { type: "bg:output", request_id: frame.request_id, output: { lines: ["ready"], truncated: true } });
    const read = await reading;
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ lines: ["ready"], truncated: true, log_path: running.log_path });

    const again = output(workspace.owner, "p2");
    await eventually(() => asked.length === 2);
    expect(asked[1]?.frame).toMatchObject({ id: "p2", lines: 200 });
    registry.answered(workspace.runnerId, { type: "bg:output", request_id: asked[1]?.frame.request_id ?? "", output: { lines: [], truncated: false } });
    expect((await again).body).toEqual({ lines: [], truncated: false, log_path: null });

    const header = cacheControl(workspace.owner, "p1");
    await eventually(() => asked.length === 3);
    registry.answered(workspace.runnerId, { type: "bg:output", request_id: asked[2]?.frame.request_id ?? "", output: { lines: ["ready"], truncated: false } });
    expect(await header).toBe("no-store");
  });

  it("is refused to every agent, an admin one and the one that started it included, and its machine is not asked", async () => {
    const { registry, asked, output, cacheControl } = served(new Set([workspace.runnerId]));
    registry.reported(workspace.runnerId, [running], [ended]);
    const admin = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    for (const agent of [admin, workspace.agent]) {
      const refused = await output(agent, "p1");
      expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
      expect(await cacheControl(agent, "p1")).toBe("no-store");
      // Not whether there is such a process either.
      expect((await output(agent, "no-such")).error?.code).toBe("FORBIDDEN");
    }
    expect(asked).toEqual([]);
  });

  it("is not there when the machine has it no more, is older than the question, is away, or stays silent", async () => {
    const connected = new Set([workspace.runnerId]);
    const { registry, asked, output } = served(connected, { timeoutMs: 100 });
    registry.reported(workspace.runnerId, [running, processOf("old", "old")], [ended]);

    expect((await output(workspace.owner, "no-such")).error?.code).toBe("BACKGROUND_NOT_FOUND");
    expect((await output(workspace.owner, "old")).error?.code).toBe("BACKGROUND_NOT_FOUND");
    for (const query of ["?lines=0", "?lines=201", "?lines=x", "?path=/etc/passwd"]) expect((await output(workspace.owner, "p1", query)).error?.code).toBe("INVALID_REQUEST");
    expect(asked).toEqual([]);

    const gone = output(workspace.owner, "p2");
    await eventually(() => asked.length === 1);
    registry.answered(workspace.runnerId, { type: "bg:output", request_id: asked[0]?.frame.request_id ?? "", output: null });
    expect((await gone).error?.code).toBe("BACKGROUND_NOT_FOUND");

    // Another machine's answer is not taken: this one stays silent.
    const silent = output(workspace.owner, "p1");
    await eventually(() => asked.length === 2);
    registry.answered("another-runner", { type: "bg:output", request_id: asked[1]?.frame.request_id ?? "", output: { lines: ["not yours"], truncated: false } });
    expect((await silent).error?.code).toBe("RUNNER_UNAVAILABLE");

    const cut = output(workspace.owner, "p1");
    await eventually(() => asked.length === 3);
    registry.disconnected(workspace.runnerId);
    expect((await cut).error?.code).toBe("RUNNER_UNAVAILABLE");
    expect((await output(workspace.owner, "p1")).error?.code).toBe("RUNNER_UNAVAILABLE");
    expect(asked).toHaveLength(3);
  });
});
