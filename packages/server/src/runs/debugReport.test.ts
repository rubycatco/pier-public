import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DEBUG_REPORT_PATH, type ServerDebugReport } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { conversations, taskDecisions, tasks, wakes } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  insertTask,
  seedWorkspace,
  startRun,
  type TestActor,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { writeTraces } from "./wakeTraces.ts";

const SECRET = "the plan is to move the launch to Thursday";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let now: Date;
let stranger: TestActor;
/** The direct conversation of the owner and the agent, its first message, and a Run of the agent's there. */
let dm: { id: string; messageId: string; runId: string };
let channelRunId: string;
let channelMessageId: string;

const report = (caller: { token: string; runId?: string }, body: unknown = {}) =>
  api.call<ServerDebugReport>(caller.token, "POST", DEBUG_REPORT_PATH, {
    body,
    headers: caller.runId === undefined ? {} : { "x-pier-run-id": caller.runId },
  });

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  now = new Date();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, now: () => now }));
  stranger = await database.db.transaction((tx) => createActor(tx, "human"));

  const toAgent = await api.send(workspace.owner, `@${workspace.agent.handle}`, SECRET);
  const inChannel = await api.send(workspace.owner, `#${workspace.channelName}`, "Is the build green?");
  if (toAgent.body.message === undefined || inChannel.body.message === undefined) throw new Error("sending failed");
  channelMessageId = inChannel.body.message.id;
  const dmId = toAgent.body.message.conversation_id;
  const dmRun = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: dmId, runtime: "claude", model: "opus" }));
  const channelRun = await database.db.transaction((tx) =>
    startRun(tx, workspace, { status: "stopped", runtime: "claude", startedAt: new Date(now.getTime() - 60_000), endedAt: now }),
  );
  dm = { id: dmId, messageId: toAgent.body.message.id, runId: dmRun.id };
  channelRunId = channelRun.id;

  await writeTraces(
    database.db,
    [
      { step: "run_started", agentId: workspace.agentId, conversationId: dm.id, runId: dm.runId, deliverySeq: 1, sources: [dm.messageId] },
      { step: "failed", reason: "quota", agentId: workspace.agentId, conversationId: dm.id, runId: dm.runId, detail: { why: SECRET } },
      // A message in the public channel waits for the Run in the direct conversation: that Run stays unnamed.
      { step: "waiting", reason: "busy", agentId: workspace.agentId, conversationId: workspace.channelId, runId: dm.runId, sources: [channelMessageId] },
      { step: "turn_end", reason: "ok", agentId: workspace.agentId, conversationId: workspace.channelId, runId: channelRunId, deliverySeq: 2, turnSeq: 1 },
      { step: "failed", reason: "a reason nobody listed", agentId: workspace.agentId, conversationId: workspace.channelId, runId: channelRunId },
    ],
    now,
  );
  await database.db.insert(wakes).values({
    agentId: workspace.agentId,
    conversationId: dm.id,
    dueAt: new Date(now.getTime() + 600_000),
    reason: SECRET,
    wakeDepth: 1,
    setSeq: 1,
  });
});

