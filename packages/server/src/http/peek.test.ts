// A page that moves nothing for its reader is read without anything a write needs (T-1748): `peek=true` in a read-only
// transaction, and neither it nor the owner's look at two others' direct conversation says how its commit is to wait.

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import type { Database } from "../db/client.ts";
import { messageReceipts, readStates } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace, startRun, type TestActor } from "../db/testing.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

// Read as asyncCommit.ts loads: as in production, message traffic commits without waiting for the disk.
vi.hoisted(() => { process.env.PIER_ASYNC_MESSAGE_COMMIT = "1"; });

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await database.close(); });

const dialect = new PgDialect();
/** The transactions `work` takes: whether each may write, and whether it sets how its commit waits. */
async function transactionsOf(work: () => Promise<unknown>): Promise<{ readonly readOnly: boolean; readonly setsCommit: boolean }[]> {
  const taken: { readOnly: boolean; setsCommit: boolean }[] = [];
  const begin = database.db.transaction.bind(database.db);
  const watched = vi.spyOn(database.db, "transaction").mockImplementation((inside, config) => {
    const one = { readOnly: config?.accessMode === "read only", setsCommit: false };
    taken.push(one);
    return begin((tx) => {
      const execute = tx.execute.bind(tx);
      vi.spyOn(tx, "execute").mockImplementation((query) => {
        if (dialect.sqlToQuery(query as SQL).sql.includes("synchronous_commit")) one.setsCommit = true;
        return execute(query);
      });
      return inside(tx);
    }, config);
  });
  await work();
  watched.mockRestore();
  return taken;
}

async function world() {
  const workspace = await database.db.transaction(seedWorkspace);
  const { owner, agent, channelName } = workspace;
  const other = await database.db.transaction((tx) => createActor(tx, "agent"));
  const channel = `#${channelName}`;
  const say = async (as: TestActor, target: string, content: string) => {
    const sent = await api.send(as, target, { content, force: true });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body.message;
  };
  const topic = await say(agent, channel, `@${owner.handle} what do you think?`);
  await say(owner, channel, `@${agent.handle} and you?`);
  await say(agent, `${channel}:${topic.conv_seq}`, `@${owner.handle} here too`);
  await say(owner, `${channel}:${topic.conv_seq}`, `@${agent.handle} and here`);
  await say(agent, `@${owner.handle}`, "Directly");
  const task = (await api.createTask(owner, { title: "A Task", assignee: agent.handle, brief: "Do it." })).body.task;
  const doc = (await api.createDoc(owner, { title: "A Doc", content: "One line.\n", home: channel })).body.doc;
  const between = await say(agent, `@${other.handle}`, "Between us");
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  return { owner, agent, asRun: run.asRun, page: await api.webLogin(owner), channel, places: [channel, `${channel}:${topic.conv_seq}`, task.ref, doc.ref], between: between.conversation_id };
}

const moved = async () => ({ cursors: await database.db.select().from(readStates), receipts: await database.db.select().from(messageReceipts) });

it("peeks at any conversation in a read-only transaction, shows what a read shows, and moves nothing", async () => {
  const { owner, agent, asRun, page, places } = await world();
  const before = await moved();
  const peeked = new Map<string, unknown>();
  for (const [who, reader, direct] of [["page", page, `@${agent.handle}`], ["owner", owner, `@${agent.handle}`], ["run", asRun, `@${owner.handle}`]] as const) {
    for (const place of [...places, direct]) {
      const taken = await transactionsOf(async () => {
        const read = await api.read(reader, place, "?peek=true&include_previews=true");
        expect(read.status, `${who} ${place} ${JSON.stringify(read.body)}`).toBe(200);
        peeked.set(`${who} ${place}`, read.body.messages.map((message) => message.id));
      });
      expect(taken, `${who} ${place}`).toEqual([{ readOnly: true, setsCommit: false }]);
    }
  }
  expect(await moved()).toEqual(before);

  // Read in full, the same messages, and what was meant for the reader is read.
  for (const place of [...places, `@${agent.handle}`]) {
    let ids: string[] = [];
    const taken = await transactionsOf(async () => { ids = (await api.read(page, place, "?include_previews=true")).body.messages.map((message) => message.id); });
    expect(taken, place).toEqual([{ readOnly: false, setsCommit: true }]);
    expect(ids.length, place).toBeGreaterThan(0);
    expect(ids, place).toEqual(peeked.get(`page ${place}`));
  }
  expect(await moved()).not.toEqual(before);
});

it("sets nothing for the commit when the owner looks on at two others' direct conversation", async () => {
  const { page, between } = await world();
  const before = await moved();
  const taken = await transactionsOf(async () => {
    const looked = await api.read(page, between);
    expect(looked.body.conversation.between).toHaveLength(2);
  });
  expect(taken).toEqual([{ readOnly: false, setsCommit: false }]);
  expect(await moved()).toEqual(before);
});
