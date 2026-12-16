/**
 * A Task made in the session of a Task labelled `outcome=D-n` gets that label (D-166 ④, T-893): unless its maker names
 * `outcome`, and never where it would show the label, or which Task it came from, to whoever cannot see that Task.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { MAX_TASK_LABELS, type TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createConversation, createPgliteDatabase, messagesOf, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let database: Database;
let api: ApiClient;
let workspace: Workspace;

beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type Caller = Parameters<ApiClient["createTask"]>[0];

async function make(caller: Caller, body: Record<string, unknown> = {}): Promise<TaskDto> {
  const created = await api.createTask(caller, { title: "Fix the flaky test", ...body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.task;
}

/** A Task with these labels in `home` (a target, or null for everyone), and a session of the agent working on it. */
async function sessionOf(labels: Record<string, string>, home: string | null = `#${workspace.channelName}`) {
  const task = await make(workspace.owner, { labels, home, assignee: workspace.agent.handle });
  const run = await inTx((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  return { task, run: run.asRun };
}

/** What the new Task's workroom says it was made as. */
const createdEvent = async (task: TaskDto) => (await messagesOf(database.db, task.workroom_conversation_id))[0]?.content;

describe("a Task made in the session of a Task with an outcome", () => {
  it("gets that outcome and no other label, and says where it came from", async () => {
    const { task: source, run } = await sessionOf({ outcome: "D-165", repo: "app" });

    const made = await make(run);

    expect(made.labels).toEqual({ outcome: "D-165" });
    expect(await createdEvent(made)).toBe(`Created this Task: Fix the flaky test\noutcome=D-165 comes from ${source.ref}, the Task of the session that made it.`);
    // Next to labels its maker gives.
    expect((await make(run, { labels: { phase: "two" } })).labels).toEqual({ phase: "two", outcome: "D-165" });
  });

  it("gets the outcome its maker names, or none when told to leave it out", async () => {
    const { run } = await sessionOf({ outcome: "D-165" });

    const elsewhere = await make(run, { labels: { outcome: "D-9" } });
    expect(elsewhere.labels).toEqual({ outcome: "D-9" });
    expect(await createdEvent(elsewhere)).toBe("Created this Task: Fix the flaky test");

    const unrelated = await make(run, { labels: { outcome: null, phase: "two" } });
    expect(unrelated.labels).toEqual({ phase: "two" });
    expect(await createdEvent(unrelated)).toBe("Created this Task: Fix the flaky test");
  });

  it("does not take a 21st label", async () => {
    const { run } = await sessionOf({ outcome: "D-165" });
    const labels = Object.fromEntries(Array.from({ length: MAX_TASK_LABELS }, (_, at) => [`l${at}`, "x"]));

    expect((await make(run, { labels })).labels).toEqual(labels);
  });

  it("gets nothing from a Task without an outcome, or with one that names no Doc", async () => {
    expect((await make((await sessionOf({ repo: "app" })).run)).labels).toEqual({});
    expect((await make((await sessionOf({ outcome: "launch" })).run)).labels).toEqual({});
  });

  it("follows the session's Task only: not the message it is made from, and nothing outside a Task's session", async () => {
    const { task: source, run } = await sessionOf({ outcome: "D-165" });
    const { task: other } = await sessionOf({ outcome: "D-7" });
    const said = await api.send(workspace.owner, other.ref, { content: "also fix this", force: true });
    expect(said.status).toBe(201);
    const fromOther = { target: other.ref, seq: said.body.message.conv_seq };

    expect((await make(run, { from_message: fromOther })).labels).toEqual({ outcome: "D-165" });
    const inChannel = await inTx((tx) => startRun(tx, workspace, { targetConversationId: workspace.channelId }));
    expect((await make(inChannel.asRun, { from_message: fromOther })).labels).toEqual({});
    expect((await make(workspace.agent, { home: `#${workspace.channelName}` })).labels).toEqual({});
    expect(source.labels).toEqual({ outcome: "D-165" });
  });
});

describe("who may learn of the outcome a Task inherits", () => {
  it("in a private Home: a Task made there gets it, one made with another Home does not, and does not name the Task", async () => {
    const { owner, agent } = workspace;
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const { task: source, run } = await sessionOf({ outcome: "D-165" }, `#${room.name}`);
    const direct = await api.send(owner, `@${agent.handle}`, { content: "hello", force: true });
    expect(direct.status).toBe(201);
    const fromDirect = { target: `@${owner.handle}`, seq: direct.body.message.conv_seq };

    // In the same Home: the session's own default, or named.
    const here = await make(run);
    expect(here.home).toMatchObject({ id: room.id });
    expect(here.labels).toEqual({ outcome: "D-165" });
    expect((await make(run, { home: `#${room.name}` })).labels).toEqual({ outcome: "D-165" });

    // Anywhere else: as if the session's Task had no outcome.
    const elsewhere = [
      await make(run, { home: null }),
      await make(run, { home: `#${workspace.channelName}` }),
      await make(run, { home: `@${owner.handle}` }),
      await make(run, { from_message: fromDirect }),
    ];
    for (const made of elsewhere) {
      expect(made.home?.id).not.toBe(room.id);
      expect(made.labels).toEqual({});
      expect(await createdEvent(made)).toBe("Created this Task: Fix the flaky test");
      expect(await createdEvent(made)).not.toContain(source.ref);
    }
  });

  it("from a Task everyone sees: in any Home", async () => {
    const { run } = await sessionOf({ outcome: "D-165" }, null);
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));

    expect((await make(run)).labels).toEqual({ outcome: "D-165" });
    expect((await make(run, { home: `#${room.name}` })).labels).toEqual({ outcome: "D-165" });
    expect((await make(run, { home: `#${workspace.channelName}` })).labels).toEqual({ outcome: "D-165" });
  });
});
