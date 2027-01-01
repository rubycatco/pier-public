import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ServerFrame, TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  joinConversation,
  messagesOf,
  runsOf,
  seedWorkspace,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";
import { createRunActivityRegistry, type RunActivityRegistry } from "./runActivity.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };

describe("createRunActivityRegistry", () => {
  it("keeps only the latest entry, leaves bare frames alone, and refuses older timestamps", () => {
    const registry = createRunActivityRegistry();

    expect(registry.recordEvent("r1", "run-1", {})).toBe(false);
    expect(registry.get("run-1")).toBeUndefined();

    expect(registry.recordEvent("r1", "run-1", { summary: "Thinking…", lastActivityAt: "2026-12-06T17:00:10.000Z" })).toBe(true);
    expect(registry.get("run-1")).toEqual({ summary: "Thinking…", lastActivityAt: "2026-12-06T17:00:10.000Z" });

    // Bare frame from an old daemon or idle heartbeat does not wipe what is known.
    expect(registry.recordEvent("r1", "run-1", {})).toBe(false);
    expect(registry.get("run-1")).toEqual({ summary: "Thinking…", lastActivityAt: "2026-12-06T17:00:10.000Z" });

    // Stale frame with an earlier timestamp cannot move the Run's activity backwards.
    expect(registry.recordEvent("r1", "run-1", { summary: "Old step", lastActivityAt: "2026-12-06T17:00:05.000Z" })).toBe(false);
    expect(registry.get("run-1")).toEqual({ summary: "Thinking…", lastActivityAt: "2026-12-06T17:00:10.000Z" });

    // Newer timestamp replaces the earlier summary in place.
    expect(registry.recordEvent("r1", "run-1", { summary: "Running pnpm test", lastActivityAt: "2026-12-06T17:00:15.000Z" })).toBe(true);
    expect(registry.get("run-1")).toEqual({ summary: "Running pnpm test", lastActivityAt: "2026-12-06T17:00:15.000Z" });
  });

  it("reconciles runner snapshots strictly against live at-work Runs of that runner", () => {
    const registry = createRunActivityRegistry();
    registry.recordEvent("r1", "ended-on-r1", { summary: "Editing old.ts", lastActivityAt: "2026-12-06T17:00:00.000Z" });
    registry.recordEvent("r2", "on-other-runner", { summary: "Running git status", lastActivityAt: "2026-12-06T17:00:00.000Z" });

    const changed = registry.reconcileRunner("r1", new Set(["live-on-r1"]), {
      "live-on-r1": { summary: "Running pnpm test", last_activity_at: "2026-12-06T17:01:00.000Z" },
      "fenced-run": { summary: "Should be ignored", last_activity_at: "2026-12-06T17:01:00.000Z" },
      "on-other-runner": { summary: "Hijack attempt", last_activity_at: "2026-12-06T17:05:00.000Z" },
    });

    expect(changed).toBe(true);
    expect(registry.get("ended-on-r1")).toBeUndefined();
    expect(registry.get("fenced-run")).toBeUndefined();
    expect(registry.get("live-on-r1")).toEqual({
      summary: "Running pnpm test",
      lastActivityAt: "2026-12-06T17:01:00.000Z",
    });
    expect(registry.get("on-other-runner")).toEqual({
      summary: "Running git status",
      lastActivityAt: "2026-12-06T17:00:00.000Z",
    });

    // Clearing with another runner's id leaves the owning runner's entry intact.
    expect(registry.clear("on-other-runner", "r1")).toBe(false);
    expect(registry.get("on-other-runner")).toEqual({
      summary: "Running git status",
      lastActivityAt: "2026-12-06T17:00:00.000Z",
    });
    expect(registry.clear("on-other-runner", "r2")).toBe(true);
    expect(registry.get("on-other-runner")).toBeUndefined();
  });
});

