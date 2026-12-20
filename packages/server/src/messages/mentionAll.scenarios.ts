import { and, eq, lte } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Database, DbTx } from "../db/client.ts";
import { actors, conversations, messages, readStates } from "../db/schema.ts";
import { createActor, createConversation, joinConversation, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

const sorted = (...ids: string[]): string[] => ids.toSorted();

/**
 * `@all` (T-402, mentionAll.ts) through the API, as the server wires it: on PGlite with the other unit tests, and
 * on a real Postgres server with `pnpm test:pg`.
 */
export function describeMentionAll(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;

  beforeAll(async () => {
    ({ database, close } = await open());
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  });
  afterAll(async () => {
    await close();
  });

  const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
  const agent = () => inTx((tx) => createActor(tx, "agent", { runtime: "claude" }));

  /** The messages that need the agent in the conversation and that it is not done with, by `conv_seq`. */
  async function needing(agentId: string, conversationId: string): Promise<number[]> {
    const needs = await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT);
    return needs.find((need) => need.agentId === agentId && need.conversationId === conversationId)?.causes.map((cause) => cause.convSeq) ?? [];
  }

  async function following(actorId: string, conversationId: string): Promise<boolean | undefined> {
    const [state] = await database.db
      .select({ following: readStates.following })
      .from(readStates)
      .where(and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId)));
    return state?.following;
  }

  /** What a turn that was given the conversation up to `seq` in full, and shown it, and ended well, leaves behind. */
  const turnEnded = async (agentId: string, conversationId: string, seq: number) => {
    const shown = (
      await database.db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), lte(messages.convSeq, seq)))
    ).map(({ id }) => ({ id, delivery: seq }));
    await inTx((tx) => acknowledgeDeliveries(tx, agentId, { [conversationId]: { delivered: seq, read: { from: 0, to: seq }, shown } }, { markRead: true }));
  };

  const threadOf = async (channelId: string, seq: number): Promise<string> => {
    const [thread] = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .innerJoin(messages, eq(messages.id, conversations.parentMessageId))
      .where(and(eq(conversations.kind, "thread"), eq(messages.conversationId, channelId), eq(messages.convSeq, seq)));
    if (thread === undefined) throw new Error(`No thread under ${seq}`);
    return thread.id;
  };

  describe(`@all ${where}`, () => {
    let world: Workspace;
    let channel: string;
    /** On standby in the channel, as every agent is by default. */
    let quiet: TestActor;
    let archived: TestActor;
    /** Sees the public channel without being in it. */
    let outsider: TestActor;

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
      quiet = await agent();
      archived = await agent();
      outsider = await agent();
      await inTx(async (tx) => {
        await joinConversation(tx, world.channelId, quiet.id);
        await joinConversation(tx, world.channelId, archived.id);
        await tx.update(actors).set({ archivedAt: new Date() }).where(eq(actors.id, archived.id));
      });
    });

    it("mentions everyone in the channel when a person writes it, the sender and archived agents left out", async () => {
      const sent = await api.send(world.owner, channel, "@all we deploy at ten");

      expect(sent.status).toBe(201);
      expect(sent.body.message.mentions).toEqual(sorted(world.agentId, quiet.id));
      expect(sent.body.message.mentions_all).toBe(2);
      expect(sent.body.joined).toBeUndefined();
      expect(await needing(quiet.id, world.channelId)).toEqual([sent.body.message.conv_seq]);
      expect(await needing(outsider.id, world.channelId)).toEqual([]);
      expect(await needing(archived.id, world.channelId)).toEqual([]);
      // The page shows it as a mention to each it reached.
      const [read] = (await api.read(world.owner, channel)).body.messages.slice(-1);
      expect(read).toMatchObject({ mentions: sorted(world.agentId, quiet.id), mentions_all: 2 });
    });

    it("counts once whom the message also names, and puts whom it names outside the channel in it", async () => {
      const sent = await api.send(world.owner, channel, `@all and @${quiet.handle}, with @${outsider.handle}`);

      expect(sent.body.joined).toEqual({ channel: world.channelName, handles: [outsider.handle] });
      expect(sent.body.message.mentions).toEqual(sorted(world.agentId, quiet.id, outsider.id));
      expect(sent.body.message.mentions_all).toBe(3);
    });

    it("means nothing when an agent writes it, nor in code, a quote or another handle", async () => {
      const byAgent = await api.send(world.agent, channel, { content: "@all please look", force: true });
      expect(byAgent.body.message.mentions).toEqual([]);
      expect(byAgent.body.message.mentions_all).toBeUndefined();
      expect(await needing(quiet.id, world.channelId)).toEqual([]);

      for (const content of ["`@all` is new", "> @all said so\n\nfine", "@allison", "mail@all"]) {
        const sent = await api.send(world.owner, channel, content);
        expect([content, sent.body.message.mentions, sent.body.message.mentions_all]).toEqual([content, [], undefined]);
      }
      expect(await needing(quiet.id, world.channelId)).toEqual([]);
    });

    it("means nothing in a direct conversation", async () => {
      const sent = await api.send(world.owner, `@${quiet.handle}`, "@all hello");
      expect(sent.body.message.mentions).toEqual([]);
      expect(sent.body.message.mentions_all).toBeUndefined();
    });

    it("reaches the members of a private channel", async () => {
      const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId, quiet.id]));
      const sent = await api.send(world.owner, `#${room.name}`, "@all a word");
      expect(sent.body.message.mentions).toEqual([quiet.id]);
      expect(sent.body.message.mentions_all).toBe(1);
    });

    it("makes nobody follow the thread under it but whom it names", async () => {
      const topic = await api.send(world.owner, channel, `@all and @${world.agent.handle}: who has an open PR?`);
      const seq = topic.body.message.conv_seq;
      // The agent named answers, which makes the thread.
      const answer = await api.send(world.agent, `${channel}:${seq}`, { content: "I do", force: true });
      expect(answer.status).toBe(201);
      const thread = await threadOf(world.channelId, seq);

      expect(await following(world.ownerId, thread)).toBe(true);
      expect(await following(world.agentId, thread)).toBe(true);
      expect(await following(quiet.id, thread)).toBeUndefined();
      expect(await needing(quiet.id, thread)).toEqual([]);
    });

    it("in a thread, gives one it reached that message alone, and the replies after it do not reach it", async () => {
      const topic = await api.send(world.owner, channel, `@${world.agent.handle} the release`);
      const seq = topic.body.message.conv_seq;
      await api.send(world.agent, `${channel}:${seq}`, { content: "on it", force: true });
      const thread = await threadOf(world.channelId, seq);

      const call = await api.send(world.owner, `${channel}:${seq}`, "@all read this before ten");
      expect(call.body.message.mentions).toEqual(sorted(world.agentId, quiet.id));
      const callSeq = call.body.message.conv_seq;

      // The agent on standby never opened the thread: it is woken, and its inbox has the mention, and only that.
      expect(await needing(quiet.id, thread)).toEqual([callSeq]);
      const before = (await api.inbox(quiet)).body.entries.find((entry) => entry.conversation.id === thread);
      expect(before).toMatchObject({ unread: 1, mentioned: true });
      expect((await api.inbox(quiet)).body.threads).toMatchObject({ mentioned: true });
      expect(await following(quiet.id, thread)).toBe(false);

      // A turn given it ends without a reply: still not following.
      await turnEnded(quiet.id, thread, callSeq);
      expect(await following(quiet.id, thread)).toBe(false);
      expect((await api.inbox(quiet)).body.entries.find((entry) => entry.conversation.id === thread)).toBeUndefined();

      // The next plain reply wakes whoever follows the thread, and not it.
      const plain = await api.send(world.owner, `${channel}:${seq}`, "thanks all");
      expect(await needing(quiet.id, thread)).toEqual([]);
      expect((await api.inbox(quiet)).body.entries.find((entry) => entry.conversation.id === thread)).toBeUndefined();
      expect((await api.inbox(quiet, "?include_read=true")).body.entries.find((entry) => entry.conversation.id === thread)).toBeUndefined();
      expect(await following(world.agentId, thread)).toBe(true);
      expect(await needing(world.agentId, thread)).toContain(plain.body.message.conv_seq);
    });

    it("in a thread, leaves one who follows it following, and one it names follows", async () => {
      const topic = await api.send(world.owner, channel, "a topic");
      const seq = topic.body.message.conv_seq;
      const call = await api.send(world.owner, `${channel}:${seq}`, `@all, @${quiet.handle} first`);
      const thread = await threadOf(world.channelId, seq);

      expect(call.body.message.mentions).toEqual(sorted(world.agentId, quiet.id));
      expect(await following(quiet.id, thread)).toBe(true);
      expect(await following(world.agentId, thread)).toBe(false);
      expect(await following(world.ownerId, thread)).toBe(true);
    });
  });
}
