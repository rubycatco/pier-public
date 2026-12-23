import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database, DbTx } from "../db/client.ts";
import { conversations, messages } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type TestActor } from "../db/testing.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = () => inTx(seedWorkspace);
const human = () => inTx((tx) => createActor(tx, "human"));

async function say(actor: TestActor, target: string, text: string) {
  const sent = await api.send(actor, target, text);
  expect([sent.status, sent.error?.message], `sending "${text}" to ${target}`).toEqual([201, undefined]);
  return sent.body.message;
}

describe("replying in a thread", () => {
  it("starts the thread under a channel's message with the first reply, and reuses it after", async () => {
    const { owner, channelName } = await seed();
    const other = await human();
    const channel = `#${channelName}`;
    const topic = await say(owner, channel, "topic");
    const thread = `${channel}:${topic.conv_seq}`;

    const first = await say(other, thread, "first reply");
    const second = await say(owner, thread, "second reply");

    expect(first.conversation_id).not.toBe(topic.conversation_id);
    expect([second.conversation_id, first.conv_seq, second.conv_seq]).toEqual([first.conversation_id, 1, 2]);
    const read = await api.read(other, thread);
    expect(read.body.conversation).toMatchObject({ id: first.conversation_id, kind: "thread", target: thread });
    expect(read.body.messages.map((message) => message.content)).toEqual(["first reply", "second reply"]);
    // The channel itself is unchanged: one message, which now has a thread of two replies.
    const inChannel = await api.read(other, channel);
    expect(inChannel.body.messages.map((message) => [message.content, message.thread_replies, message.thread_chat_replies])).toEqual([
      ["topic", 2, 2],
    ]);
    expect((await api.threads(other, channel)).body).toEqual({
      threads: [{
        seq: topic.conv_seq, target: thread, replies: 2, chat_replies: 2,
        last_reply_at: second.created_at, repliers: [owner.handle, other.handle],
      }],
    });
  });

  it("names a thread's three newest repliers, the last one first", async () => {
    const { owner, agent, channelName } = await seed();
    const [ada, bob] = [await human(), await human()];
    const channel = `#${channelName}`;
    const topic = await say(owner, channel, "topic");
    const thread = `${channel}:${topic.conv_seq}`;
    await say(ada, thread, "one");
    await say(owner, thread, "two");
    await say(bob, thread, "three");
    await say(ada, thread, "four");
    const last = (await api.send(agent, thread, { content: "five", force: true })).body.message;

    const [listed] = (await api.threads(owner, channel)).body.threads;
    expect(listed).toMatchObject({ chat_replies: 5, last_reply_at: last.created_at, repliers: [agent.handle, ada.handle, bob.handle] });
  });

  it("previews the last three replies of the threads asked for, on one line each, without reading them (T-655)", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;
    const busy = await say(owner, channel, "busy topic");
    const quiet = await say(owner, channel, "quiet topic");
    await say(owner, channel, "no thread here");
    const busyThread = `${channel}:${busy.conv_seq}`;
    await say(owner, busyThread, "first");
    expect((await api.send(agent, busyThread, { content: "second", force: true })).status).toBe(201);
    const long = `TL;DR: 很长。\n\n## Heading\n\n${"很长的回复".repeat(200)}\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
    expect((await api.send(agent, busyThread, { content: long, force: true })).status).toBe(201);
    await api.send(agent, busyThread, { content: `fourth, @${owner.handle}\nwith a second line`, force: true });
    await say(owner, `${channel}:${quiet.conv_seq}`, "only one");
    const unreadBefore = (await api.inbox(owner, "?kind=thread")).body.entries.find((entry) => entry.conversation.target === busyThread)?.unread;

    const previewed = (await api.threads(owner, channel, `${busy.conv_seq},${quiet.conv_seq},999`)).body.threads;
    expect(previewed.map((thread) => [thread.seq, thread.chat_replies, thread.latest_replies?.map((reply) => reply.sender_handle)])).toEqual([
      [quiet.conv_seq, 1, [owner.handle]],
      [busy.conv_seq, 4, [agent.handle, agent.handle, agent.handle]],
    ]);
    const lines = previewed[1]!.latest_replies!.map((reply) => reply.text);
    expect(lines[0]).toBe("second");
    expect(lines[1]!.startsWith("TL;DR: 很长。 Heading 很长的回复")).toBe(true);
    expect([...lines[1]!].length).toBeLessThanOrEqual(120);
    expect(lines[2]).toBe(`fourth, @${owner.handle} with a second line`);
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
    // Asking for previews reads nothing: the replies are as unread as before.
    expect((await api.inbox(owner, "?kind=thread")).body.entries.find((entry) => entry.conversation.target === busyThread)?.unread).toBe(unreadBefore);
    expect(unreadBefore).toBe(3);
    // Without `previews` the list stays as it was, with no reply text.
    expect((await api.threads(owner, channel)).body.threads.every((thread) => thread.latest_replies === undefined)).toBe(true);
  });

  it("gives a page read with include_previews=true the summaries of its threads, as /threads and its previews do (T-1133)", async () => {
    const { owner, agent, channelName } = await seed();
    const other = await human();
    const channel = `#${channelName}`;
    const reported = await say(owner, channel, "a Task's only");
    const busy = await say(owner, channel, "busy topic");
    await say(owner, channel, "no thread here");
    const quiet = await say(owner, channel, "quiet topic");
    const busyThread = `${channel}:${busy.conv_seq}`;
    await say(other, busyThread, "one");
    await say(owner, busyThread, "two");
    expect((await api.send(agent, busyThread, { content: "three", force: true })).status).toBe(201);
    await say(other, busyThread, "four");
    await say(owner, `${channel}:${quiet.conv_seq}`, "only one");
    const task = (await api.createTask(owner, {
      title: "Report only", home: channel, assignee: agent.handle, from_message: { target: channel, seq: reported.conv_seq },
    })).body.task;
    expect((await api.updateTask(agent, task.ref, { status: "in_progress" })).status).toBe(200);
    expect((await api.updateTask(agent, task.ref, { status: "done", result: "Done, nothing to discuss." })).status).toBe(200);
    const unreadBefore = (await api.inbox(owner, "?kind=thread")).body.entries.find((entry) => entry.conversation.target === busyThread)?.unread;

    const page = await api.read(owner, channel, "?include_previews=true");
    expect(page.status).toBe(200);
    const summaries = page.body.thread_summaries;
    // Newest message first, only those with a thread, each as `?previews=` gives it, which adds to what `/threads` says.
    expect(summaries?.map((thread) => thread.seq)).toEqual([quiet.conv_seq, busy.conv_seq, reported.conv_seq]);
    expect(summaries).toEqual((await api.threads(owner, channel, [quiet, busy, reported].map((m) => m.conv_seq).join(","))).body.threads);
    const listed = (await api.threads(owner, channel)).body.threads;
    for (const summary of summaries ?? []) expect(summary).toMatchObject(listed.find((thread) => thread.seq === summary.seq)!);
    expect(summaries?.[1]).toMatchObject({
      target: busyThread, replies: 4, chat_replies: 4, repliers: [other.handle, agent.handle, owner.handle],
      latest_replies: [{ sender_handle: owner.handle, text: "two" }, { sender_handle: agent.handle, text: "three" }, { sender_handle: other.handle, text: "four" }],
    });
    // A thread of what a Task said, with no reply, still has its summary, and the Task's report in it.
    expect(summaries?.[2]).toEqual({
      seq: reported.conv_seq, target: `${channel}:${reported.conv_seq}`, replies: 2, chat_replies: 0, last_reply_at: null, repliers: [],
      latest_replies: [], latest_report: { seq: 2, task_ref: task.ref, status: "done", text: "Done, nothing to discuss." },
      conclusion: {
        answers: [{
          seq: 2, by: agent.handle, at: expect.any(String), line: "Done, nothing to discuss.", whole: true, report: { task_ref: task.ref, status: "done" },
        }],
        pending: false,
      },
    });
    // The threads' replies are as unread as before.
    expect((await api.inbox(owner, "?kind=thread")).body.entries.find((entry) => entry.conversation.target === busyThread)?.unread).toBe(unreadBefore);

    // Only the page's threads: an older page has its own, and a page with none says so.
    const older = await api.read(owner, channel, `?peek=true&include_previews=true&before=${quiet.conv_seq}&limit=2`);
    expect([older.body.messages.map((m) => m.conv_seq), older.body.thread_summaries?.map((thread) => thread.seq)]).toEqual([
      [busy.conv_seq, busy.conv_seq + 1], [busy.conv_seq],
    ]);
    const none = await api.read(owner, channel, `?peek=true&include_previews=true&after=${busy.conv_seq}&limit=1`);
    expect([none.body.messages.map((m) => m.content), none.body.thread_summaries]).toEqual([["no thread here"], []]);
    // A conversation that has no threads has none to summarize.
    expect((await api.read(owner, busyThread, "?peek=true&include_previews=true")).body.thread_summaries).toEqual([]);
    // Without the parameter the page is as it was.
    const plain = await api.read(owner, channel, "?peek=true");
    expect(Object.keys(plain.body)).not.toContain("thread_summaries");
    expect(plain.body.messages).toEqual(page.body.messages);
    expect((await api.read(owner, channel, "?include_previews=yes")).status).toBe(400);
  });

  it("refuses previews for anything but 1 to 50 message numbers", async () => {
    const { owner, channelName } = await seed();
    const channel = `#${channelName}`;
    for (const bad of ["", "0", "1,x", "-3", Array.from({ length: 51 }, (_, i) => i + 1).join(",")]) {
      expect((await api.threads(owner, channel, bad)).status, bad).toBe(400);
    }
    expect((await api.threads(owner, channel, Array.from({ length: 50 }, (_, i) => i + 1).join(","))).status).toBe(200);
  });

  it("lists the latest 500 threads in order, including threads with only events", async () => {
    const { owner, channelId, channelName } = await seed();
    const topics = Array.from({ length: 502 }, (_, i) => ({
      id: randomUUID(),
      conversationId: channelId,
      convSeq: i + 1,
      senderId: owner.id,
      kind: "chat" as const,
      content: "Topic",
    }));
    // The newest channel message has no thread. The oldest thread falls outside the requested page.
    const threads = topics.slice(0, -1).map((topic) => ({
      id: randomUUID(),
      kind: "thread" as const,
      parentConversationId: channelId,
      parentMessageId: topic.id,
      lastSeq: 1,
    }));
    await inTx(async (tx) => {
      await tx.insert(messages).values(topics);
      await tx.insert(conversations).values(threads);
      await tx.insert(messages).values(threads.map((thread, i): typeof messages.$inferInsert => ({
        conversationId: thread.id,
        convSeq: 1,
        senderId: owner.id,
        kind: i % 2 === 0 ? "event" : "chat",
        content: "Reply",
      })));
    });

    const listed = await api.threads(owner, `#${channelName}`);
    expect(listed.body.threads).toEqual(topics.slice(1, -1).toReversed().map(({ convSeq }) => ({
      seq: convSeq, target: `#${channelName}:${convSeq}`, replies: 1, chat_replies: convSeq % 2 === 0 ? 1 : 0,
      ...(convSeq % 2 === 0 ? { last_reply_at: expect.any(String), repliers: [owner.handle] } : { last_reply_at: null, repliers: [] }),
    })));
  });

  it("also takes the conversation id of the thread", async () => {
    const { owner, channelName } = await seed();
    const topic = await say(owner, `#${channelName}`, "topic");
    const reply = await say(owner, `#${channelName}:${topic.conv_seq}`, "reply");

    const again = await say(owner, reply.conversation_id, "again, by id");
    expect([again.conversation_id, again.conv_seq]).toEqual([reply.conversation_id, 2]);
  });

  it("makes one thread when two replies to the same message race", async () => {
    const { owner, channelName } = await seed();
    const topic = await say(owner, `#${channelName}`, "topic");
    const thread = `#${channelName}:${topic.conv_seq}`;

    const replies = await Promise.all([1, 2, 3].map((n) => api.send(owner, thread, `reply ${n}`)));

    expect(replies.map((reply) => reply.status)).toEqual([201, 201, 201]);
    expect(new Set(replies.map((reply) => reply.body.message.conversation_id)).size).toBe(1);
    expect(replies.map((reply) => reply.body.message.conv_seq).toSorted()).toEqual([1, 2, 3]);
  });

  it("puts the thread in the inbox of whoever wrote the message, without a mention, including a plain-text topic summary", async () => {
    const { owner, agent, channelName } = await seed();
    const topic = await say(agent, `#${channelName}`, "## **API 约定** (`v1`)\n> 讨论 [OpenAPI](/docs/API.md) 兼容策略");
    await say(owner, `#${channelName}:${topic.conv_seq}`, "a reply that names nobody");

    const inboxEntries = (await api.inbox(agent)).body.entries;
    const threads = inboxEntries.filter((entry) => entry.conversation.kind === "thread");
    expect(threads.map((entry) => [entry.conversation.target, entry.unread, entry.topic])).toEqual([
      [`#${channelName}:${topic.conv_seq}`, 1, "API 约定 (v1) 讨论 OpenAPI 兼容策略"],
    ]);
    // Non-thread inbox entries do not carry `topic`.
    await say(owner, `@${agent.handle}`, "direct ping");
    const dmEntry = (await api.inbox(agent)).body.entries.find((entry) => entry.conversation.kind === "dm");
    expect(dmEntry).toBeDefined();
    expect(dmEntry).not.toHaveProperty("topic");
  });

  it("distinguishes projection-only threads (`chat_replies: 0`) from threads with chat replies while keeping `replies` additive-compatible", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;
    const projectionOnlyRoot = await say(owner, channel, "Spawn two Tasks with no chat replies");
    const mixedRoot = await say(owner, channel, "Spawn a Task and also discuss in thread");
    const untouchedRoot = await say(owner, channel, "No thread at all");

    const taskA = (
      await api.createTask(owner, {
        title: "First Task",
        home: channel,
        assignee: agent.handle,
        from_message: { target: channel, seq: projectionOnlyRoot.conv_seq },
      })
    ).body.task;
    const taskB = (
      await api.createTask(owner, {
        title: "Second Task",
        home: channel,
        assignee: agent.handle,
        from_message: { target: channel, seq: projectionOnlyRoot.conv_seq },
      })
    ).body.task;
    expect((await api.updateTask(agent, taskA.ref, { status: "in_progress" })).status).toBe(200);
    expect((await api.updateTask(agent, taskA.ref, { status: "done", result: "Done A." })).status).toBe(200);
    expect((await api.updateTask(agent, taskB.ref, { status: "in_progress" })).status).toBe(200);
    expect((await api.updateTask(agent, taskB.ref, { status: "done", result: "Done B." })).status).toBe(200);

    const mixedTask = (
      await api.createTask(owner, {
        title: "Mixed Task",
        home: channel,
        assignee: agent.handle,
        from_message: { target: channel, seq: mixedRoot.conv_seq },
      })
    ).body.task;
    expect((await api.updateTask(agent, mixedTask.ref, { status: "in_progress" })).status).toBe(200);
    expect((await api.updateTask(agent, mixedTask.ref, { status: "done", result: "Done mixed." })).status).toBe(200);
    await say(owner, `${channel}:${mixedRoot.conv_seq}`, "Follow-up chat reply in the thread");

    expect((await api.threads(owner, channel)).body).toEqual({
      threads: [
        // Each Task said in the thread when it was made, and again when it was done.
        {
          seq: mixedRoot.conv_seq,
          target: `${channel}:${mixedRoot.conv_seq}`,
          replies: 3,
          chat_replies: 1,
          last_reply_at: expect.any(String),
          repliers: [owner.handle],
        },
        {
          seq: projectionOnlyRoot.conv_seq,
          target: `${channel}:${projectionOnlyRoot.conv_seq}`,
          replies: 4,
          chat_replies: 0,
          last_reply_at: null,
          repliers: [],
        },
      ],
    });

    const page = (await api.read(owner, channel)).body.messages;
    expect(page.map((message) => [message.conv_seq, message.thread_replies, message.thread_chat_replies])).toEqual([
      [projectionOnlyRoot.conv_seq, 4, 0],
      [mixedRoot.conv_seq, 3, 1],
      [untouchedRoot.conv_seq, undefined, undefined],
    ]);
  });

  it("refuses a thread under a message that does not exist, and any under a DM", async () => {
    const { owner, agent, channelName } = await seed();
    await say(owner, `@${agent.handle}`, "hello");

    const missing = await api.send(owner, `#${channelName}:7`, "anyone?");
    expect([missing.status, missing.error?.message]).toEqual([400, `#${channelName} has no message 7.`]);
    const missingInDirect = await api.send(owner, `@${agent.handle}:7`, "anyone?");
    expect([missingInDirect.status, missingInDirect.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect(missingInDirect.error?.message).toContain("direct conversations have no threads");
    expect((await api.send(owner, `#no-such-channel:1`, "?")).status).toBe(404);
    // Reading a thread nobody has replied in yet finds no conversation: it exists from its first reply.
    const topic = await say(owner, `#${channelName}`, "topic");
    const thread = `#${channelName}:${topic.conv_seq}`;
    const unanswered = await api.read(owner, thread);
    expect([unanswered.status, unanswered.error?.code, unanswered.error?.message]).toEqual([
      404,
      "CONVERSATION_NOT_FOUND",
      `Message ${topic.conv_seq} of #${channelName} has no replies yet, so ${thread} has nothing to read. Send to ${thread} to start its thread.`,
    ]);
    const nothing = await api.read(owner, `#${channelName}:7`);
    expect([nothing.status, nothing.error?.message]).toEqual([404, `Conversation #${channelName}:7 was not found`]);
  });

  it("says a thread has no replies yet only to one who can see its message", async () => {
    const { owner } = await seed();
    const outsider = await human();
    const name = `quiet-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name }, [owner.id]));
    const topic = await say(owner, `#${name}`, "members only, no replies");
    const thread = `#${name}:${topic.conv_seq}`;

    expect((await api.read(owner, thread)).error?.message).toContain("has no replies yet");
    // To an outsider, the message that exists reads exactly as one that does not, and as a channel that does not.
    for (const target of [thread, `#${name}:${topic.conv_seq + 1}`, `#no-such-${name}:1`]) {
      const read = await api.read(outsider, target);
      expect([read.status, read.error?.code, read.error?.message]).toEqual([404, "CONVERSATION_NOT_FOUND", `Conversation ${target} was not found`]);
    }
  });

  it("answers for a thread in a private channel to an outsider as for one that does not exist", async () => {
    const { owner } = await seed();
    const outsider = await human();
    const name = `secret-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name }, [owner.id]));
    const topic = await say(owner, `#${name}`, "members only");
    await say(owner, `#${name}:${topic.conv_seq}`, "a reply");

    expect((await api.read(outsider, `#${name}:${topic.conv_seq}`)).status).toBe(404);
    expect((await api.send(outsider, `#${name}:${topic.conv_seq}`, "let me in")).status).toBe(404);
    expect((await api.send(outsider, `#${name}:${topic.conv_seq + 1}`, "or here")).status).toBe(404);
    expect((await api.threads(outsider, `#${name}`)).status).toBe(404);
  });

  it("refuses to start a thread in an archived channel", async () => {
    const { owner } = await seed();
    const name = `old-${randomUUID().slice(0, 8)}`;
    const channel = await inTx((tx) => createConversation(tx, { kind: "channel", name }, [owner.id]));
    const topic = await say(owner, `#${name}`, "before it was archived");
    await inTx((tx) => tx.execute(`UPDATE conversations SET archived_at = now() WHERE id = '${channel.id}'`));

    expect((await api.send(owner, `#${name}:${topic.conv_seq}`, "too late")).status).toBe(404);
  });
});