describe("live Run activity across orchestrator, /api/runs and /api/tasks", () => {
  let database: Database;
  let workspace: Workspace;
  let runActivity: RunActivityRegistry;
  let orchestrator: Orchestrator;
  let api: ApiClient;
  let sent: ServerFrame[];
  let announced: string[];
  let now: Date;

  beforeAll(async () => {
    database = await createPgliteDatabase();
  });
  afterAll(async () => {
    await database.close();
  });
  afterEach(async () => {
    await orchestrator.stop();
  });
  beforeEach(async () => {
    await emptyDatabase(database.db);
    workspace = await database.db.transaction(seedWorkspace);
    sent = [];
    announced = [];
    now = new Date("2026-12-06T17:00:00.000Z");
    runActivity = createRunActivityRegistry();
    orchestrator = createOrchestrator({
      db: database.db,
      send: (_runnerId, frame) => {
        sent.push(frame);
        return true;
      },
      onRunsChanged: () => announced.push("runs"),
      onRunActivity: ({ id, conversationId }) => announced.push(`activity of ${id} in ${conversationId}`),
      onConversationUpdated: (id) => announced.push(id),
      onTasksChanged: () => announced.push("tasks"),
      runActivity,
      config: { now: () => now, leaseMs: 600_000 },
    });
    api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        runActivity,
        onMessageSent: (message) => orchestrator.messageSent(message),
        onTaskChanged: (change) => {
          if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
          orchestrator.taskChanged();
        },
        onRunEnded: (run) => orchestrator.runEnded(run),
      }),
    );
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "runner:ready",
      runner_version: "1.0.0",
      active_run_ids: [],
    });
  });

  it("shows activity on Runs and Tasks without writing to messages, clears on turn_end, and ignores late frames while idle", async () => {
    const created = await api.createTask(workspace.owner, {
      title: "Show live step",
      assignee: workspace.agent.handle,
      brief: "Please implement it.",
    });
    expect(created.status).toBe(201);
    const task = created.body.task;
    await orchestrator.reconcile();

    const [runRow] = await runsOf(database.db);
    expect(runRow).toBeDefined();
    const runId = runRow?.id as string;
    const messagesBefore = await messagesOf(database.db, task.workroom_conversation_id);

    // Legacy empty frame still renews the lease and puts `starting` to `running`, leaving activity null.
    now = new Date("2026-12-06T17:00:05.000Z");
    announced.length = 0;
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: runId });
    expect(announced).toEqual(["runs"]);
    const afterEmpty = await api.runs(workspace.owner);
    expect(afterEmpty.body.runs).toMatchObject([
      { id: runId, status: "running", activity: null, last_activity_at: null },
    ]);

    // A second bare frame finds the lease long enough, and re-announces no unchanged UI state.
    now = new Date("2026-12-06T17:00:25.000Z");
    announced.length = 0;
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: runId });
    expect(announced).toEqual([]);
    const [renewedRow] = await database.db.select().from(runs).where(eq(runs.id, runId));
    expect(renewedRow?.leaseExpiresAt?.toISOString()).toBe("2026-12-06T17:12:05.000Z");

    // Reporting a step updates both `/api/runs` and `/api/tasks/:ref`, and stores no message.
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:event",
      run_id: runId,
      summary: "Running pnpm test",
      last_activity_at: "2026-12-06T17:00:26.000Z",
    });
    // Only what the Run is doing changed: browsers are told that, and not to read every Run again (T-1742).
    expect(announced).toEqual([`activity of ${runId} in ${task.workroom_conversation_id}`]);
    expect(await messagesOf(database.db, task.workroom_conversation_id)).toHaveLength(messagesBefore.length);
    expect((await api.runs(workspace.owner)).body.runs[0]).toMatchObject({
      id: runId,
      activity: "Running pnpm test",
      last_activity_at: "2026-12-06T17:00:26.000Z",
    });

    // Another runner claiming this run_id gets `run:stop` and cannot erase the owning runner's activity.
    await orchestrator.handleFrame("00000000-0000-4000-8000-000000000999", {
      type: "run:event",
      run_id: runId,
    });
    expect((await api.runs(workspace.owner)).body.runs[0]).toMatchObject({
      id: runId,
      activity: "Running pnpm test",
      last_activity_at: "2026-12-06T17:00:26.000Z",
    });
    expect((await api.task(workspace.owner, task.ref)).body.task.active_run).toEqual({
      id: runId,
      agent_handle: workspace.agent.handle,
      status: "running",
      activity: "Running pnpm test",
      last_activity_at: "2026-12-06T17:00:26.000Z",
      started_at: "2026-12-06T17:00:00.000Z",
      model: null,
      ending: false,
    });

    // Finishing the turn clears the step, and a late `run:event` arriving while idle cannot bring it back.
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:turn_end",
      run_id: runId,
      outcome: "ok",
      runtime_session_id: "sess-1",
      usage: NO_USAGE,
    });
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:event",
      run_id: runId,
      summary: "Stale trailing summary",
      last_activity_at: "2026-12-06T17:00:30.000Z",
    });
    expect((await api.runs(workspace.owner)).body.runs[0]).toMatchObject({
      id: runId,
      status: "idle",
      activity: null,
      last_activity_at: null,
    });
    expect((await api.task(workspace.owner, task.ref)).body.task.active_run).toBeNull();
  });

  it("restores a silent Run's timestamp from runner:ready without refreshing its lease, and hides unseen private conversations", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { handle: "outsider" }));
    const secret = await database.db.transaction(async (tx) => {
      const conv = await createConversation(tx, { kind: "private", name: "secret-room" });
      await joinConversation(tx, conv.id, workspace.owner.id);
      await joinConversation(tx, conv.id, workspace.agent.id);
      return conv;
    });

    await api.send(workspace.owner, `#${secret.name}`, `Hello @${workspace.agent.handle}`);
    await orchestrator.reconcile();
    const [runRow] = await runsOf(database.db);
    const runId = runRow?.id as string;
    const leaseAtStart = runRow?.leaseExpiresAt?.toISOString();

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: runId });

    // Reconnect 4 minutes later with a silent Run whose last runtime event was at 17:00:10Z.
    now = new Date("2026-12-06T17:04:10.000Z");
    orchestrator.runnerDisconnected(workspace.runnerId);
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "runner:ready",
      runner_version: "1.0.0",
      active_run_ids: [runId],
      received_through: { [runId]: 1 },
      run_activities: {
        [runId]: { summary: "Running pnpm test", last_activity_at: "2026-12-06T17:00:10.000Z" },
      },
    });

    const [afterReconnect] = await database.db.select().from(runs).where(eq(runs.id, runId));
    expect(afterReconnect?.leaseExpiresAt?.toISOString()).toBe(leaseAtStart);

    // Owner sees the restored summary and original silent timestamp; outsider sees neither conversation nor activity.
    expect((await api.runs(workspace.owner)).body.runs[0]).toMatchObject({
      id: runId,
      activity: "Running pnpm test",
      last_activity_at: "2026-12-06T17:00:10.000Z",
    });
    expect((await api.runs(outsider)).body.runs[0]).toMatchObject({
      id: runId,
      conversation: null,
      activity: null,
      last_activity_at: null,
    });
  });
});
