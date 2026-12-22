import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { runs } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, insertTask, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { sayInWorkroom } from "../tasks/sayInWorkroom.ts";
import { listLiveRuns } from "./listLiveRuns.ts";

let database: Database;
let workspace: Workspace;
let owner: Actor;
let task: { readonly id: string; readonly workroomId: string };

beforeAll(async () => { database = await createPgliteDatabase(); });
afterAll(async () => { await database.close(); });
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  owner = { id: workspace.ownerId, kind: "human", handle: "alice", role: "owner" };
  task = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: workspace.channelId, status: "in_progress", assigneeId: workspace.agentId }));
});

const say = (senderId: string, content: string, more: { conversationId?: string; kind?: "chat" | "event" } = {}) =>
  database.db.transaction((tx) => appendMessage(tx, {
    conversationId: more.conversationId ?? task.workroomId, senderId, kind: more.kind ?? "chat", content, countsUnread: true, breaksFreshness: true,
  }));
const work = (values: Partial<typeof runs.$inferInsert> = {}) =>
  database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroomId, ...values }));
const saidBy = async (runId: string, actor: Actor = owner) => {
  const { runs: live } = await listLiveRuns(database.db, actor, { localOnly: false });
  return live.find((run) => run.id === runId)?.last_said;
};

describe("what an agent at work on a Task last said there", () => {
  it("is its newest message in the workroom, on one line, with when it was said", async () => {
    const run = await work();
    expect(await saidBy(run.id)).toBeNull();
    await say(workspace.agentId, "Reading the code.");
    const last = await say(workspace.agentId, "TL;DR: the **server** part is in [PR #696](https://example.com/696).\n\n- Next: the page");
    await say(workspace.agentId, "watches example/repo#696", { kind: "event" });
    await say(workspace.ownerId, "Thanks!");
    expect(await saidBy(run.id)).toEqual({ text: "TL;DR: the server part is in PR #696. Next: the page", at: last.createdAt.toISOString() });
  });

  it("leaves out the brief and what a reopening asks, though the agent wrote them", async () => {
    const run = await work();
    const speaker: Actor = { id: workspace.agentId, kind: "agent", handle: "keel", role: "member" };
    const ask = (content: string) => database.db.transaction((tx) => sayInWorkroom(tx, speaker, task.workroomId, content, { mentions: [], wakesAssignee: true, wakeDepth: 0 }));
    await ask("## Problem\n\nNobody can tell how far a Task is.");
    expect(await saidBy(run.id)).toBeNull();
    await say(workspace.agentId, "Fixed, in review.");
    await ask("Also cover phones.");
    expect(await saidBy(run.id)).toMatchObject({ text: "Fixed, in review." });
  });

  it("is each agent's own while two are at work in the workroom", async () => {
    const other = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }));
    const own = await work();
    const asked = await work({ taskId: null, agentId: other.id });
    await say(workspace.agentId, "Please review it.");
    expect((await saidBy(own.id))?.text).toBe("Please review it.");
    expect(await saidBy(asked.id)).toBeNull();
    await say(other.id, "Two things to fix.");
    expect((await saidBy(asked.id))?.text).toBe("Two things to fix.");
    expect((await saidBy(own.id))?.text).toBe("Please review it.");
  });

  it("is not given for a Run at rest, outside a Task's workroom, or in one the caller cannot see", async () => {
    const run = await work();
    await say(workspace.agentId, "Only for those who see this Task.");
    const stranger = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }));
    const outsider: Actor = { id: stranger.id, kind: "agent", handle: "outsider", role: "member" };
    const hideout = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId, workspace.agentId]));
    const hidden = await database.db.transaction((tx) => insertTask(tx, workspace.ownerId, { homeId: hideout.id, status: "in_progress", assigneeId: workspace.agentId }));
    const secret = await work({ taskId: hidden.id, targetConversationId: hidden.workroomId });
    await say(workspace.agentId, "A secret plan.", { conversationId: hidden.workroomId });
    expect((await saidBy(secret.id))?.text).toBe("A secret plan.");
    const seen = await listLiveRuns(database.db, outsider, { localOnly: false });
    expect(seen.runs.find(({ id }) => id === secret.id)).toMatchObject({ conversation: null, activity: null, last_said: null });
    expect(JSON.stringify(seen)).not.toContain("secret plan");

    const inChannel = await work({ taskId: null, targetConversationId: workspace.channelId });
    await say(workspace.agentId, "Hello all.", { conversationId: workspace.channelId });
    expect(await saidBy(inChannel.id)).toBeNull();

    await database.db.update(runs).set({ status: "idle" }).where(eq(runs.id, run.id));
    expect(await saidBy(run.id)).toBeNull();
  });
});
