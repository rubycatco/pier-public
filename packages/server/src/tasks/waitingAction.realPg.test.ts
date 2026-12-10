import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createBackgroundRegistry } from "../background/backgroundRegistry.ts";
import type { Database } from "../db/client.ts";
import { actors, conversationMembers } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, startRun, untilABackendWaitsForLock, type RealPgDatabase } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { createRunLogs } from "../runs/runLogs.ts";
import { createRuntimeUsage } from "../runs/runtimeUsage.ts";
import { createSideQuestions } from "../runs/sideQuestions.ts";

let real: RealPgDatabase;
let database: Database;
let memoryRoot: string;
const send = (): boolean => true;

beforeAll(async () => {
  real = await createRealPgDatabase();
  database = real.connect({ maxConnections: 6 });
  memoryRoot = await mkdtemp(join(tmpdir(), "pier-waiting-action-pg-"));
});
afterAll(async () => {
  await real.drop();
  await rm(memoryRoot, { recursive: true, force: true });
});

describe("approving what an admin agent asked, beside its Run's end", () => {
  it("locks the Task's Run before the agent's row, as a Run's end does, so neither waits for the other", async () => {
    const api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        memoryRoot,
        background: createBackgroundRegistry({ db: database.db, send }),
        runLogs: createRunLogs({ db: database.db, send, timeoutMs: 50 }),
        sideQuestions: createSideQuestions({ db: database.db, send, isRunnerOnline: () => true, sweepEveryMs: 0 }),
        runtimeUsage: createRuntimeUsage({ db: database.db, send, isRunnerOnline: () => true, readWaitMs: 50, resetWaitMs: 50 }),
      }),
    );
    const workspace = await database.db.transaction(seedWorkspace);
    const admin = await database.db.transaction(async (tx) => {
      const made = await createActor(tx, "agent", { role: "admin", defaultRunnerId: workspace.runnerId, runtime: "claude", model: "opus" });
      await tx.insert(conversationMembers).values({ conversationId: workspace.channelId, actorId: made.id });
      return made;
    });
    const created = await api.createTask(workspace.owner, { title: "Change my model", home: `#${workspace.channelName}`, assignee: admin.handle });
    const ref = created.body.task.ref;
    await api.updateTask(admin, ref, { status: "in_progress" });
    // The admin agent asks to change its own model, from the Task's Run, which then waits between turns.
    const asked = (await api.updateTask(admin, ref, { status: "waiting", waiting_on: "approval", waiting_action: { kind: "update_agent", handle: admin.handle, model: "sonnet" } }))
      .body.task;
    const run = await database.db.transaction((tx) =>
      startRun(tx, workspace, { agentId: admin.id, taskId: asked.id, targetConversationId: asked.workroom_conversation_id, status: "idle" }),
    );

    // The Run fails meanwhile: its end locks the Run's row, then updates the agent's (orchestrator.ts failRun, recordFailure).
    const ending = new pg.Client({ connectionString: real.url });
    const observer = new pg.Client({ connectionString: real.url });
    await ending.connect();
    await observer.connect();
    try {
      await ending.query("BEGIN");
      await ending.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [run.id]);
      const approving = api.decideTask(workspace.owner, ref, "approve", { waiting_event_id: asked.waiting_event_id });
      await untilABackendWaitsForLock(observer, "transactionid");
      // Had the approval locked the agent's row first, this would wait for it while it waits for the Run: a deadlock.
      await ending.query("UPDATE actors SET effort = effort WHERE id = $1", [admin.id]);
      await ending.query("COMMIT");
      const approved = await approving;
      expect(approved.status).toBe(200);
      expect(approved.body.task.status).toBe("in_progress");
    } finally {
      await ending.end();
      await observer.end();
    }
    expect((await database.db.select({ model: actors.model }).from(actors).where(eq(actors.id, admin.id)))[0]?.model).toBe("sonnet");
  });
});