describe("POST /api/debug/report", () => {
  it("names only what everyone may see, and holds no words of anyone's", async () => {
    const answer = await report({ token: workspace.runnerToken, runId: dm.runId });
    expect(answer.status).toBe(200);
    const body = answer.body;
    const text = JSON.stringify(body);

    expect(body.agent).toBe(`@${workspace.agent.handle}`);
    expect(body.current_run).toMatchObject({ id: null, conversation: "private", status: "running", runtime: "claude", model: "opus" });
    expect(body.runs).toContainEqual(
      expect.objectContaining({ id: channelRunId, conversation: `#${workspace.channelName}`, status: "stopped", failure: "other" }),
    );
    expect(body.runs).toContainEqual(expect.objectContaining({ id: null, conversation: "private", failure: "quota" }));
    expect(body.wakes).toEqual([expect.objectContaining({ number: null, conversation: "private", fired_at: null })]);

    const waiting = body.traces.find((trace) => trace.step === "waiting");
    expect(waiting).toMatchObject({ reason: "busy", conversation: `#${workspace.channelName}`, run: null });
    expect(body.traces.find((trace) => trace.step === "turn_end")).toMatchObject({ run: channelRunId, delivery_seq: 2, turn_seq: 1 });
    expect(body.traces.find((trace) => trace.step === "run_started")).toMatchObject({ conversation: "private", run: null, delivery_seq: null });

    for (const hidden of [SECRET, "Thursday", workspace.owner.handle, workspace.ownerId, dm.id, dm.messageId, dm.runId, channelMessageId]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("tells how a message in a direct conversation stands without naming it", async () => {
    const answer = await report({ token: workspace.runnerToken, runId: dm.runId }, { about: `@${workspace.owner.handle}:1` });
    expect(answer.status).toBe(200);
    expect(answer.body.about).toEqual({
      kind: "message",
      ref: "private",
      sent_at: expect.any(String),
      sent_by: "human",
      read: false,
      delivered: false,
      receipt: { received_at: null, read_at: null },
      traces: [expect.objectContaining({ step: "run_started", conversation: "private", run: null })],
    });
    const text = JSON.stringify(answer.body);
    for (const hidden of [SECRET, workspace.owner.handle, dm.id, dm.messageId, dm.runId]) expect(text).not.toContain(hidden);
  });

  it("names a message in a public channel", async () => {
    const answer = await report({ token: workspace.agent.token }, { about: `#${workspace.channelName}:1` });
    expect(answer.status).toBe(200);
    expect(answer.body.current_run).toBeNull();
    expect(answer.body.about).toMatchObject({
      kind: "message",
      ref: `#${workspace.channelName}:1`,
      traces: [expect.objectContaining({ step: "waiting", reason: "busy", run: null })],
    });
  });

  it("answers a message the agent may not see exactly as one that does not exist", async () => {
    const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private", name: "board" }, [stranger.id]));
    await api.send(stranger, "#board", SECRET);
    const seen = await report({ token: workspace.agent.token }, { about: "#board:1" });
    const missingSeq = await report({ token: workspace.agent.token }, { about: `#${workspace.channelName}:99` });
    await database.db.delete(conversations).where(eq(conversations.id, hidden.id));
    const gone = await report({ token: workspace.agent.token }, { about: "#board:1" });

    expect(seen.status).toBe(404);
    expect(seen.body).toEqual(gone.body);
    expect(seen.status).toBe(gone.status);
    expect(missingSeq.status).toBe(404);
    expect(missingSeq.error?.code).toBe(seen.error?.code);
  });

  it("answers a Task the agent may not see exactly as one that does not exist", async () => {
    const hidden = await database.db.transaction(async (tx) => {
      const board = await createConversation(tx, { kind: "private", name: "board" }, [stranger.id]);
      return insertTask(tx, stranger.id, { homeId: board.id, title: SECRET });
    });
    const seen = await report({ token: workspace.agent.token }, { about: `T-${hidden.number}` });
    await database.db.delete(tasks).where(eq(tasks.id, hidden.id));
    const gone = await report({ token: workspace.agent.token }, { about: `T-${hidden.number}` });
    expect(seen.status).toBe(404);
    expect(seen.body).toEqual(gone.body);
    expect(JSON.stringify(seen.body)).not.toContain(SECRET);
  });

  it("tells how a Task stands", async () => {
    const task = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, title: SECRET, status: "waiting", waitingOn: "approval", waitingNote: SECRET, assigneeId: workspace.agentId }),
    );
    const answer = await report({ token: workspace.agent.token }, { about: `t-${task.number}` });
    expect(answer.status).toBe(200);
    expect(answer.body.about).toEqual({
      kind: "task",
      ref: `T-${task.number}`,
      status: "waiting",
      waiting_on: "approval",
      yours: true,
      live_run: null,
      decisions: [],
    });
    expect(JSON.stringify(answer.body)).not.toContain(SECRET);
  });

  it("tells of a Task's live Run and of what was decided, without the words of either", async () => {
    const task = await database.db.transaction((tx) =>
      insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, status: "in_progress", assigneeId: workspace.agentId }),
    );
    await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroomId, status: "idle" }));
    await database.db.insert(taskDecisions).values([
      { taskId: task.id, decision: "declined", request: SECRET, decidedBy: workspace.ownerId, note: SECRET, decidedAt: new Date(now.getTime() - 60_000) },
      { taskId: task.id, decision: "approved", request: SECRET, decidedBy: workspace.ownerId, decidedAt: now },
    ]);
    const answer = await report({ token: workspace.agent.token }, { about: `T-${task.number}` });
    expect(answer.body.about).toMatchObject({
      live_run: "idle",
      decisions: [
        { decision: "declined", at: new Date(now.getTime() - 60_000).toISOString() },
        { decision: "approved", at: now.toISOString() },
      ],
    });
    expect(JSON.stringify(answer.body)).not.toContain(SECRET);
  });

  it("refuses what names neither a Task nor a message", async () => {
    const answer = await report({ token: workspace.agent.token }, { about: "#general" });
    expect(answer.status).toBe(400);
    expect(answer.error?.code).toBe("INVALID_REQUEST");
  });
});
