/**
 * Deleting a thread (T-1493) while other work reaches it, on real PostgreSQL: each writer that waited for the
 * deletion's locks finds the thread gone and leaves nothing behind it, and the deletion is done again when it could
 * not get a lock in time. The cases tibo raised in T-1493:7, :10 and :13.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, inArray } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { STEER_FEATURE, type ServerFrame } from "@pier/shared/protocol";

import { diskStore } from "../attachments/store.ts";
import type { Database } from "../db/client.ts";
import { attachments, conversations, messages, readStates, runs, savedMessages, tasks, wakeTraces, wakeTraceSources } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, startRun, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { ConversationNotFoundError, TryAgainError } from "../errors.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { createOrchestrator } from "../runs/orchestrator.ts";
import { lastSessionOf } from "../runs/runLifecycle.ts";
import { writeTraces } from "../runs/wakeTraces.ts";
import { createTask } from "../tasks/createTask.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { deleteThread, deleteThreadWithRetries, type DeletedThread } from "./threadDelete.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let workspace: Workspace;
let api: ApiClient;
let attachmentRoot: string;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  workspace = await database.db.transaction((tx) => seedWorkspace(tx));
  attachmentRoot = await mkdtemp(join(tmpdir(), "pier-thread-delete-pg-"));
  api = apiClient(createApp({ db: database.db, isDraining: () => false, attachmentStore: diskStore(attachmentRoot) }));
});
afterAll(async () => {
  await observer.end();
  await server.drop();
  await rm(attachmentRoot, { recursive: true, force: true });
});

const owner = () => ({ id: workspace.ownerId, handle: workspace.owner.handle, kind: "human" as const, role: "owner" as const });
const channel = () => `#${workspace.channelName}`;

/** A thread under a new message of the channel, with one reply. */
async function aThread(): Promise<{ readonly at: string; readonly threadId: string; readonly rootSeq: number; readonly rootId: string }> {
  const said = await database.db.transaction((tx) => sendMessage(tx, owner(), channel(), { content: "Where do we meet?" }, undefined));
  const at = `${channel()}:${said.message.conv_seq}`;
  const reply = await database.db.transaction((tx) => sendMessage(tx, owner(), at, { content: "Room 2" }, undefined));
  return { at, threadId: reply.message.conversation_id, rootSeq: said.message.conv_seq, rootId: said.message.id };
}

/** Until some backend of this database waits for a lock it was not granted. */
async function untilSomeoneWaits(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await observer.query(
      `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`,
    );
    if (rows.length > 0) return;
    // oxlint-disable-next-line no-await-in-loop -- polling.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Nobody started waiting for a lock within 5 seconds");
}

/** The deletion of `threadId`, paused holding every lock until `release` is called. */
function pausedDeletion(threadId: string) {
  const paused = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const done: Promise<DeletedThread> = database.db.transaction((tx) =>
    deleteThread(tx, owner(), threadId, new Date(), {
      afterLocks: async () => {
        paused.resolve();
        await released.promise;
      },
    }),
  );
  done.catch(() => paused.resolve());
  return { paused: paused.promise, release: () => released.resolve(), done };
}

/** Runs `work` while the deletion of `threadId` holds its locks, and answers what became of each. */
async function whileDeleting<T>(threadId: string, work: () => Promise<T>): Promise<{ readonly deleted: DeletedThread; readonly outcome: PromiseSettledResult<T> }> {
  const deletion = pausedDeletion(threadId);
  await deletion.paused;
  const working = work();
  const settled = Promise.allSettled([working]).then(([outcome]) => outcome!);
  await untilSomeoneWaits();
  deletion.release();
  const deleted = await deletion.done;
  return { deleted, outcome: await settled };
}

const reasonOf = (outcome: PromiseSettledResult<unknown>): unknown => (outcome.status === "rejected" ? outcome.reason : undefined);

