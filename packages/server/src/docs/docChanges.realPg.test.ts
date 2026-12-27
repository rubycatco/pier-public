/**
 * What a Run changed in Docs goes under one reply, once (T-1722), when two replies or a deletion come at the same time,
 * on real PostgreSQL. The cases tibo asked for in T-1722:7.
 */

import { asc, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import { deleteThread } from "../conversations/threadDelete.ts";
import type { Database, DbTx } from "../db/client.ts";
import { docVersions, messages } from "../db/schema.ts";
import { createRealPgDatabase, insertTask, seedWorkspace, startRun, untilABackendWaitsForLock, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { createComment } from "./comments.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let workspace: Workspace;
let api: ApiClient;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});
beforeEach(async () => {
  workspace = await inTx((tx) => seedWorkspace(tx));
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
type AsRun = Awaited<ReturnType<typeof startRun>>["asRun"];

const owner = (): Actor => ({ id: workspace.ownerId, handle: workspace.owner.handle, kind: "human", role: "owner" });
const agent = (runId: string): Actor => ({ id: workspace.agentId, handle: workspace.agent.handle, kind: "agent", role: "member", run: { id: runId, runnerId: workspace.runnerId } });

async function aDoc(): Promise<{ readonly id: string; readonly ref: string; readonly conversation_id: string }> {
  const made = await api.createDoc(workspace.owner, { title: "Release plan", content: "one\n\ntwo\n\nthree", home: null });
  expect(made.status).toBe(201);
  return made.body.doc;
}
async function change(caller: AsRun, ref: string, from: string, to: string): Promise<void> {
  expect((await api.editDoc(caller, ref, { edits: [{ old_text: from, new_text: to }] })).status).toBe(200);
}

/** `work` in a transaction that has done all of it, and commits once `release` is called. */
function paused<T>(work: (tx: DbTx) => Promise<T>) {
  const [ready, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const done = inTx(async (tx) => {
    const result = await work(tx);
    ready.resolve();
    await released.promise;
    return result;
  });
  done.catch(ready.reject);
  return { ready: ready.promise, release: () => released.resolve(), done };
}

/** Of each version: what the message it is under says, and the lines kept on it. */
async function stored(docId: string) {
  return database.db
    .select({ version: docVersions.version, under: messages.content, added: docVersions.linesAdded, removed: docVersions.linesRemoved })
    .from(docVersions)
    .leftJoin(messages, eq(messages.id, docVersions.replyId))
    .where(eq(docVersions.docId, docId))
    .orderBy(asc(docVersions.version));
}
const [none, asked] = [{ under: null, added: null, removed: null }, expect.stringContaining("Is this right?")];

async function aTask() {
  const task = await inTx((tx) => insertTask(tx, workspace.ownerId, { status: "in_progress", assigneeId: workspace.agentId }));
  const { id, asRun } = await inTx((tx) => startRun(tx, workspace, { targetConversationId: task.workroomId, taskId: task.id }));
  const ref = `T-${task.number}`;
  return {
    asRun,
    say: (content: string, key?: string) => (tx: DbTx) => sendMessage(tx, agent(id), ref, { content, force: true, idempotency_key: key }, undefined),
    block: (tx: DbTx) => updateTask(tx, agent(id), ref, { status: "waiting", waiting_on: "answer", waiting_note: "Is this right?" }),
  };
}

describe("two replies of one Run at once", () => {
  it.each([
    ["a reply, then a question", "say", "block"],
    ["a question, then a reply", "block", "say"],
    ["two replies", "say", "sayAgain"],
  ] as const)("%s: the later takes what was stored meanwhile, and nothing twice", async (_, first, second) => {
    const task = await aTask();
    const doc = await aDoc();
    await change(task.asRun, doc.ref, "one", "1\n\n1b");
    const ways = { say: task.say("Changed."), sayAgain: task.say("Once more."), block: task.block };
    const said = { say: "Changed.", sayAgain: "Once more.", block: asked };

    const earlier = paused<unknown>(ways[first]);
    await earlier.ready;
    const later = inTx<unknown>(ways[second]);
    const settled = Promise.allSettled([later]);
    // It has begun, and holds the Run as the earlier does; only the conversation keeps it waiting.
    await untilABackendWaitsForLock(observer, "advisory");
    await change(task.asRun, doc.ref, "two", "2");
    earlier.release();
    await earlier.done;
    expect(await settled).toMatchObject([{ status: "fulfilled" }]);

    expect(await stored(doc.id)).toEqual([
      { version: 1, ...none },
      { version: 2, under: said[first], added: 2, removed: 1 },
      { version: 3, under: said[second], added: 1, removed: 1 },
    ]);
  });

  it("leaves the later with nothing when nothing was stored meanwhile", async () => {
    const task = await aTask();
    const doc = await aDoc();
    await change(task.asRun, doc.ref, "one", "1");
    const earlier = paused(task.say("Changed."));
    await earlier.ready;
    const later = inTx(task.block);
    await untilABackendWaitsForLock(observer, "advisory");
    earlier.release();
    await earlier.done;
    expect((await later).editingChanged).toBe(false);
    expect(await stored(doc.id)).toEqual([{ version: 1, ...none }, { version: 2, under: "Changed.", added: 1, removed: 1 }]);
  });

  it("takes nothing new when the same message comes a second time", async () => {
    const task = await aTask();
    const doc = await aDoc();
    await change(task.asRun, doc.ref, "one", "1");
    const earlier = paused(task.say("Changed.", "changed-1"));
    await earlier.ready;
    const again = inTx(task.say("Changed.", "changed-1"));
    await untilABackendWaitsForLock(observer, "advisory");
    await change(task.asRun, doc.ref, "two", "2");
    earlier.release();
    await earlier.done;
    expect(await again).toMatchObject({ replayed: true });
    expect(await stored(doc.id)).toEqual([{ version: 1, ...none }, { version: 2, under: "Changed.", added: 1, removed: 1 }, { version: 3, ...none }]);
  });

  it("leaves to the next reply a version not yet committed when the first read them", async () => {
    const task = await aTask();
    const doc = await aDoc();
    await change(task.asRun, doc.ref, "one", "1");
    const earlier = paused(task.say("Changed."));
    await earlier.ready;
    await change(task.asRun, doc.ref, "two", "2");
    earlier.release();
    await earlier.done;
    await inTx(task.say("The rest."));
    expect(await stored(doc.id)).toMatchObject([{ under: null }, { under: "Changed." }, { under: "The rest.", added: 1, removed: 1 }]);
  });
});

describe("comments on the Doc whose conversation the Run works in, at once", () => {
  it.each([
    ["two comments", "comment", "comment", "transactionid"],
    ["a comment, then a message", "comment", "message", "advisory"],
    ["a message, then a comment", "message", "comment", "advisory"],
  ] as const)("%s: the first to hold the lock has the version, the later only what was stored meanwhile", async (_, first, second, lock) => {
    const [doc, notes] = [await aDoc(), await aDoc()];
    const { id, asRun } = await inTx((tx) => startRun(tx, workspace, { targetConversationId: doc.conversation_id }));
    const ways = {
      comment: (body: string) => (tx: DbTx) => createComment(tx, agent(id), doc.ref, { body }),
      message: (content: string) => (tx: DbTx) => sendMessage(tx, agent(id), doc.ref, { content, force: true }, undefined),
    };
    await change(asRun, doc.ref, "one", "1");

    const earlier = paused<{ readonly editingChanged?: boolean }>(ways[first]("Changed."));
    await earlier.ready;
    const later = inTx<{ readonly editingChanged?: boolean }>(ways[second]("And the notes."));
    const settled = Promise.allSettled([later]);
    await untilABackendWaitsForLock(observer, lock);
    await change(asRun, notes.ref, "two", "2");
    earlier.release();
    expect(await earlier.done).toMatchObject({ editingChanged: true });
    expect(await settled).toMatchObject([{ status: "fulfilled", value: { editingChanged: true } }]);

    expect(await stored(doc.id)).toEqual([{ version: 1, ...none }, { version: 2, under: expect.stringContaining("Changed."), added: 1, removed: 1 }]);
    expect(await stored(notes.id)).toEqual([{ version: 1, ...none }, { version: 2, under: expect.stringContaining("And the notes."), added: 1, removed: 1 }]);
  });
});

/** A topic that calls on the agent, with a word in its thread. */
async function aTopic(text: string) {
  const root = await api.send(workspace.owner, `#${workspace.channelName}`, `@${workspace.agent.handle} ${text}`);
  const at = `#${workspace.channelName}:${root.body.message.conv_seq}`;
  const first = await api.send(workspace.owner, at, "Please.");
  return { at, threadId: first.body.message.conversation_id };
}
const editing = async (runId: string) => (await api.runs(workspace.owner)).body.runs.find((run) => run.id === runId)?.editing;

describe("a channel's Run, while the thread it answers in is deleted", () => {
  it("keeps the changes for its next answer when the one it was giving is refused", async () => {
    const [gone, kept] = [await aTopic("Change the plan."), await aTopic("And the notes.")];
    const { id, asRun } = await inTx((tx) => startRun(tx, workspace, { turnFrom: 0 }));
    const doc = await aDoc();
    await change(asRun, doc.ref, "one", "1");
    const deletion = paused((tx) => deleteThread(tx, owner(), gone.threadId, new Date()));
    await deletion.ready;
    const answer = Promise.allSettled([inTx((tx) => sendMessage(tx, agent(id), gone.at, { content: "Changed.", force: true }, undefined))]);
    // A row the deletion has changed stops it before the conversation's own lock does.
    await untilABackendWaitsForLock(observer, "transactionid");
    deletion.release();
    await deletion.done;
    expect(await answer).toMatchObject([{ status: "rejected" }]);

    expect(await editing(id)).toMatchObject([{ doc_ref: doc.ref }]);
    expect((await api.send(asRun, kept.at, { content: "Here.", force: true })).status).toBe(201);
    expect(await stored(doc.id)).toMatchObject([{ under: null }, { under: "Here.", added: 1, removed: 1 }]);
  });

  it("drops them with the answer when the deletion waited for it", async () => {
    const [gone, kept] = [await aTopic("Change the plan."), await aTopic("And the notes.")];
    const { id, asRun } = await inTx((tx) => startRun(tx, workspace, { turnFrom: 0 }));
    const doc = await aDoc();
    await change(asRun, doc.ref, "one", "1");
    const answer = paused((tx) => sendMessage(tx, agent(id), gone.at, { content: "Changed.", force: true }, undefined));
    await answer.ready;
    const deletion = inTx((tx) => deleteThread(tx, owner(), gone.threadId, new Date()));
    await untilABackendWaitsForLock(observer, "advisory");
    answer.release();
    await answer.done;
    await deletion;

    expect(await editing(id)).toBeUndefined();
    expect((await api.send(asRun, kept.at, { content: "Here.", force: true })).status).toBe(201);
    expect(await stored(doc.id)).toEqual([{ version: 1, ...none }, { version: 2, ...none }]);
  });
});
