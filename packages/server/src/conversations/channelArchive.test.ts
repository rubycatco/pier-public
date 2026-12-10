import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  RUN_ID_HEADER,
  type ArchiveChannelResponse,
  type ChannelsResponse,
  type SearchResponse,
  type ServerFrame,
  type ThreadsResponse,
  type UnarchiveChannelResponse,
  type WakesResponse,
} from "@pier/shared/protocol";

import { diskStore } from "../attachments/store.ts";

import type { Database } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, readStates, runs, wakes } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createPgliteDatabase,
  emptyDatabase,
  seedWorkspace,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "../runs/orchestrator.ts";
import { createWaitingWakesRegistry } from "../runs/waitingWakes.ts";
import { findNeeds } from "../runs/wake.ts";
import { fireDueWakes } from "../wakes/wakes.ts";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
let orchestrator: Orchestrator;
let frames: ServerFrame[];
let now: Date;
let channelsChangedForIds: string[];
let attachmentRoot: string;

function build(): void {
  frames = [];
  channelsChangedForIds = [];
  now = new Date("2026-12-09T06:00:00.000Z");
  const waitingWakes = createWaitingWakesRegistry();
  orchestrator = createOrchestrator({
    db: database.db,
    send: (_runnerId, frame) => {
      frames.push(frame);
      return true;
    },
    config: { now: () => now },
    waitingWakes,
  });
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      now: () => now,
      attachmentStore: diskStore(attachmentRoot),
      onMessageSent: (message) => orchestrator.messageSent(message),
      onTaskChanged: (change) => {
        if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
        orchestrator.taskChanged();
      },
      onRunEnded: (run) => orchestrator.runEnded(run),
      onChannelArchivedChanged: (conversationId) => channelsChangedForIds.push(conversationId),
      waitingWakes,
      isRunnerOnline: () => true,
      runnerPauses: orchestrator,
    }),
  );
}