describe("deleting a thread while others work in it", () => {
  it("refuses a reply that waited for it, and leaves no message or thread behind", async () => {
    const { at, threadId } = await aThread();
    const { deleted, outcome } = await whileDeleting(threadId, () =>
      database.db.transaction((tx) => sendMessage(tx, owner(), at, { content: "I'll book it" }, undefined)),
    );
    expect(deleted.response.messages).toBe(1);
    expect(reasonOf(outcome)).toBeInstanceOf(ConversationNotFoundError);
    expect(await database.db.select().from(messages).where(eq(messages.content, "I'll book it"))).toEqual([]);
    expect(await database.db.select().from(conversations).where(eq(conversations.id, threadId))).toEqual([]);
  });

  it("refuses a Task made from its messages that waited for it, from a reply or from the message it was under", async () => {
    for (const from of ["reply", "root"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      const { at, threadId, rootSeq } = await aThread();
      const title = `Book the room (${from})`;
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      const { outcome } = await whileDeleting(threadId, () =>
        database.db.transaction((tx) =>
          createTask(tx, owner(), { title, from_message: from === "reply" ? { target: at, seq: 1 } : { target: channel(), seq: rootSeq } }),
        ),
      );
      expect(reasonOf(outcome)).toBeInstanceOf(ConversationNotFoundError);
      expect(String((reasonOf(outcome) as Error).message)).toContain("deleted");
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      expect(await database.db.select().from(tasks).where(eq(tasks.title, title))).toEqual([]);
    }
  });

  it("lets a Task made from it before change after it is deleted, writing nothing into the thread", async () => {
    const { at, threadId } = await aThread();
    const made = await database.db.transaction((tx) => createTask(tx, owner(), { title: "Order lunch", from_message: { target: at, seq: 1 } }));
    const { deleted, outcome } = await whileDeleting(threadId, () =>
      database.db.transaction((tx) => updateTask(tx, owner(), made.task.ref, { title: "Order lunch for six" })),
    );
    expect(outcome.status).toBe("fulfilled");
    expect(deleted.response.tasks_unlinked).toBe(1);
    const [row] = await database.db.select({ title: tasks.title, origin: tasks.originMessageId }).from(tasks).where(eq(tasks.id, made.task.id));
    expect(row).toEqual({ title: "Order lunch for six", origin: null });
    expect(await database.db.select().from(messages).where(eq(messages.conversationId, threadId))).toEqual([]);
  });

  it("refuses an upload that waited for it", async () => {
    const { at, threadId } = await aThread();
    const { outcome } = await whileDeleting(threadId, async () => {
      const response = await api.call<unknown>(undefined, "POST", `/api/attachments?to=${encodeURIComponent(at)}&name=late.txt`, {
        body: randomBytes(16).toString("hex"),
        headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "text/plain" },
      });
      return response.status;
    });
    expect(outcome).toEqual({ status: "fulfilled", value: 404 });
    expect(await database.db.select().from(attachments).where(eq(attachments.conversationId, threadId))).toEqual([]);
  });

  it("leaves no read cursor behind from a reader that waited for it", async () => {
    const { at, threadId } = await aThread();
    await database.db.delete(readStates).where(eq(readStates.targetId, threadId));
    const { outcome } = await whileDeleting(threadId, () => api.markRead(workspace.owner, at, { up_to_seq: 1 }));
    expect(outcome.status).toBe("fulfilled");
    expect(await database.db.select().from(readStates).where(eq(readStates.targetId, threadId))).toEqual([]);
  });

  it("does not find the message a save waited on, rather than fail on it", async () => {
    const { threadId, rootId } = await aThread();
    const { outcome } = await whileDeleting(threadId, async () =>
      (await api.call<unknown>(workspace.owner.token, "POST", "/api/saved", { body: { message_id: rootId } })).status,
    );
    expect(outcome).toEqual({ status: "fulfilled", value: 404 });
    expect(await database.db.select().from(savedMessages).where(eq(savedMessages.actorId, workspace.ownerId))).toEqual([]);
  });

  it("does not find a thread whose references a reader waited on, rather than fail on it", async () => {
    const { at, threadId } = await aThread();
    const { outcome } = await whileDeleting(threadId, async () => (await api.read(workspace.agent, at, "?refs=all")).status);
    expect(outcome).toEqual({ status: "fulfilled", value: 404 });
    expect(await database.db.select().from(readStates).where(eq(readStates.targetId, threadId))).toEqual([]);
  });

  it("fences a Run at work there, whose late report then gives its session to no conversation", async () => {
    const { threadId } = await aThread();
    const run = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: threadId, runtime: "claude" }));
    const deleted = await database.db.transaction((tx) => deleteThread(tx, owner(), threadId, new Date()));
    expect(deleted.endedRuns.map((ended) => ended.id)).toEqual([run.id]);
    const orchestrator = createOrchestrator({ db: database.db, send: () => false });
    try {
      await orchestrator.handleFrame(workspace.runnerId, {
        type: "run:turn_end",
        run_id: run.id,
        outcome: "ok",
        runtime_session_id: "thread-session",
        usage: { input_new: 1, cache_read: 0, cache_write: 0, output: 2 },
      });
    } finally {
      await orchestrator.stop();
    }
    const [row] = await database.db.select({ target: runs.targetConversationId, status: runs.status }).from(runs).where(eq(runs.id, run.id));
    expect(row).toEqual({ target: null, status: "fenced" });
    const session = await lastSessionOf(database.db, workspace.agentId, { conversationId: workspace.channelId, taskId: null }, workspace.runnerId, "claude");
    expect(session?.runtimeSessionId).not.toBe("thread-session");
  });

  it("is done again when a lock is held past its wait, and refused with nothing changed when it stays held", async () => {
    const holdThread = (threadId: string) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holding = database.db.transaction(async (tx) => {
        await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, threadId)).for("key share");
        held.resolve();
        await release.promise;
      });
      return { held: held.promise, release: () => release.resolve(), holding };
    };

    const first = await aThread();
    const brief = holdThread(first.threadId);
    await brief.held;
    let attempts = 0;
    const deleting = deleteThreadWithRetries(database.db, owner(), first.threadId, () => new Date(), async () => {
      attempts += 1;
      if (attempts === 2) brief.release();
    });
    await expect(deleting).resolves.toMatchObject({ threadId: first.threadId });
    await brief.holding;
    expect(attempts).toBe(2);

    const second = await aThread();
    const long = holdThread(second.threadId);
    await long.held;
    try {
      await expect(deleteThreadWithRetries(database.db, owner(), second.threadId, () => new Date(), async () => undefined)).rejects.toBeInstanceOf(TryAgainError);
    } finally {
      long.release();
      await long.holding;
    }
    expect(await database.db.select().from(conversations).where(eq(conversations.id, second.threadId))).toHaveLength(1);
    const [rootMessage] = await database.db
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.conversationId, workspace.channelId), eq(messages.convSeq, second.rootSeq)));
    expect(rootMessage?.content).toBe("Where do we meet?");
  });
});

