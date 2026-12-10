import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACTIVE_RUN_STATUSES, type ServerFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages, runs, tasks } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  createRealPgDatabase,
  seedWorkspace,
  type RealPgDatabase,
  type Workspace,
} from "../db/testing.ts";
import { ConversationArchivedError, RunFencedError } from "../errors.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { createOrchestrator } from "../runs/orchestrator.ts";
import { createTask } from "../tasks/createTask.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { assertNotArchived, ensureThreadForMessage } from "./access.ts";
import { archiveChannel, unarchiveChannel } from "./channelArchive.ts";
import { renameChannel } from "./channelNames.ts";

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const ownerActor = () => ({
  id: workspace.ownerId,
  handle: workspace.owner.handle,
  kind: "human" as const,
  role: "owner" as const,
});

const runActor = (
  actor: { readonly id: string; readonly handle: string; readonly kind: "agent"; readonly role: "member" | "admin" },
  runId: string,
) => ({
  ...actor,
  run: { id: runId, runnerId: workspace.runnerId },
});

describe("archiving channels concurrently on real PostgreSQL", () => {
  it("does not deadlock when an admin agent Run inside the channel renames it concurrently with archive, and rolls back cleanly", async () => {
    const adminAgent = await database.db.transaction((tx) => createActor(tx, "agent", { role: "admin" }));
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, adminAgent.id]),
    );
    const channelName = channel.name!;

    // Insert an active Run for the admin agent inside this channel.
    const [activeRun] = await database.db
      .insert(runs)
      .values({
        agentId: adminAgent.id,
        runnerId: workspace.runnerId,
        targetConversationId: channel.id,
        status: "running",
      })
      .returning({ id: runs.id });

    const archivePaused = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();

    // Tx1 (archive): takes L0 -> fences active Run (L1 runs FOR UPDATE) -> pauses before L5.
    const archiveTx = database.db.transaction((tx) =>
      archiveChannel(tx, ownerActor(), channel.id, new Date(), {
        beforeConversationLock: async () => {
          archivePaused.resolve();
          await releaseArchive.promise;
        },
      }),
    );

    await archivePaused.promise;

    // Tx2 (admin agent rename): tries to take L1 `runs FOR SHARE` (blocks on Tx1's L1 lock — never deadlocks with L4/L5!).
    const renameTx = database.db.transaction((tx) =>
      renameChannel(tx, runActor({ id: adminAgent.id, handle: adminAgent.handle, kind: "agent", role: "admin" }, activeRun!.id), {
        channel: channelName,
        name: `${channelName}-renamed`,
      }),
    );

    // Give renameTx a moment to block on L1, then release archiveTx.
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseArchive.resolve();

    const [archived, renameOutcome] = await Promise.all([
      archiveTx,
      renameTx.then(
        () => "ok" as const,
        (error: unknown) => error,
      ),
    ]);

    expect(archived.endedRuns.map((r) => r.id)).toEqual([activeRun!.id]);
    expect(renameOutcome).toBeInstanceOf(RunFencedError);

    // Channel stays archived under its original name with zero partial rename committed.
    const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, channel.id));
    expect(conv?.archivedAt).not.toBeNull();
    expect(conv?.name).toBe(channelName);
    expect(conv?.formerNames).toEqual([]);
  });

  it("serializes archive with startRun so no active Run survives archive and the daemon receives run:stop after commit", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const channelName = channel.name!;

    // Trigger a wake need by mentioning the agent in the channel.
    await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: `wake @${workspace.agent.handle}` }, undefined),
    );

    const frames: ServerFrame[] = [];
    const orchestrator = createOrchestrator({
      db: database.db,
      send: (_runnerId, frame) => {
        frames.push(frame);
        return true;
      },
    });
    await orchestrator.handleFrame(workspace.runnerId, {
      type: "runner:ready",
      runner_version: "test",
      active_run_ids: [],
    });

    try {
      const archiveReady = Promise.withResolvers<void>();
      const releaseArchive = Promise.withResolvers<void>();

      // Interleaving A: archive holds L0 exclusive while orchestrator attempts startRun (L0 shared).
      const archiveTx = database.db.transaction((tx) =>
        archiveChannel(tx, ownerActor(), channel.id, new Date(), {
          beforeConversationLock: async () => {
            archiveReady.resolve();
            await releaseArchive.promise;
          },
        }),
      );
      await archiveReady.promise;

      const reconcilePromise = orchestrator.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 40));
      releaseArchive.resolve();

      const archived = await archiveTx;
      for (const run of archived.endedRuns) orchestrator.runEnded(run);
      await reconcilePromise;

      // Zero active Runs exist in the archived channel, and no run:start slipped out.
      const surviving = await database.db
        .select()
        .from(runs)
        .where(and(eq(runs.targetConversationId, channel.id), inArray(runs.status, ACTIVE_RUN_STATUSES)));
      expect(surviving).toEqual([]);
      expect(frames.filter((f) => f.type === "run:start" && f.agent_handle === workspace.agent.handle)).toEqual([]);

      // Interleaving B: unarchive, start a real Run first, then archive — Run is fenced and daemon receives run:stop after commit.
      await database.db.transaction((tx) => unarchiveChannel(tx, ownerActor(), channel.id));
      await orchestrator.reconcile();
      const started = frames.find(
        (f): f is Extract<ServerFrame, { type: "run:start" }> =>
          f.type === "run:start" && f.agent_handle === workspace.agent.handle,
      );
      expect(started).toBeDefined();

      const archivedAgain = await database.db.transaction((tx) => archiveChannel(tx, ownerActor(), channel.id));
      expect(archivedAgain.endedRuns.map((r) => r.id)).toEqual([started!.run_id]);
      for (const run of archivedAgain.endedRuns) orchestrator.runEnded(run);

      expect(frames.some((f) => f.type === "run:stop" && f.run_id === started!.run_id)).toBe(true);
      const [runRow] = await database.db.select().from(runs).where(eq(runs.id, started!.run_id));
      expect(runRow?.status).toBe("fenced");
    } finally {
      await orchestrator.stop();
    }
  });

  it("serializes concurrent thread writes with parent channel archive and rolls back cleanly with zero orphaned threads", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const channelName = channel.name!;

    const root1 = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: "first topic" }, undefined),
    );
    const root2 = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: "second topic" }, undefined),
    );
    // Pre-create thread under root1; leave root2 without a thread row yet.
    const existingReply = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}:${root1.message.conv_seq}`, { content: "existing reply" }, undefined),
    );
    const existingThreadId = existingReply.message.conversation_id;

    const beforeCommitHit = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();

    // Tx1 (archive): acquires L5 on channel, updates archived_at, pauses right before commit.
    const archiveTx = database.db.transaction((tx) =>
      archiveChannel(tx, ownerActor(), channel.id, new Date(), {
        beforeCommit: async () => {
          beforeCommitHit.resolve();
          await releaseArchive.promise;
        },
      }),
    );
    await beforeCommitHit.promise;

    // Tx2 (reply in existing thread by UUID) and Tx3 (reply creating new thread on root2 by <channelId>:<seq>).
    const writeExistingThread = database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), existingThreadId, { content: "raced reply in existing thread" }, undefined),
    );
    const writeNewThread = database.db.transaction((tx) =>
      sendMessage(
        tx,
        ownerActor(),
        `${channel.id}:${root2.message.conv_seq}`,
        { content: "raced reply creating new thread" },
        undefined,
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseArchive.resolve();

    const [, existingOutcome, newOutcome] = await Promise.all([
      archiveTx,
      writeExistingThread.then(
        () => "ok" as const,
        (error: unknown) => error,
      ),
      writeNewThread.then(
        () => "ok" as const,
        (error: unknown) => error,
      ),
    ]);

    expect(existingOutcome).toBeInstanceOf(ConversationArchivedError);
    expect(newOutcome).toBeInstanceOf(ConversationArchivedError);

    // Existing thread still has only its 1 pre-archive reply; no orphaned thread row was committed for root2.
    const existingMessages = await database.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, existingThreadId));
    expect(existingMessages).toHaveLength(1);

    const threadsUnderChannel = await database.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channel.id)));
    expect(threadsUnderChannel.map((t) => t.id)).toEqual([existingThreadId]);
  });

  it("commits Task completion while skipping projection and cleaning up any uncommitted thread when Home channel archives concurrently", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const channelName = channel.name!;

    const originMsg = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: "do this work" }, undefined),
    );
    // Its message has no thread yet: a Task made from it says so in a thread at once, so the origin is set by hand,
    // as for a Task made before that.
    const created = await database.db.transaction((tx) =>
      createTask(tx, ownerActor(), {
        title: "Race completion vs archive",
        assignee: workspace.agent.handle,
        home: `#${channelName}`,
      }),
    );
    await database.db.update(tasks).set({ originMessageId: originMsg.message.id }).where(eq(tasks.id, created.task.id));
    await database.db.transaction((tx) => updateTask(tx, ownerActor(), created.task.ref, { status: "in_progress" }));

    const beforeCommitHit = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();

    // Tx1 (archive): takes L5 on channel, writes archived_at, pauses before commit.
    const archiveTx = database.db.transaction((tx) =>
      archiveChannel(tx, ownerActor(), channel.id, new Date(), {
        beforeCommit: async () => {
          beforeCommitHit.resolve();
          await releaseArchive.promise;
        },
      }),
    );
    await beforeCommitHit.promise;

    // Tx2 (updateTask): completes the Task concurrently; findOrigin may create a thread row before locking channel L5,
    // then must detect the archived parent under lock, clean up the uncommitted thread row, skip projection, and still commit `done`.
    const taskDoneTx = database.db.transaction((tx) =>
      updateTask(tx, ownerActor(), created.task.ref, { status: "done", result: "Shipped despite concurrent archive" }),
    );

    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseArchive.resolve();

    const [, updated] = await Promise.all([archiveTx, taskDoneTx]);
    expect(updated.task.status).toBe("done");
    expect(updated.task.result?.summary).toBe("Shipped despite concurrent archive");
    expect(updated.projection).toBeUndefined();

    // Task persisted as `done`, and zero orphaned thread rows exist under the archived channel.
    const [taskRow] = await database.db.select().from(tasks).where(eq(tasks.id, created.task.id));
    expect(taskRow?.status).toBe("done");
    const threadsUnderChannel = await database.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channel.id)));
    expect(threadsUnderChannel).toEqual([]);
  });

  it("undoes the whole making of a Task from a channel message when archiving the channel came first", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const channelName = channel.name!;
    const originMsg = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: "make a Task of this" }, undefined),
    );

    const beforeCommitHit = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();
    const archiveTx = database.db.transaction((tx) =>
      archiveChannel(tx, ownerActor(), channel.id, new Date(), {
        beforeCommit: async () => {
          beforeCommitHit.resolve();
          await releaseArchive.promise;
        },
      }),
    );
    await beforeCommitHit.promise;

    // The Task's making finds the message before the archive commits, makes its thread and workroom, then waits for
    // the conversations' locks: once it has them, the channel is archived, and all of it is undone.
    const createTx = database.db
      .transaction((tx) =>
        createTask(tx, ownerActor(), {
          title: "Made while archiving",
          assignee: workspace.agent.handle,
          from_message: { target: `#${channelName}`, seq: originMsg.message.conv_seq },
        }),
      )
      .then(
        () => "made",
        (error: unknown) => error,
      );
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseArchive.resolve();

    const [, outcome] = await Promise.all([archiveTx, createTx]);
    expect(outcome).toBeInstanceOf(ConversationArchivedError);
    expect(await database.db.select().from(tasks).where(eq(tasks.title, "Made while archiving"))).toEqual([]);
    const under = await database.db.select().from(conversations).where(eq(conversations.parentConversationId, channel.id));
    // Neither the thread nor the workroom is left behind under the channel.
    expect(under).toEqual([]);
  });

  it("does not deadlock when a concurrent thread insert already holds FK KEY SHARE on the parent row before archive takes L5", async () => {
    const channel = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, workspace.agentId]),
    );
    const channelName = channel.name!;

    const rootMsg = await database.db.transaction((tx) =>
      sendMessage(tx, ownerActor(), `#${channelName}`, { content: "parent topic" }, undefined),
    );

    const threadInserted = Promise.withResolvers<void>();
    const archiveReachedCommit = Promise.withResolvers<void>();
    let archiveDidReachCommit = false;

    // Tx2: inserts a new thread row (holding PostgreSQL FK FOR KEY SHARE on `channel.id`) BEFORE acquiring L5,
    // matching `ensureThreadForMessage` in `sendMessage` and `updateTask`'s `findOrigin`.
    const threadTx = database.db.transaction(async (tx) => {
      const thread = await ensureThreadForMessage(
        tx,
        channel.id,
        { id: rootMsg.message.id, senderId: workspace.ownerId },
        { deferFollow: true },
      );
      threadInserted.resolve();
      // Wait for archiveTx to pass L5 + FOR NO KEY UPDATE (or time out if regressed to FOR UPDATE, triggering 40P01).
      await Promise.race([
        archiveReachedCommit.promise,
        new Promise((resolve) => setTimeout(resolve, 150)),
      ]);
      await lockConversationsInOrder(tx, [thread.id, channel.id]);
      await assertNotArchived(tx, { id: thread.id, kind: "thread", rootId: channel.id }, `#${channelName}:${rootMsg.message.conv_seq}`);
    });

    await threadInserted.promise;

    // Tx1: acquires L0 -> L5 -> FOR NO KEY UPDATE on `channel.id` -> updates `archived_at` while Tx2 still holds FK KEY SHARE.
    const archiveTx = database.db.transaction((tx) =>
      archiveChannel(tx, ownerActor(), channel.id, new Date(), {
        beforeCommit: async () => {
          archiveDidReachCommit = true;
          archiveReachedCommit.resolve();
          // Keep L5 held briefly while Tx2 blocks cleanly on L5, then commit.
          await new Promise((resolve) => setTimeout(resolve, 40));
        },
      }),
    );

    const [archived, threadOutcome] = await Promise.all([
      archiveTx,
      threadTx.then(
        () => "ok" as const,
        (error: unknown) => error,
      ),
    ]);

    expect(archiveDidReachCommit).toBe(true);
    expect(archived.channel.archived_at).not.toBeNull();
    expect(threadOutcome).toBeInstanceOf(ConversationArchivedError);

    // Zero orphaned thread rows survived the rolled-back insert.
    const threadsUnderChannel = await database.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channel.id)));
    expect(threadsUnderChannel).toEqual([]);
  });
});
