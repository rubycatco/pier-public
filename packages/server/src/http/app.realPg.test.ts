import { eq, like, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ReceiptsResponse } from "@pier/shared/protocol";

import { markAllRead } from "../conversations/markRead.ts";
import type { Database } from "../db/client.ts";
import { conversationMembers, conversations, runs } from "../db/schema.ts";
import {
  createActor,
  createRealPgDatabase,
  seedWorkspace,
  startRun,
  untilABackendWaitsForLock,
  type RealPgDatabase,
} from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let observer: pg.Client;
beforeAll(async () => {
  server = await createRealPgDatabase();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  database = server.connect({ maxConnections: 8 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

const seed = () => database.db.transaction(seedWorkspace);
const oneTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index + 1);

describe("requests that race", () => {
  it("start one thread when several first replies to a message arrive at once", async () => {
    const { owner, agent, channelName } = await seed();
    const topic = await api.send(owner, `#${channelName}`, "topic");
    const thread = `#${channelName}:${topic.body.message.conv_seq}`;

    const sent = await Promise.all(
      oneTo(8).map((n) =>
        n % 2 === 0 ? api.send(owner, thread, `reply ${n}`) : api.send(agent, thread, { content: `reply ${n}`, force: true }),
      ),
    );

    expect(sent.map((result) => result.status)).toEqual(oneTo(8).map(() => 201));
    expect(new Set(sent.map((result) => result.body.message.conversation_id)).size).toBe(1);
    expect(sent.map((result) => result.body.message.conv_seq).toSorted((a, b) => a - b)).toEqual(oneTo(8));
    const threads = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.parentMessageId, topic.body.message.id));
    expect(threads).toHaveLength(1);
  });

  it("open one DM when several first messages arrive at once, from both sides", async () => {
    const { owner, agent } = await seed();

    const sent = await Promise.all(
      oneTo(8).map((n) =>
        n % 2 === 0
          ? api.send(owner, `@${agent.handle}`, `from the owner ${n}`)
          : api.send(agent, `@${owner.handle}`, { content: `from the agent ${n}`, force: true }),
      ),
    );

    expect(sent.map((result) => result.status)).toEqual(oneTo(8).map(() => 201));
    expect(new Set(sent.map((result) => result.body.message.conversation_id)).size).toBe(1);
    expect(sent.map((result) => result.body.message.conv_seq).toSorted((a, b) => a - b)).toEqual(oneTo(8));

    const dms = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(like(conversations.dmKey, `%${owner.id}%`));
    expect(dms).toHaveLength(1);
    const members = await database.db
      .select({ actorId: conversationMembers.actorId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, dms[0]?.id ?? ""));
    expect(members.map((member) => member.actorId).toSorted()).toEqual([owner.id, agent.id].toSorted());
  });

  it("store one message when the same idempotency key is sent several times at once", async () => {
    const { owner, channelId } = await seed();
    const body = { content: "deploy finished", idempotency_key: "deploy-42" };

    const sent = await Promise.all(oneTo(6).map(() => api.send(owner, channelId, body)));

    expect(sent.map((result) => result.status).toSorted()).toEqual([200, 200, 200, 200, 200, 201]);
    expect(new Set(sent.map((result) => result.body.message.id)).size).toBe(1);
    expect((await api.read(owner, channelId)).body.last_seq).toBe(1);
  });

  it("hold an agent's send to what was committed while it waited for the conversation", async () => {
    const { owner, agent, channelId } = await seed();
    await api.read(agent, channelId, "?unread=true");
    const ownerHasWritten = Promise.withResolvers<void>();
    const letOwnerCommit = Promise.withResolvers<void>();

    // The owner's message is written but not yet committed.
    const ownerSend = database.db.transaction(async (tx) => {
      const message = await appendMessage(tx, {
        conversationId: channelId,
        senderId: owner.id,
        kind: "chat",
        content: "stop, the plan changed",
        countsUnread: true,
        breaksFreshness: true,
      });
      ownerHasWritten.resolve();
      await letOwnerCommit.promise;
      return message;
    });
    await ownerHasWritten.promise;

    // The agent, which cannot see that message yet, sends and queues behind it.
    const agentSend = api.send(agent, channelId, "carrying out the plan");
    try {
      await untilABackendWaitsForLock(observer, "advisory");
    } finally {
      letOwnerCommit.resolve();
    }
    const [fromOwner, fromAgent] = await Promise.all([ownerSend, agentSend]);

    expect(fromAgent.status).toBe(409);
    expect(fromAgent.body.unseen?.map((message) => message.id)).toEqual([fromOwner.id]);
  });

  it("refuse a Run's message when the Run was ended while the message was on its way", async () => {
    const workspace = await seed();
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    const runIsEnding = Promise.withResolvers<void>();
    const letEndingCommit = Promise.withResolvers<void>();

    // The Run is being ended; the change is not yet committed.
    const ending = database.db.transaction(async (tx) => {
      await tx.update(runs).set({ status: "fenced" }).where(eq(runs.id, run.id));
      runIsEnding.resolve();
      await letEndingCommit.promise;
    });
    await runIsEnding.promise;

    // To the request the Run still looks live, so it gets as far as writing.
    const sending = api.send(run.asRun, workspace.channelId, "one last thing");
    try {
      await untilABackendWaitsForLock(observer, "transactionid");
    } finally {
      letEndingCommit.resolve();
    }
    const [, sent] = await Promise.all([ending, sending]);

    expect([sent.status, sent.error?.code]).toEqual([409, "LEASE_FENCED"]);
    expect((await api.read(workspace.owner, workspace.channelId)).body.last_seq).toBe(0);
  });

  it("keep a concurrent @mention unread when it commits after markAllRead snapshots sequence numbers", async () => {
    const { owner, agent, channelName } = await seed();
    const colleague = await database.db.transaction((tx) => createActor(tx, "human"));
    const task = (await api.createTask(owner, { title: "Concurrent clear", home: `#${channelName}`, assignee: agent.handle })).body.task;
    const doc = (await api.createDoc(owner, { title: "Concurrent doc", home: `#${channelName}`, content: "Line 1." })).body.doc;
    await api.comment(colleague, doc.ref, { quote: "Line 1.", body: `@${owner.handle} thoughts?` });
    expect((await api.inbox(owner)).body.docs?.needs_me).toBe(1);

    const before = (await api.send(colleague, task.ref, `@${owner.handle} earlier`)).body.message;
    let duringId = "";

    const cleared = await markAllRead(
      database.db,
      { id: owner.id, handle: owner.handle, kind: "human", role: "owner" },
      "task",
      {
        afterSnapshot: async () => {
          const arrived = (await api.send(colleague, task.ref, `@${owner.handle} concurrent`)).body.message;
          duringId = arrived.id;
        },
      },
    );
    expect(cleared).toEqual({ marked: 1 });

    const inbox = (await api.inbox(owner)).body;
    expect(inbox.board).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });
    expect(inbox.docs).toEqual({ needs_me: 1, needs_me_capped: false, has_unread: true });

    const receipts = await api.call<ReceiptsResponse>(
      owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(task.ref)}/receipts?from_seq=1&to_seq=10`,
    );
    expect(receipts.body.receipts[before.id]?.find((entry) => entry.actor_id === owner.id)).toMatchObject({ state: "read" });
    expect(receipts.body.receipts[duringId]?.find((entry) => entry.actor_id === owner.id)).toMatchObject({ state: "pending" });
  });

  it("paginates include_read=true across sub-millisecond and identical timestamps without dropping rows on real Postgres", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;

    // Three participated objects whose timestamps differ by 800 microseconds within the same millisecond, plus a tied timestamp.
    const t1 = (await api.createTask(owner, { title: "Microsecond Task A", home: channel })).body.task;
    const t2 = (await api.createTask(owner, { title: "Microsecond Task B", home: channel })).body.task;
    const d1 = (await api.createDoc(owner, { title: "Microsecond Doc C", home: channel, content: "Spec." })).body.doc;
    const rootMsg = (await api.send(owner, channel, "Microsecond Thread D")).body.message;
    const threadTarget = `${channel}:${rootMsg.conv_seq}`;
    const reply = (await api.send(agent, threadTarget, { content: "Read reply.", force: true })).body.message;
    await api.markRead(owner, threadTarget, { up_to_seq: reply.conv_seq });

    await database.db.execute(
      sql`UPDATE conversations SET created_at = '2026-12-08T10:56:41.123900Z'::timestamptz, last_chat_at = NULL WHERE id = ${t1.workroom_conversation_id}::uuid`,
    );
    await database.db.execute(
      sql`UPDATE tasks SET created_at = '2026-12-08T10:56:41.123900Z'::timestamptz, updated_at = '2026-12-08T10:56:41.123900Z'::timestamptz WHERE id = ${t1.id}::uuid`,
    );
    // Same millisecond `.123...Z`, 800 microseconds earlier than `t1`: JS Date truncation to `.123Z` would skip `t2`!
    await database.db.execute(
      sql`UPDATE conversations SET created_at = '2026-12-08T10:56:41.123100Z'::timestamptz, last_chat_at = NULL WHERE id = ${t2.workroom_conversation_id}::uuid`,
    );
    await database.db.execute(
      sql`UPDATE tasks SET created_at = '2026-12-08T10:56:41.123100Z'::timestamptz, updated_at = '2026-12-08T10:56:41.123100Z'::timestamptz WHERE id = ${t2.id}::uuid`,
    );
    // Exact microsecond tie with `t2` on `d1`.
    await database.db.execute(
      sql`UPDATE conversations SET created_at = '2026-12-08T10:56:41.123100Z'::timestamptz, last_chat_at = NULL WHERE id = ${d1.conversation_id}::uuid`,
    );
    await database.db.execute(
      sql`UPDATE docs SET created_at = '2026-12-08T10:56:41.123100Z'::timestamptz, updated_at = '2026-12-08T10:56:41.123100Z'::timestamptz WHERE id = ${d1.id}::uuid`,
    );

    const collected: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 6; step += 1) {
      const qs = `?include_read=true&limit=1${cursor === undefined ? "" : `&before=${encodeURIComponent(cursor)}`}`;
      const page = (await api.inbox(owner, qs)).body;
      collected.push(...page.entries.map((entry) => entry.conversation.target));
      if (page.next_before === null || page.next_before === undefined) break;
      cursor = page.next_before;
    }

    expect(new Set(collected)).toEqual(new Set([threadTarget, t1.ref, t2.ref, d1.ref]));
    expect(collected).toHaveLength(4);
  });
});