/** Until `pass` waits for a lock, or is done without one. */
async function untilWaitingOrDone(pass: Promise<void>): Promise<void> {
  const state = { done: false };
  void pass.finally(() => {
    state.done = true;
  });
  for (let attempt = 0; attempt < 500 && !state.done; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- polling.
    const { rows } = await observer.query(
      `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`,
    );
    if (rows.length > 0) return;
    // oxlint-disable-next-line no-await-in-loop -- polling.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** An orchestrator whose daemon is ready, and the frames it sends. */
async function orchestrating() {
  const frames: { readonly type: string }[] = [];
  const orchestrator = createOrchestrator({
    db: database.db,
    send: (_runner, frame) => {
      frames.push(frame);
      return true;
    },
  });
  await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
  await orchestrator.reconcile();
  return { orchestrator, frames };
}

/** Run `work`, and answer what it logged as an error. */
async function errorsOf(work: () => Promise<void>): Promise<string[]> {
  const logged: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map((part) => (part instanceof Error ? `${part.message} ${String((part.cause as { code?: string } | undefined)?.code ?? "")}` : String(part))).join(" "));
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return logged;
}

/** A Run of the agent at rest in the channel, its first delivery handed over. */
async function idleInChannel(orchestrator: ReturnType<typeof createOrchestrator>, frames: { readonly type: string }[]) {
  await database.db.transaction((tx) => sendMessage(tx, owner(), channel(), { content: `@${workspace.agent.handle} an older question` }, undefined));
  await orchestrator.reconcile();
  const started = frames.find((frame) => frame.type === "run:start") as { readonly run_id: string } | undefined;
  if (started === undefined) throw new Error("No Run started for the older question");
  await database.db.update(runs).set({ status: "idle" }).where(eq(runs.id, started.run_id));
  frames.length = 0;
}

describe("handing an agent what a deleted thread said", () => {
  // An agent, a machine and a channel of their own each time: what one case leaves for the agent is not the next one's.
  beforeEach(async () => {
    workspace = await database.db.transaction((tx) => seedWorkspace(tx));
  });


  // A reply goes to a Run of the thread's own: one at rest in the channel is stopped for it, not handed it.
  const cases = [
    ["a reply", "a new Run"],
    ["the message it is under", "a new Run"],
    ["the message it is under", "a Run at rest in the channel"],
  ] as const;
  for (const [where, into] of cases) {
    it(`hands nothing of ${where} to ${into} once the deletion that held it up is done`, async () => {
      const { orchestrator, frames } = await orchestrating();
      try {
        if (into === "a Run at rest in the channel") await idleInChannel(orchestrator, frames);
        const words = `@${workspace.agent.handle} words to be deleted ${where} ${into}`;
        const said = await database.db.transaction((tx) =>
          sendMessage(tx, owner(), channel(), { content: where === "a reply" ? "A topic" : words }, undefined),
        );
        const reply = await database.db.transaction((tx) =>
          sendMessage(tx, owner(), `${channel()}:${said.message.conv_seq}`, { content: where === "a reply" ? words : "A reply" }, undefined),
        );
        let pass: Promise<void> | undefined;
        const errors = await errorsOf(async () => {
          await database.db.transaction((tx) =>
            deleteThread(tx, owner(), reply.message.conversation_id, new Date(), {
              afterLocks: async () => {
                pass = orchestrator.reconcile();
                await untilWaitingOrDone(pass);
              },
            }),
          );
          await pass;
          await orchestrator.reconcile();
        });
        expect(errors).toEqual([]);
        expect(JSON.stringify(frames)).not.toContain("words to be deleted");
        if (into === "a new Run") expect(frames.map((frame) => frame.type)).not.toContain("run:start");
      } finally {
        await orchestrator.stop();
      }
    });
  }

  it("starts no Run in a thread deleted after its delivery was put together and before its channel was looked up", async () => {
    const { orchestrator, frames } = await orchestrating();
    // The pool under the database, whose plain queries the orchestrator makes.
    const pool = (database.db as unknown as { readonly $client: pg.Pool }).$client;
    const query = pool.query.bind(pool);
    try {
      const said = await database.db.transaction((tx) => sendMessage(tx, owner(), channel(), { content: "A topic" }, undefined));
      const reply = await database.db.transaction((tx) =>
        sendMessage(tx, owner(), `${channel()}:${said.message.conv_seq}`, { content: `@${workspace.agent.handle} words to be deleted early` }, undefined),
      );
      let deleted = false;
      // The query that looks up the channel a Run is to start under (orchestrator.ts, `channelRootOf`).
      pool.query = (async (...args: Parameters<typeof pool.query>) => {
        const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string }).text ?? "";
        if (!deleted && text.includes('select "root"."id", "conversations"."kind", "root"."kind"')) {
          deleted = true;
          await database.db.transaction((tx) => deleteThread(tx, owner(), reply.message.conversation_id, new Date()));
        }
        return (query as (...parts: unknown[]) => unknown)(...args);
      }) as typeof pool.query;
      const errors = await errorsOf(() => orchestrator.reconcile());
      expect(deleted).toBe(true);
      expect(errors).toEqual([]);
      expect(frames.map((frame) => frame.type)).not.toContain("run:start");
    } finally {
      pool.query = query;
      await orchestrator.stop();
    }
  });

  it("steers nothing of a deleted reply into the turn at work on the Task it named, and still steers what is there", async () => {
    const frames: ServerFrame[] = [];
    const orchestrator = createOrchestrator({
      db: database.db,
      send: (_runner, frame) => {
        frames.push(frame);
        return true;
      },
    });
    const app = apiClient(createApp({ db: database.db, isDraining: () => false, onMessageSent: (message) => orchestrator.messageSent(message) }));
    const page = await app.webLogin(workspace.owner);
    const say = async (target: string, content: string) => (await app.send(workspace.owner, target, { content, force: true })).body.message;
    const steers = () => frames.flatMap((frame) => (frame.type === "run:deliver" && frame.mode === "steer" ? [frame.text] : []));
    try {
      await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [], features: [STEER_FEATURE] });
      const task = (await app.createTask(workspace.owner, { title: "Check the report", assignee: workspace.agent.handle, brief: "List what is left." })).body.task;
      await orchestrator.reconcile();
      const started = frames.find((frame) => frame.type === "run:start");
      if (started?.type !== "run:start") throw new Error("No Run started for the Task");
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: started.run_id, turn_seq: 1 });
      const topic = await say(channel(), "A question");
      await orchestrator.reconcile();
      frames.length = 0;

      // The steer waits for the Run's row, held here, while the reply naming the Task is deleted.
      let reply: { readonly id: string; readonly conversation_id: string } | undefined;
      await database.db.transaction(async (tx) => {
        await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, started.run_id)).for("update");
        reply = await say(`${channel()}:${topic.conv_seq}`, `${task.ref} words to be deleted from a steer`);
        await untilSomeoneWaits();
        expect((await app.deleteThread(page, reply.conversation_id)).status).toBe(200);
      });
      await orchestrator.reconcile();
      expect(steers().join("\n")).not.toContain("words to be deleted");
      const [row] = await database.db.select({ pending: runs.pendingDeliveries }).from(runs).where(eq(runs.id, started.run_id));
      expect(JSON.stringify(row?.pending)).not.toContain(reply!.id);

      await say(channel(), `${task.ref} words still here`);
      await orchestrator.reconcile();
      expect(steers().join("\n")).toContain("words still here");
    } finally {
      await orchestrator.stop();
    }
  });

  it("records what came of a message without what a deleted thread took away", async () => {
    const { at, threadId } = await aThread();
    const kept = await database.db.transaction((tx) => sendMessage(tx, owner(), channel(), { content: "Still here" }, undefined));
    const [gone] = await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, threadId));
    await database.db.transaction((tx) => deleteThread(tx, owner(), threadId, new Date()));
    void at;
    const written = await writeTraces(
      database.db,
      [
        { step: "delivered", agentId: workspace.agentId, conversationId: threadId, sources: [gone!.id] },
        { step: "delivered", agentId: workspace.agentId, conversationId: workspace.channelId, sources: [gone!.id, kept.message.id], dedupeKey: `kept-${kept.message.id}` },
      ],
      new Date(),
    );
    expect(written).toBe(1);
    const [trace] = await database.db.select({ id: wakeTraces.id }).from(wakeTraces).where(eq(wakeTraces.dedupeKey, `kept-${kept.message.id}`));
    const sources = await database.db.select({ id: wakeTraceSources.messageId }).from(wakeTraceSources).where(inArray(wakeTraceSources.traceId, [trace!.id]));
    expect(sources).toEqual([{ id: kept.message.id }]);
  });

  it("waits for a deletion under way to record what came of a message, and keeps the rest of the records", async () => {
    const kept = await database.db.transaction((tx) => sendMessage(tx, owner(), channel(), { content: "Kept" }, undefined));
    const { threadId, rootId } = await aThread();
    let writing: Promise<number> | undefined;
    await database.db.transaction((tx) =>
      deleteThread(tx, owner(), threadId, new Date(), {
        afterLocks: async () => {
          writing = writeTraces(
            database.db,
            [
              { step: "delivered", agentId: workspace.agentId, conversationId: workspace.channelId, sources: [kept.message.id], dedupeKey: `keep-${kept.message.id}` },
              { step: "delivered", agentId: workspace.agentId, conversationId: workspace.channelId, sources: [rootId], dedupeKey: `gone-${rootId}` },
            ],
            new Date(),
          );
          await untilSomeoneWaits();
        },
      }),
    );
    expect(await writing).toBe(2);
    const written = await database.db
      .select({ key: wakeTraces.dedupeKey, source: wakeTraceSources.messageId })
      .from(wakeTraces)
      .leftJoin(wakeTraceSources, eq(wakeTraceSources.traceId, wakeTraces.id))
      .where(inArray(wakeTraces.dedupeKey, [`keep-${kept.message.id}`, `gone-${rootId}`]));
    expect(written.toSorted((a, b) => String(a.key).localeCompare(String(b.key)))).toEqual(
      [
        { key: `gone-${rootId}`, source: null },
        { key: `keep-${kept.message.id}`, source: kept.message.id },
      ].toSorted((a, b) => a.key.localeCompare(b.key)),
    );
  });
});
