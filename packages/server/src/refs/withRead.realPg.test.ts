import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ReadMessagesResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type TestActor } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";

/**
 * `refs=new` across transactions that overlap a read (T-218, tibo at T-218:11). A message's time is when its
 * transaction began, so one that began before a read and commits after it must still be new to the next read; the
 * owner chose a place listed twice over one never listed (T-218 [14]).
 */

let server: RealPgDatabase;
let database: Database;
let writer: Database;
let api: ApiClient;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  writer = server.connect({ maxConnections: 2 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await server.drop();
});

async function read(actor: TestActor, target: string, query: string): Promise<ReadMessagesResponse> {
  const page = await api.read(actor, target, query);
  expect([page.status, page.error?.message], `reading ${target}${query}`).toEqual([200, undefined]);
  return page.body;
}

const excerpts = async (actor: TestActor, target: string, query: string): Promise<string[]> =>
  (await read(actor, target, query)).refs?.sources.map((source) => source.excerpt) ?? ["(no refs)"];

/** A transaction that writes `content` in the channel and stays open until `commit` is called. */
function heldOpen(channelId: string, sender: TestActor, content: string) {
  const written = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const done = writer.db.transaction(async (tx) => {
    await appendMessage(tx, { conversationId: channelId, senderId: sender.id, kind: "chat", content, countsUnread: true, breaksFreshness: true });
    written.resolve();
    await commit.promise;
  });
  return { written: written.promise, commit: async () => (commit.resolve(), await done) };
}

describe("refs=new and transactions that overlap a read", () => {
  it("lists a place whose transaction began before a read and committed after it, once, at the next read", async () => {
    const { owner, agent, channelId } = await database.db.transaction(seedWorkspace);
    const made = await api.createTask(owner, { title: "Deploy" });
    const task = made.body.task.ref;
    await api.send(owner, task, { content: "Plan.", force: true });
    expect(await excerpts(agent, task, "?refs=all")).toEqual([]);

    const late = heldOpen(channelId, owner, `A: began first, on ${task}`);
    await late.written;
    expect(await excerpts(agent, task, "?unread=true&refs=new")).toEqual([]);
    await late.commit();

    expect(await excerpts(agent, task, "?unread=true&refs=new")).toEqual([`A: began first, on ${task}`]);
    expect(await excerpts(agent, task, "?unread=true&refs=new")).toEqual([]);
  });

  it("shows at once what committed while another transaction was open, and may list it once more, never lose it", async () => {
    const { owner, agent, channelId } = await database.db.transaction(seedWorkspace);
    const made = await api.createTask(owner, { title: "Deploy" });
    const task = made.body.task.ref;
    await api.send(owner, task, { content: "Plan.", force: true });
    expect(await excerpts(agent, task, "?refs=all")).toEqual([]);

    const open = heldOpen(channelId, owner, `A: still open, on ${task}`);
    await open.written;
    // Elsewhere than the channel, whose lock A holds.
    const elsewhere = (await api.createTask(owner, { title: "Release" })).body.task.ref;
    const sent = await api.send(owner, elsewhere, { content: `C: committed, on ${task}`, force: true });
    expect(sent.status, sent.error?.message).toBe(201);

    // A full read shows C as it is now, though A is open.
    expect(await excerpts(agent, task, "?refs=all")).toEqual([`C: committed, on ${task}`]);
    await open.commit();
    // C again (the price chosen), and A, which committed after; then nothing.
    expect((await excerpts(agent, task, "?unread=true&refs=new")).toSorted()).toEqual([`A: still open, on ${task}`, `C: committed, on ${task}`]);
    expect(await excerpts(agent, task, "?unread=true&refs=new")).toEqual([]);
  });
});
