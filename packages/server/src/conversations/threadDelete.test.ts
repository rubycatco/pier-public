/**
 * Deleting a thread for good (T-1493): who may, what goes, what stays, and what is refused after. Races with other
 * writers are in threadDelete.realPg.test.ts.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACTIVE_RUN_STATUSES, type AttachmentDto, type AttachmentResponse } from "@pier/shared/protocol";

import { diskStore, type FileStore } from "../attachments/store.ts";
import type { Database } from "../db/client.ts";
import { attachments, conversations, messages, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { threadOfKnownMessage } from "./access.ts";
import { appendMessage } from "../messages/appendMessage.ts";

let database: Database;
let app: ReturnType<typeof createApp>;
let api: ApiClient;
let store: FileStore;
let root: string;
let workspace: Workspace;
let page: WebSessionCaller;
const told: { conversationId: string; threadId: string; rootSeq: number }[] = [];
const inboxesChanged: string[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
  workspace = await database.db.transaction((tx) => seedWorkspace(tx));
  root = await mkdtemp(join(tmpdir(), "pier-thread-delete-"));
  store = diskStore(root);
  app = createApp({
    db: database.db,
    isDraining: () => false,
    attachmentStore: store,
    onThreadDeleted: (deleted) => told.push(deleted),
    onInboxChanged: (actorId) => inboxesChanged.push(actorId),
  });
  api = apiClient(app);
  page = await api.webLogin(workspace.owner);
});
afterAll(async () => {
  await database.close();
  await rm(root, { recursive: true, force: true });
});

const channel = () => `#${workspace.channelName}`;

async function upload(to: string, name: string, bytes: Uint8Array): Promise<{ readonly status: number; readonly attachment?: AttachmentDto }> {
  const response = await app.request(`/api/attachments?to=${encodeURIComponent(to)}&name=${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "text/plain" },
    body: bytes,
  });
  if (response.status !== 201) return { status: response.status };
  return { status: 201, attachment: ((await response.json()) as AttachmentResponse).attachment };
}

async function uploaded(to: string, name: string, bytes: Uint8Array): Promise<AttachmentDto> {
  const result = await upload(to, name, bytes);
  if (result.attachment === undefined) throw new Error(`upload to ${to} answered ${result.status}`);
  return result.attachment;
}

async function send(target: string, content: string) {
  const sent = await api.send(workspace.owner, target, content);
  expect(sent.status).toBe(201);
  return sent.body.message;
}

const keyOf = async (id: string): Promise<string> =>
  (await database.db.select({ key: attachments.storageKey }).from(attachments).where(eq(attachments.id, id)))[0]!.key;

async function threadUnder(target: string): Promise<{ readonly at: string; readonly threadId: string; readonly rootSeq: number; readonly rootId: string }> {
  const rootMessage = await send(target, "The plan for Friday, room code 4471");
  const at = `${target}:${rootMessage.conv_seq}`;
  await send(at, "First reply");
  const threadId = (await api.read(workspace.owner, at)).body.conversation.id;
  return { at, threadId, rootSeq: rootMessage.conv_seq, rootId: rootMessage.id };
}

describe("deleting a thread", () => {
  it("takes away its replies, its first message's text and what only they link to, and keeps Tasks, Runs and shared files", async () => {
    await send(channel(), "Before the plan");
    const rootMessage = await send(channel(), "The plan for Friday, room code 4471");
    const at = `${channel()}:${rootMessage.conv_seq}`;
    // Uploaded before the thread had a reply: kept with the channel, linked only from the thread.
    const early = await uploaded(at, "early.txt", randomBytes(32));
    expect(early.conversation_id).toBe(workspace.channelId);
    await send(at, `First reply ${early.markdown}`);
    const threadId = (await api.read(workspace.owner, at)).body.conversation.id;
    // The thread's own: one linked from nowhere else, one the channel links to as well, one whose bytes the channel
    // also has in an attachment of its own.
    const sharedBytes = randomBytes(32);
    const own = await uploaded(at, "own.txt", sharedBytes);
    const linked = await uploaded(at, "linked.txt", randomBytes(32));
    expect([own.conversation_id, linked.conversation_id]).toEqual([threadId, threadId]);
    await send(at, `Second reply ${own.markdown}`);
    await send(at, `Third reply ${linked.markdown}`);
    const twin = await uploaded(channel(), "twin.txt", sharedBytes);
    // A link keeps its file however its id is written: the server finds an attachment by an id in capitals too.
    await send(channel(), `Also see ${linked.markdown.replace(linked.id, linked.id.toUpperCase())} and ${twin.markdown}`);
    const keys = { early: await keyOf(early.id), own: await keyOf(own.id), linked: await keyOf(linked.id), twin: await keyOf(twin.id) };
    expect(keys.own).toBe(keys.twin);

    const fromReply = (await api.createTask(workspace.owner, { title: "Book the room", from_message: { target: at, seq: 1 } })).body.task;
    const fromRoot = (await api.createTask(workspace.owner, { title: "Tell the team", from_message: { target: channel(), seq: rootMessage.conv_seq } })).body.task;
    await database.db.insert(wakes).values({
      agentId: workspace.agentId,
      conversationId: threadId,
      dueAt: new Date(Date.now() + 3_600_000),
      reason: "look again",
      wakeDepth: 0,
      setSeq: 1,
    });
    const finished = await database.db.transaction((tx) =>
      startRun(tx, workspace, { targetConversationId: threadId, status: "stopped", inputNewTokens: 1200, outputTokens: 300, endedAt: new Date() }),
    );
    const working = await database.db.transaction((tx) => startRun(tx, workspace, { targetConversationId: threadId }));
    expect((await database.db.select().from(readStates).where(eq(readStates.targetId, threadId))).length).toBeGreaterThan(0);

    // Only the owner's web page may: not an agent, not the owner's own token, and only a thread.
    expect((await api.deleteThread(workspace.agent, threadId)).status).toBe(403);
    expect((await api.deleteThread(workspace.owner, threadId)).status).toBe(403);
    expect((await api.deleteThread(page, workspace.channelId)).status).toBe(400);

    // Three replies, and a line for each Task made from the thread's messages.
    const inThread = (await database.db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, threadId))).length;
    expect(inThread).toBe(5);
    const deleted = await api.deleteThread(page, threadId);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({
      conversation_id: workspace.channelId,
      root_seq: rootMessage.conv_seq,
      messages: inThread,
      attachments: 2,
      attachments_kept: 1,
      files_not_removed: 0,
      tasks_unlinked: 2,
      runs_kept: 2,
      wakes_canceled: 1,
    });
    expect(deleted.body.event).toMatchObject({ kind: "event", content: "deleted a thread", thread_deleted: true, conv_seq: rootMessage.conv_seq, sender_handle: workspace.owner.handle });
    expect(told).toContainEqual({ conversationId: workspace.channelId, threadId, rootSeq: rootMessage.conv_seq });
    expect(inboxesChanged).toContain(workspace.ownerId);

    // The thread and its messages are gone; the text of its first message too, whose number an event keeps.
    expect(await database.db.select().from(conversations).where(eq(conversations.id, threadId))).toEqual([]);
    expect(await database.db.select().from(messages).where(eq(messages.conversationId, threadId))).toEqual([]);
    expect(await database.db.select({ id: messages.id }).from(messages).where(like(messages.content, "%4471%"))).toEqual([]);
    const page1 = (await api.read(workspace.owner, channel())).body;
    const seqs = page1.messages.map((message) => message.conv_seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, n) => seqs[0]! + n));
    const replaced = page1.messages.find((message) => message.conv_seq === rootMessage.conv_seq)!;
    expect(replaced).toMatchObject({ kind: "event", content: "deleted a thread", thread_deleted: true, sender_id: workspace.ownerId, sender_handle: workspace.owner.handle });
    expect(replaced.thread_replies).toBeUndefined();
    expect(await database.db.select().from(readStates).where(eq(readStates.targetId, threadId))).toEqual([]);
    expect(await database.db.select().from(wakes).where(eq(wakes.conversationId, threadId))).toEqual([]);

    // Tasks stay, no longer made from anything; Runs stay with what they spent, the one at work fenced.
    const origins = await database.db
      .select({ number: tasks.taskNumber, origin: tasks.originMessageId })
      .from(tasks)
      .where(inArray(tasks.taskNumber, [Number(fromReply.ref.slice(2)), Number(fromRoot.ref.slice(2))]));
    expect(origins.map((task) => task.origin)).toEqual([null, null]);
    expect((await api.task(workspace.owner, fromReply.ref)).status).toBe(200);
    const kept = await database.db
      .select({ id: runs.id, target: runs.targetConversationId, status: runs.status, input: runs.inputNewTokens })
      .from(runs)
      .where(inArray(runs.id, [finished.id, working.id]));
    expect(kept).toHaveLength(2);
    for (const run of kept) expect(run.target).toBeNull();
    expect(kept.find((run) => run.id === finished.id)?.input).toBe(1200);
    expect(ACTIVE_RUN_STATUSES).not.toContain(kept.find((run) => run.id === working.id)?.status);

    // Files: what only the thread linked to is gone, row and file; a file another attachment uses stays.
    const left = await database.db
      .select({ id: attachments.id, conversation: attachments.conversationId })
      .from(attachments)
      .where(inArray(attachments.id, [early.id, own.id, linked.id, twin.id]));
    expect(left.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: linked.id, conversation: workspace.channelId },
        { id: twin.id, conversation: workspace.channelId },
      ].toSorted((a, b) => a.id.localeCompare(b.id)),
    );
    expect(await store.has(keys.early)).toBe(false);
    expect(await store.has(keys.own)).toBe(true);
    expect(await store.has(keys.linked)).toBe(true);
    const download = await app.request(linked.path, { headers: { authorization: `Bearer ${workspace.owner.token}` } });
    expect(download.status).toBe(200);
    await download.arrayBuffer();

    // Nothing is said, made or kept under it again, and it cannot be deleted twice.
    const again = await api.send(workspace.owner, at, "One more");
    expect(again.status).toBe(404);
    expect(again.error?.message).toContain("deleted");
    const task = await api.createTask(workspace.owner, { title: "From the deleted", from_message: { target: channel(), seq: rootMessage.conv_seq } });
    expect(task.status).toBe(404);
    expect(task.error?.message).toContain("deleted");
    expect((await upload(at, "late.txt", randomBytes(8))).status).toBe(404);
    expect((await api.deleteThread(page, threadId)).status).toBe(404);
  });

  it("tells a retry of the send that wrote the message it was under that the message was deleted, and says nothing again", async () => {
    const attempt = { content: "Lunch at noon, table 12", idempotency_key: "attempt-7" };
    const first = await api.send(workspace.owner, channel(), attempt);
    expect(first.status).toBe(201);
    await send(`${channel()}:${first.body.message.conv_seq}`, "A reply");
    const threadId = (await api.read(workspace.owner, `${channel()}:${first.body.message.conv_seq}`)).body.conversation.id;
    expect((await api.deleteThread(page, threadId)).status).toBe(200);

    const retry = await api.send(workspace.owner, channel(), attempt);
    expect(retry.status).toBe(400);
    expect(retry.error?.message).toContain("deleted with its thread");
    expect(retry.error?.message).toContain("Its files may be gone too: attach them again.");
    expect(await database.db.select({ id: messages.id }).from(messages).where(like(messages.content, "%table 12%"))).toEqual([]);
    // The same words with a new key are a new message.
    expect((await api.send(workspace.owner, channel(), { ...attempt, idempotency_key: "attempt-8" })).status).toBe(201);
  });

  it("moves the conversation's mark of its last unread message back when that was the message the thread was under", async () => {
    const before = await send(channel(), "Still here");
    const { threadId } = await threadUnder(channel());
    const [{ lastSeq } = { lastSeq: 0 }] = await database.db
      .select({ lastSeq: conversations.lastSeq })
      .from(conversations)
      .where(eq(conversations.id, workspace.channelId));
    expect((await api.deleteThread(page, threadId)).status).toBe(200);
    const [after] = await database.db
      .select({ lastSeq: conversations.lastSeq, lastChatSeq: conversations.lastChatSeq, lastChatAt: conversations.lastChatAt })
      .from(conversations)
      .where(eq(conversations.id, workspace.channelId));
    expect(after).toEqual({ lastSeq, lastChatSeq: before.conv_seq, lastChatAt: new Date(before.created_at) });
  });

  it("is refused in an archived channel, under a direct conversation the owner only looks on at, and with something kept under it", async () => {
    const archivedRoom = await database.db.transaction((tx) => createConversation(tx, { kind: "channel" }, [workspace.ownerId]));
    const inArchived = await threadUnder(`#${archivedRoom.name}`);
    expect((await api.archiveChannel(workspace.owner, archivedRoom.id)).status).toBe(200);
    expect((await api.deleteThread(page, inArchived.threadId)).status).toBe(409);

    const other = await database.db.transaction((tx) => createActor(tx, "agent"));
    const direct = await database.db.transaction(async (tx) => {
      const dm = await createConversation(tx, { kind: "dm", dmKey: [workspace.agentId, other.id].toSorted().join(":") }, [workspace.agentId, other.id]);
      const said = await appendMessage(tx, { conversationId: dm.id, senderId: workspace.agentId, kind: "chat", content: "Between us", countsUnread: true, breaksFreshness: true });
      const thread = await threadOfKnownMessage(tx, dm.id, { id: said.id, senderId: workspace.agentId });
      return thread.id;
    });
    expect((await api.deleteThread(page, direct)).status).toBe(404);

    const withChild = await threadUnder(channel());
    await database.db.transaction(async (tx) => {
      const said = await appendMessage(tx, { conversationId: withChild.threadId, senderId: workspace.ownerId, kind: "chat", content: "Nested", countsUnread: true, breaksFreshness: true });
      await createConversation(tx, { kind: "thread", parentConversationId: withChild.threadId, parentMessageId: said.id });
    });
    expect((await api.deleteThread(page, withChild.threadId)).status).toBe(400);
    expect((await database.db.select().from(conversations).where(eq(conversations.id, withChild.threadId))).length).toBe(1);

    expect((await api.deleteThread(page, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await api.deleteThread(page, "not-an-id")).status).toBe(404);
  });
});