beforeAll(async () => {
  database = await createPgliteDatabase();
  attachmentRoot = await mkdtemp(join(tmpdir(), "pier-archive-test-"));
});
afterAll(async () => {
  await database.close();
  await rm(attachmentRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  build();
  await orchestrator.handleFrame(workspace.runnerId, {
    type: "runner:ready",
    runner_version: "test",
    active_run_ids: [],
  });
});
afterEach(async () => {
  await orchestrator.stop();
});

const archive = (id: string, as: { token: string } = workspace.owner) =>
  api.call<ArchiveChannelResponse>(as.token, "POST", `/api/channels/${encodeURIComponent(id)}/archive`);

const unarchive = (id: string, body?: { name?: string }, as: { token: string } = workspace.owner) =>
  api.call<UnarchiveChannelResponse>(
    as.token,
    "POST",
    `/api/channels/${encodeURIComponent(id)}/unarchive`,
    body === undefined ? {} : { body },
  );

describe("channel archiving and unarchiving", () => {
  it("restricts archive and unarchive to human owners on visible channels, addressed by UUID only", async () => {
    const memberHuman = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const adminAgent = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    const hiddenPrivate = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "secret-hidden" }, [memberHuman.id]),
    );
    const dm = await api.send(workspace.owner, `@${workspace.agent.handle}`, "hello dm");
    expect(dm.status).toBe(201);

    // Non-owner human, member agent, and admin agent are all refused with 403.
    expect((await archive(workspace.channelId, memberHuman)).status).toBe(403);
    expect((await archive(workspace.channelId, workspace.agent)).status).toBe(403);
    expect((await archive(workspace.channelId, adminAgent)).status).toBe(403);
    expect((await unarchive(workspace.channelId, undefined, memberHuman)).status).toBe(403);
    expect((await unarchive(workspace.channelId, undefined, adminAgent)).status).toBe(403);

    // Channel names (non-UUID), non-channel conversations (DM), and invisible private channels answer 404.
    expect((await archive(workspace.channelName)).status).toBe(404);
    expect((await archive(`#${workspace.channelName}`)).status).toBe(404);
    expect((await archive(dm.body.message.conversation_id)).status).toBe(404);
    expect((await archive(hiddenPrivate.id)).status).toBe(404);
    expect((await unarchive(hiddenPrivate.id)).status).toBe(404);
    expect((await archive("00000000-0000-4000-8000-000000000999")).status).toBe(404);

    // Owner succeeds on visible public channel and is idempotent on repeat calls.
    const first = await archive(workspace.channelId);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.channel).toEqual({
      id: workspace.channelId,
      name: workspace.channelName,
      private: false,
      archived_at: now.toISOString(),
    });
    expect(channelsChangedForIds).toEqual([workspace.channelId]);

    const second = await archive(workspace.channelId);
    expect(second.status).toBe(200);
    expect(second.body.channel.archived_at).toBe(now.toISOString());
    const archiveEvents = (await api.read(workspace.owner, workspace.channelId)).body.messages.filter(
      (m) => m.kind === "event" && m.content.startsWith("archived "),
    );
    expect(archiveEvents).toHaveLength(1);
    const [storedEvent] = await database.db.select().from(messages).where(eq(messages.id, archiveEvents[0]!.id));
    expect(storedEvent).toMatchObject({ countsUnread: false, breaksFreshness: false, wakeDepth: 0 });
  });

  it("hides archived channels from default list, inbox, and wakes; blocks writes; preserves history & state; and restores on unarchive", async () => {
    const channel = `#${workspace.channelName}`;
    // Configure watching, pin, guide, thread, and an unread mention before archiving.
    expect((await api.watch(workspace.owner, channel, true, workspace.agent.handle)).status).toBe(200);
    expect(
      (await api.call(workspace.owner.token, "POST", `/api/conversations/${workspace.channelId}/pin`, { body: { pinned: true } }))
        .status,
    ).toBe(200);
    const doc = await api.createDoc(workspace.owner, { title: "Ops guide", content: "Rules", home: channel });
    expect(doc.status).toBe(201);
    expect((await api.setGuide(workspace.owner, channel, doc.body.doc.ref)).status).toBe(200);

    const rootMsg = await api.send(workspace.owner, channel, `topic for @${workspace.agent.handle}`);
    expect(rootMsg.status).toBe(201);
    const seq = rootMsg.body.message.conv_seq;
    const reply = await api.send(workspace.owner, `${channel}:${seq}`, "thread reply before archive");
    expect(reply.status).toBe(201);
    const threadId = reply.body.message.conversation_id;

    // Before archiving, agent has a pending wake need in the channel.
    expect((await findNeeds(database.db, 4)).some((need) => need.conversationId === workspace.channelId)).toBe(true);

    // Archive the channel.
    expect((await archive(workspace.channelId)).status).toBe(200);

    // 1. Disappears from default GET /api/channels and inbox; appears in ?archived=include with UUID target and pinned_at: null.
    expect((await api.channels(workspace.owner)).body.channels.find((c) => c.id === workspace.channelId)).toBeUndefined();
    const withArchived = await api.call<ChannelsResponse>(workspace.owner.token, "GET", "/api/channels?archived=include");
    expect(withArchived.status).toBe(200);
    const listedArchived = withArchived.body.channels.find((c) => c.id === workspace.channelId);
    expect(listedArchived).toMatchObject({
      id: workspace.channelId,
      name: workspace.channelName,
      target: workspace.channelId,
      archived_at: now.toISOString(),
      pinned_at: null,
      guide: { doc: doc.body.doc.ref },
    });
    const inbox = await api.inbox(workspace.agent);
    expect(inbox.body.entries.some((e) => e.conversation.id === workspace.channelId || e.conversation.id === threadId)).toBe(
      false,
    );

    // 2. Wakes nobody while archived.
    expect(await findNeeds(database.db, 4)).toEqual([]);

    // 3. Writes to channel and threads (by UUID and <channelId>:<seq>) are refused with 409 CONVERSATION_ARCHIVED.
    expect((await api.send(workspace.owner, workspace.channelId, "nope")).error?.code).toBe("CONVERSATION_ARCHIVED");
    expect((await api.send(workspace.owner, threadId, "nope")).error?.code).toBe("CONVERSATION_ARCHIVED");
    expect((await api.send(workspace.owner, `${workspace.channelId}:${seq}`, "nope")).error?.code).toBe("CONVERSATION_ARCHIVED");
    expect((await api.watch(workspace.owner, workspace.channelId, false, workspace.agent.handle)).error?.code).toBe(
      "CONVERSATION_ARCHIVED",
    );
    expect(
      (await api.call(workspace.owner.token, "POST", `/api/conversations/${workspace.channelId}/pin`, { body: { pinned: true } }))
        .status,
    ).toBe(400);
    expect(
      (
        await api.call(
          workspace.owner.token,
          "POST",
          `/api/attachments?to=${encodeURIComponent(workspace.channelId)}&name=a.txt`,
          { body: "hello", headers: { "content-type": "text/plain" } },
        )
      ).error?.code,
    ).toBe("CONVERSATION_ARCHIVED");
    expect(
      (
        await api.call(workspace.owner.token, "POST", `/api/attachments?to=${encodeURIComponent(threadId)}&name=a.txt`, {
          body: "hello",
          headers: { "content-type": "text/plain" },
        })
      ).error?.code,
    ).toBe("CONVERSATION_ARCHIVED");
    expect((await api.createTask(workspace.owner, { title: "New", home: workspace.channelId })).error?.code).toBe(
      "CONVERSATION_ARCHIVED",
    );
    expect(
      (await api.createTask(workspace.owner, { title: "From msg", from_message: { target: workspace.channelId, seq } })).error
        ?.code,
    ).toBe("CONVERSATION_ARCHIVED");
    expect((await api.createDoc(workspace.owner, { title: "New doc", content: "x", home: workspace.channelId })).error?.code).toBe(
      "CONVERSATION_ARCHIVED",
    );

    // 4. History & threads are readable by UUID, with thread UUID targets and archived_at populated.
    const history = await api.read(workspace.owner, workspace.channelId);
    expect(history.status).toBe(200);
    expect(history.body.conversation).toMatchObject({
      id: workspace.channelId,
      target: workspace.channelId,
      archived_at: now.toISOString(),
    });
    const threadsRes = await api.call<ThreadsResponse>(
      workspace.owner.token,
      "GET",
      `/api/conversations/${workspace.channelId}/threads`,
    );
    expect(threadsRes.status).toBe(200);
    expect(threadsRes.body.threads).toEqual([
      expect.objectContaining({ seq, target: threadId, replies: 1 }),
    ]);
    const threadHistory = await api.read(workspace.owner, threadId);
    expect(threadHistory.status).toBe(200);
    expect(threadHistory.body.conversation).toMatchObject({
      id: threadId,
      target: threadId,
      archived_at: now.toISOString(),
    });

    // 5. Membership, watch_from_seq, thread following, and guide_doc_id remain intact in DB.
    const members = await database.db
      .select()
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, workspace.channelId));
    expect(members.find((m) => m.actorId === workspace.agentId)?.watchFromSeq).not.toBeNull();
    const [convRow] = await database.db.select().from(conversations).where(eq(conversations.id, workspace.channelId));
    expect(convRow?.guideDocId).toBe(doc.body.doc.id);
    const [threadFollow] = await database.db.select().from(readStates).where(eq(readStates.targetId, threadId));
    expect(threadFollow?.following).toBe(true);

    // 6. Existing Doc with archived Home still works and its `home.target` is the archived channel UUID.
    const docRead = await api.call<{ doc: { home: { id: string; target: string; archived_at?: string } } }>(
      workspace.owner.token,
      "GET",
      `/api/docs/${doc.body.doc.ref}`,
    );
    expect(docRead.status).toBe(200);
    expect(docRead.body.doc.home).toMatchObject({
      id: workspace.channelId,
      target: workspace.channelId,
      archived_at: now.toISOString(),
    });

    // 7. Unarchive restores channel, clears archived_at, writes non-waking event, and resumes unhandled pre-archive mention wakes.
    const restored = await unarchive(workspace.channelId);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.channel).toEqual({
      id: workspace.channelId,
      name: workspace.channelName,
      private: false,
      former_names: [],
      archived_at: null,
    });
    expect((await api.channels(workspace.owner)).body.channels.find((c) => c.id === workspace.channelId)?.target).toBe(
      channel,
    );
    // Unhandled pre-archive mention resumes scheduling after unarchive.
    expect((await findNeeds(database.db, 4)).some((need) => need.conversationId === workspace.channelId)).toBe(true);
    // Repeated unarchive is idempotent, but refuses a different replacement name when already open.
    expect((await unarchive(workspace.channelId)).status).toBe(200);
    expect((await unarchive(workspace.channelId, { name: "other-name" })).status).toBe(400);
  });

  it("fences active Runs in the channel and its threads, drops retries, cancels future and already-due wakes, and leaves Home Tasks running", async () => {
    const channel = `#${workspace.channelName}`;
    const threadAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
    );
    const taskAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
    );
    // 1. Start an active Run in the channel by mentioning workspace.agent, and a second Run in a thread by mentioning threadAgent.
    const msg = await api.send(workspace.owner, channel, `please check @${workspace.agent.handle}`);
    expect(msg.status).toBe(201);
    const threadMsg = await api.send(
      workspace.owner,
      `${channel}:${msg.body.message.conv_seq}`,
      `follow up @${threadAgent.handle}`,
    );
    expect(threadMsg.status).toBe(201);
    const threadId = threadMsg.body.message.conversation_id;

    // 2. Create a Task with this channel as Home and origin message, assigned to taskAgent.
    const createdTask = await api.createTask(workspace.owner, {
      title: "Keep running after archive",
      assignee: taskAgent.handle,
      from_message: { target: channel, seq: msg.body.message.conv_seq },
    });
    expect(createdTask.status, JSON.stringify(createdTask.body)).toBe(201);
    const taskRef = createdTask.body.task.ref;
    const taskConvId = createdTask.body.task.workroom_conversation_id;

    await orchestrator.reconcile();
    const channelRunStart = frames.find(
      (f): f is Extract<ServerFrame, { type: "run:start" }> =>
        f.type === "run:start" && f.agent_handle === workspace.agent.handle,
    );
    const threadRunStart = frames.find(
      (f): f is Extract<ServerFrame, { type: "run:start" }> =>
        f.type === "run:start" && f.agent_handle === threadAgent.handle,
    );
    const taskRunStart = frames.find(
      (f): f is Extract<ServerFrame, { type: "run:start" }> =>
        f.type === "run:start" && f.agent_handle === taskAgent.handle && f.task_ref === taskRef,
    );
    expect(channelRunStart).toBeDefined();
    expect(threadRunStart).toBeDefined();
    expect(taskRunStart).toBeDefined();
    const channelRunId = channelRunStart!.run_id;
    const threadRunId = threadRunStart!.run_id;
    const taskRunId = taskRunStart!.run_id;
    // Suppress unused variable by verifying taskRunRow targets the Task workroom.
    expect((await database.db.select().from(runs).where(eq(runs.id, taskRunId)))[0]?.targetConversationId).toBe(taskConvId);

    // Insert a failed Run with pending retry_through in the channel to ensure archive drops retries.
    const [failedRetryRun] = await database.db
      .insert(runs)
      .values({
        agentId: workspace.agentId,
        runnerId: workspace.runnerId,
        targetConversationId: workspace.channelId,
        status: "failed",
        retryThrough: 1,
        failureReason: "boom",
      })
      .returning({ id: runs.id });

    // 3. Set wakes: already-due + future in channel, future in thread, future in Task workroom.
    const dueWake = await api.call<{ wake: { number: number } }>(workspace.runnerToken, "POST", "/api/wakes", {
      body: { in_seconds: 60, reason: "already due" },
      headers: { [RUN_ID_HEADER]: channelRunId },
    });
    expect(dueWake.status, JSON.stringify(dueWake.body)).toBe(201);
    const futureWake = await api.call<{ wake: { number: number } }>(workspace.runnerToken, "POST", "/api/wakes", {
      body: { in_seconds: 600, reason: "future wake" },
      headers: { [RUN_ID_HEADER]: channelRunId },
    });
    expect(futureWake.status, JSON.stringify(futureWake.body)).toBe(201);
    const threadWake = await api.call<{ wake: { number: number } }>(workspace.runnerToken, "POST", "/api/wakes", {
      body: { in_seconds: 600, reason: "thread wake" },
      headers: { [RUN_ID_HEADER]: threadRunId },
    });
    expect(threadWake.status, JSON.stringify(threadWake.body)).toBe(201);
    const taskWake = await api.call<{ wake: { number: number } }>(workspace.runnerToken, "POST", "/api/wakes", {
      body: { in_seconds: 300, reason: "check task" },
      headers: { [RUN_ID_HEADER]: taskRunId },
    });
    expect(taskWake.status, JSON.stringify(taskWake.body)).toBe(201);

    // Advance clock past `dueWake` WITHOUT firing it yet so it is already due-but-unfired when archive runs.
    now = new Date(now.getTime() + 120_000);
    frames.length = 0;

    // Archive the channel!
    const archived = await archive(workspace.channelId);
    expect(archived.status).toBe(200);

    // Channel and thread Runs are fenced in DB and `run:stop` was sent to the daemon; retryThrough is dropped; Task Run is untouched.
    const [channelRunRow] = await database.db.select().from(runs).where(eq(runs.id, channelRunId));
    const [threadRunRow] = await database.db.select().from(runs).where(eq(runs.id, threadRunId));
    const [failedRetryRow] = await database.db.select().from(runs).where(eq(runs.id, failedRetryRun!.id));
    const [taskRunRow] = await database.db.select().from(runs).where(eq(runs.id, taskRunId));
    expect(channelRunRow?.status).toBe("fenced");
    expect(threadRunRow?.status).toBe("fenced");
    expect(failedRetryRow?.retryThrough).toBeNull();
    expect(taskRunRow?.status).toBe("starting");
    expect(frames.some((f) => f.type === "run:stop" && f.run_id === channelRunId)).toBe(true);
    expect(frames.some((f) => f.type === "run:stop" && f.run_id === threadRunId)).toBe(true);
    expect(frames.some((f) => f.type === "run:stop" && f.run_id === taskRunId)).toBe(false);

    // Due, future, and thread wakes are canceled silently (freeing quota); Task wake stays pending.
    const allWakes = await database.db.select().from(wakes);
    expect(allWakes.find((w) => w.wakeNumber === dueWake.body.wake.number)?.canceledAt).not.toBeNull();
    expect(allWakes.find((w) => w.wakeNumber === futureWake.body.wake.number)?.canceledAt).not.toBeNull();
    expect(allWakes.find((w) => w.wakeNumber === threadWake.body.wake.number)?.canceledAt).not.toBeNull();
    expect(allWakes.find((w) => w.wakeNumber === taskWake.body.wake.number)?.canceledAt).toBeNull();
    expect(await fireDueWakes(database.db, now)).toEqual([]);

    const listedWakes = await api.call<WakesResponse>(taskAgent.token, "GET", "/api/wakes");
    expect(listedWakes.body.wakes.map((w) => w.number)).toEqual([taskWake.body.wake.number]);

    // Task can still be claimed and completed after Home channel is archived; projection into archived channel's thread is skipped.
    const threadMsgsBefore = (await api.read(workspace.owner, threadId)).body.messages.length;
    const claimRes = await api.call(workspace.runnerToken, "PATCH", `/api/tasks/${taskRef}`, {
      body: { status: "in_progress" },
      headers: { [RUN_ID_HEADER]: taskRunId },
    });
    expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);
    const doneRes = await api.call(workspace.runnerToken, "PATCH", `/api/tasks/${taskRef}`, {
      body: { status: "done", result: "Finished cleanly after archive." },
      headers: { [RUN_ID_HEADER]: taskRunId },
    });
    expect(doneRes.status, JSON.stringify(doneRes.body)).toBe(200);
    expect((await api.read(workspace.owner, threadId)).body.messages).toHaveLength(threadMsgsBefore);
  });

  it("isolates old private #ops from a newly created public #ops (reads, writes, threads, search, and rename-on-unarchive)", async () => {
    const outsider = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const oldMember = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const oldOps = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "ops" }, [workspace.ownerId, oldMember.id]),
    );
    // Give old private #ops a former name before archiving.
    expect(
      (await api.call(workspace.owner.token, "PATCH", "/api/channels/ops", { body: { name: "ops-v2" } })).status,
    ).toBe(200);
    expect(
      (await api.call(workspace.owner.token, "PATCH", "/api/channels/ops-v2", { body: { name: "ops" } })).status,
    ).toBe(200);

    const secretRoot = await api.send(workspace.owner, "#ops", "PRIVATE_OPS_SECRET root");
    expect(secretRoot.status).toBe(201);
    const rootSeq = secretRoot.body.message.conv_seq;
    const secretReply = await api.send(oldMember, `#ops:${rootSeq}`, "PRIVATE_OPS_SECRET thread reply");
    expect(secretReply.status).toBe(201);
    const oldThreadId = secretReply.body.message.conversation_id;

    // 1. Archive old private #ops, then create a brand-new public #ops (plus claim former name #ops-v2 elsewhere).
    expect((await archive(oldOps.id)).status).toBe(200);
    const newPublicOps = await api.call<{ channel: { name: string } }>(
      workspace.owner.token,
      "POST",
      "/api/channels",
      { body: { name: "ops", private: false } },
    );
    expect(newPublicOps.status, JSON.stringify(newPublicOps.body)).toBe(201);
    const newPublicOpsId = (await api.read(outsider, "#ops")).body.conversation.id;
    expect(newPublicOpsId).not.toBe(oldOps.id);
    expect(
      (await api.call(workspace.owner.token, "POST", "/api/channels", { body: { name: "ops-v2", private: false } }))
        .status,
    ).toBe(201);

    // 2. Old member writing to old UUID or old <oldId>:<seq> is refused with 409 and never writes to new public #ops.
    expect((await api.send(oldMember, oldOps.id, "late secret")).error?.code).toBe("CONVERSATION_ARCHIVED");
    expect((await api.send(oldMember, oldThreadId, "late thread secret")).error?.code).toBe("CONVERSATION_ARCHIVED");
    expect((await api.send(oldMember, `${oldOps.id}:${rootSeq}`, "late thread secret 2")).error?.code).toBe(
      "CONVERSATION_ARCHIVED",
    );
    expect((await api.read(outsider, "#ops")).body.messages.filter((m) => m.kind === "chat")).toEqual([]);

    // 3. Outsider can see new public #ops, but CANNOT read old private #ops by UUID, list it, view its threads, or search it.
    expect((await api.read(outsider, oldOps.id)).status).toBe(404);
    expect((await api.read(outsider, oldThreadId)).status).toBe(404);
    expect((await api.read(outsider, `${oldOps.id}:${rootSeq}`)).status).toBe(404);
    expect(
      (await api.call(outsider.token, "GET", `/api/conversations/${oldOps.id}/threads`)).status,
    ).toBe(404);
    const outsiderList = await api.call<ChannelsResponse>(outsider.token, "GET", "/api/channels?archived=include");
    expect(outsiderList.body.channels.some((c) => c.id === oldOps.id)).toBe(false);
    const outsiderSearch = await api.call<SearchResponse>(outsider.token, "GET", "/api/search?q=PRIVATE_OPS_SECRET");
    expect(outsiderSearch.body.results).toEqual([]);

    // 4. Old member CAN read old private #ops & thread by UUID, and search returns immutable UUID targets with archived_at.
    expect((await api.read(oldMember, oldOps.id)).status).toBe(200);
    expect((await api.read(oldMember, oldThreadId)).status).toBe(200);
    const memberSearch = await api.call<SearchResponse>(oldMember.token, "GET", "/api/search?q=PRIVATE_OPS_SECRET");
    expect(memberSearch.body.results).toHaveLength(2);
    expect(memberSearch.body.results.map((r) => [r.conversation.id, r.conversation.target, r.conversation.archived_at !== undefined]).toSorted()).toEqual(
      [
        [oldOps.id, oldOps.id, true],
        [oldThreadId, oldThreadId, true],
      ].toSorted(),
    );

    // 5. Unarchiving old #ops under its original name is refused (new public #ops holds it),
    //    and unarchiving under a replacement name succeeds while dropping claimed former names (#ops, #ops-v2).
    const conflict = await unarchive(oldOps.id);
    expect(conflict.status).toBe(400);
    const renamedRestore = await unarchive(oldOps.id, { name: "ops-legacy" });
    expect(renamedRestore.status, JSON.stringify(renamedRestore.body)).toBe(200);
    expect(renamedRestore.body.channel).toEqual({
      id: oldOps.id,
      name: "ops-legacy",
      private: true,
      former_names: [],
      archived_at: null,
    });
    // New public #ops is completely unaffected; old private channel is restored as #ops-legacy.
    expect((await api.read(outsider, "#ops")).body.conversation.id).toBe(newPublicOpsId);
    expect((await api.read(outsider, "#ops-legacy")).status).toBe(404);
    expect((await api.read(oldMember, "#ops-legacy")).body.conversation.id).toBe(oldOps.id);
    const restoreEvent = (await api.read(oldMember, "#ops-legacy")).body.messages.at(-1);
    expect(restoreEvent).toMatchObject({ kind: "event", content: "unarchived #ops as #ops-legacy" });
  });

  it("prevents non-member owner from discovering or archiving an invisible private channel", async () => {
    const otherHuman = await database.db.transaction((tx) => createActor(tx, "human", { role: "member" }));
    const privateConv = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "private", name: "solo" }, [otherHuman.id]),
    );

    expect((await archive(privateConv.id)).status).toBe(404);
    // Verify channel was NOT archived.
    const [row] = await database.db.select().from(conversations).where(eq(conversations.id, privateConv.id));
    expect(row?.archivedAt).toBeNull();
    // Ensure owner cannot see it even in ?archived=include.
    const listed = await api.call<ChannelsResponse>(workspace.owner.token, "GET", "/api/channels?archived=include");
    expect(listed.body.channels.some((c) => c.id === privateConv.id)).toBe(false);
    // Suppress unused import lint on `actors` by verifying owner actor exists.
    const [ownerRow] = await database.db.select().from(actors).where(eq(actors.id, workspace.ownerId));
    expect(ownerRow?.role).toBe("owner");
  });

  it("keeps Docs, non-assignee Task mentions, and Doc-origin Task projections running after their Home channel is archived", async () => {
    const helperAgent = await database.db.transaction((tx) =>
      createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude-code" }),
    );
    const home = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel", name: "ops-home" }, [
        workspace.ownerId,
        workspace.agentId,
        helperAgent.id,
      ]),
    );

    const createdDoc = await api.call<{ doc: { ref: string } }>(workspace.owner.token, "POST", "/api/docs", {
      body: { title: "Runbook", content: "# Runbook\n", home: "#ops-home" },
    });
    expect(createdDoc.status, JSON.stringify(createdDoc.body)).toBe(201);
    const docRef = createdDoc.body.doc.ref;

    const createdTask = await api.call<{ task: { ref: string } }>(workspace.owner.token, "POST", "/api/tasks", {
      body: { title: "Ongoing Task", assignee: workspace.agent.handle, home: "#ops-home" },
    });
    expect(createdTask.status, JSON.stringify(createdTask.body)).toBe(201);
    const taskRef = createdTask.body.task.ref;

    const docMsg0 = await api.send(workspace.owner, docRef, "please update section 2");
    expect(docMsg0.status).toBe(201);
    const docOriginTask = await api.call<{ task: { ref: string } }>(workspace.owner.token, "POST", "/api/tasks", {
      body: {
        title: "Update runbook section",
        assignee: workspace.agent.handle,
        from_message: { target: docRef, seq: docMsg0.body.message.conv_seq },
      },
    });
    expect(docOriginTask.status, JSON.stringify(docOriginTask.body)).toBe(201);
    const docTaskRef = docOriginTask.body.task.ref;

    // Archive the Home channel.
    expect((await archive(home.id)).status).toBe(200);
    frames.length = 0;

    // 1. Mentioning an agent in the Doc starts a Run and a follow-up mention delivers into that Run.
    const docMsg1 = await api.send(workspace.owner, docRef, `@${helperAgent.handle} please review`);
    expect(docMsg1.status).toBe(201);
    await orchestrator.reconcile();
    const docStart = frames.find(
      (f): f is Extract<ServerFrame, { type: "run:start" }> =>
        f.type === "run:start" && f.agent_handle === helperAgent.handle,
    );
    expect(docStart).toBeDefined();

    // Mark the Doc Run idle, then send a follow-up mention so `deliverInto` must deliver without being blocked by Home's archive.
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:turn_end",
      run_id: docStart!.run_id,
      outcome: "ok",
      usage: { input_new: 0, cache_read: 0, cache_write: 0, output: 0 },
    });
    const docMsg2 = await api.send(workspace.owner, docRef, `@${helperAgent.handle} follow-up note`);
    expect(docMsg2.status).toBe(201);
    await orchestrator.reconcile();
    expect(frames.some((f) => f.type === "run:deliver" && f.run_id === docStart!.run_id)).toBe(true);
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:turn_end",
      run_id: docStart!.run_id,
      outcome: "ok",
      usage: { input_new: 0, cache_read: 0, cache_write: 0, output: 0 },
    });

    // 2. Mentioning a non-assignee agent in the Task workroom (`taskId === null` need) also starts a Run and delivers follow-ups.
    const taskMention1 = await api.send(workspace.owner, taskRef, `@${helperAgent.handle} can you check this?`);
    expect(taskMention1.status).toBe(201);
    await orchestrator.reconcile();
    const taskHelperStart = frames.find(
      (f): f is Extract<ServerFrame, { type: "run:start" }> =>
        f.type === "run:start" && f.agent_handle === helperAgent.handle && f.run_id !== docStart!.run_id,
    );
    expect(taskHelperStart).toBeDefined();
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:turn_end",
      run_id: taskHelperStart!.run_id,
      outcome: "ok",
      usage: { input_new: 0, cache_read: 0, cache_write: 0, output: 0 },
    });
    const taskMention2 = await api.send(workspace.owner, taskRef, `@${helperAgent.handle} one more check`);
    expect(taskMention2.status).toBe(201);
    await orchestrator.reconcile();
    expect(frames.some((f) => f.type === "run:deliver" && f.run_id === taskHelperStart!.run_id)).toBe(true);

    // 3. An existing Task created from a message inside the Doc still projects its `done` result back into the Doc.
    expect(
      (await api.call(workspace.owner.token, "PATCH", `/api/tasks/${docTaskRef}`, { body: { status: "in_progress" } })).status,
    ).toBe(200);
    expect(
      (
        await api.call(workspace.owner.token, "PATCH", `/api/tasks/${docTaskRef}`, {
          body: { status: "done", result: "Updated the runbook" },
        })
      ).status,
    ).toBe(200);
    const docMessages = (await api.read(workspace.owner, docRef)).body.messages;
    expect(
      docMessages.some(
        (m) => m.kind === "projection" && m.content.includes(docTaskRef) && m.content.includes("Updated the runbook"),
      ),
    ).toBe(true);
  });
});
