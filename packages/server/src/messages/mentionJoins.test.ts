import { randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { MessageDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { actors, conversationMembers, messages } from "../db/schema.ts";
import { createActor, createConversation, createPgliteDatabase, insertTask, joinConversation, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

let database: Database;
let api: ApiClient;
/** What the app announced, as `onMessageSent` hears it. */
const announced: MessageDto[] = [];
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false, onMessageSent: (message) => announced.push(message) }));
});
afterAll(async () => {
  await database.close();
});
beforeEach(() => {
  announced.length = 0;
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const person = (values: { role?: "owner" | "member" } = {}) => inTx((tx) => createActor(tx, "human", values));
const agent = () => inTx((tx) => createActor(tx, "agent", { runtime: "claude" }));

async function inChannel(channelId: string): Promise<string[]> {
  const rows = await database.db
    .select({ handle: actors.handle })
    .from(conversationMembers)
    .innerJoin(actors, eq(actors.id, conversationMembers.actorId))
    .where(eq(conversationMembers.conversationId, channelId));
  return rows.map((row) => row.handle).toSorted();
}

/** The events in the conversation: here, those that record joins. */
function joinEvents(conversationId: string) {
  return database.db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.kind, "event")))
    .orderBy(asc(messages.convSeq));
}

/** The messages that need the agent in the conversation, by `conv_seq`. */
async function needing(agentId: string, conversationId: string): Promise<number[]> {
  const needs = await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT);
  return needs.find((need) => need.agentId === agentId && need.conversationId === conversationId)?.causes.map((cause) => cause.convSeq) ?? [];
}

/** An agent's message, sent past the Freshness Gate: what it has seen is not what these tests are about. */
const agentSays = (sender: TestActor, target: string, content: string) => api.send(sender, target, { content, force: true });

describe("a mention in a public channel", () => {
  let world: Workspace;
  beforeEach(async () => {
    world = await inTx(seedWorkspace);
  });

  it("puts the agent a person names in the channel, and records it there", async () => {
    const outsider = await agent();
    const before = await inChannel(world.channelId);

    const sent = await api.send(world.owner, `#${world.channelName}`, `@${outsider.handle} take a look`);

    expect(sent.status).toBe(201);
    expect(sent.body.joined).toEqual({ channel: world.channelName, handles: [outsider.handle] });
    expect(await inChannel(world.channelId)).toEqual([...before, outsider.handle].toSorted());
    const [event] = await joinEvents(world.channelId);
    expect(event).toMatchObject({
      content: `added @${outsider.handle} to #${world.channelName}`,
      senderId: world.ownerId,
      convSeq: sent.body.message.conv_seq + 1,
      mentions: [],
      countsUnread: false,
      breaksFreshness: false,
      metadata: { added_by_mention: [outsider.handle] },
    });
    expect(announced.map((message) => message.id)).toEqual([sent.body.message.id, event?.id]);
    // The mention wakes it; the record of the join does not.
    expect(await needing(outsider.id, world.channelId)).toEqual([sent.body.message.conv_seq]);
  });

  it("puts in the channel whom any person names, not only an owner", async () => {
    const member = await person();
    const outsider = await person();

    const sent = await api.send(member, `#${world.channelName}`, `cc @${outsider.handle}`);

    expect(sent.body.joined?.handles).toEqual([outsider.handle]);
    expect(await inChannel(world.channelId)).toContain(outsider.handle);
    // The sender itself is not put in the channel by writing there, even naming itself.
    expect(await inChannel(world.channelId)).not.toContain(member.handle);
    await api.send(member, `#${world.channelName}`, `me, @${member.handle}`);
    expect(await inChannel(world.channelId)).not.toContain(member.handle);
  });

  it("leaves the channel as it is when an agent names someone, who is still woken", async () => {
    const outsider = await agent();
    const before = await inChannel(world.channelId);

    const sent = await agentSays(world.agent, `#${world.channelName}`, `@${outsider.handle} over to you`);

    expect(sent.status).toBe(201);
    expect(sent.body.joined).toBeUndefined();
    expect(await inChannel(world.channelId)).toEqual(before);
    expect(await joinEvents(world.channelId)).toEqual([]);
    expect(await needing(outsider.id, world.channelId)).toEqual([sent.body.message.conv_seq]);
  });

  it("puts in the channel whom a person names in a thread under it, and records it in the channel", async () => {
    const outsider = await agent();
    const topic = await api.send(world.owner, `#${world.channelName}`, "a topic");
    expect(topic.body.message.conv_seq).toBe(1);

    const sent = await api.send(world.owner, `#${world.channelName}:1`, `@${outsider.handle} what do you think?`);

    expect(sent.status).toBe(201);
    expect(await inChannel(world.channelId)).toContain(outsider.handle);
    expect(await joinEvents(sent.body.message.conversation_id)).toEqual([]);
    const [event] = await joinEvents(world.channelId);
    expect(event?.content).toBe(`added @${outsider.handle} to #${world.channelName}`);
    // Browsers on the channel hear of it, though the message went to the thread.
    expect(announced.slice(1).map((message) => message.conversation_id)).toEqual([sent.body.message.conversation_id, world.channelId]);
  });

  it("records a join once however often the same message is sent again", async () => {
    const outsider = await agent();
    const body = { content: `@${outsider.handle} please`, idempotency_key: `join-${randomUUID()}` };

    const first = await api.send(world.owner, `#${world.channelName}`, body);
    const again = await api.send(world.owner, `#${world.channelName}`, body);

    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.replayed).toBe(true);
    expect(again.body.joined).toBeUndefined();
    expect(await joinEvents(world.channelId)).toHaveLength(1);
    expect((await inChannel(world.channelId)).filter((handle) => handle === outsider.handle)).toHaveLength(1);
    // Named again in a later message, it is in the channel already.
    const later = await api.send(world.owner, `#${world.channelName}`, `@${outsider.handle} and again`);
    expect(later.body.joined).toBeUndefined();
    expect(await joinEvents(world.channelId)).toHaveLength(1);
  });

  it("does not make the agent it puts there woken by the channel's other messages", async () => {
    const outsider = await agent();
    const mention = await api.send(world.owner, `#${world.channelName}`, `@${outsider.handle} welcome`);

    const topic = await api.send(world.owner, `#${world.channelName}`, "a new topic, naming nobody");

    expect(topic.status).toBe(201);
    expect(await needing(outsider.id, world.channelId)).toEqual([mention.body.message.conv_seq]);
  });
});

describe("a mention in a private channel", () => {
  it("lets only an owner's put someone in it", async () => {
    const world = await inTx(seedWorkspace);
    const member = await person();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId, world.agentId, member.id]));
    const name = room.name ?? "";
    const [x, y, z] = [await person(), await person(), await agent()];
    await api.send(world.owner, `#${name}`, "history from before");

    // An owner names X: X is in the room, can read what was said before, and is mentioned.
    const byOwner = await api.send(world.owner, `#${name}`, `@${x.handle} join us`);
    expect(byOwner.body.joined).toEqual({ channel: name, handles: [x.handle] });
    expect(byOwner.body.message.mentions).toEqual([x.id]);
    const read = await api.read(x, `#${name}`);
    expect(read.status).toBe(200);
    expect(read.body.messages.map((message) => message.content)).toContain("history from before");

    // An agent in the room names Y: Y stays out, and sees neither the message nor what came before.
    const byAgent = await agentSays(world.agent, `#${name}`, `@${y.handle} look at this`);
    expect(byAgent.status).toBe(201);
    expect(byAgent.body.joined).toBeUndefined();
    expect(byAgent.body.message.mentions).toEqual([]);
    expect((await api.read(y, `#${name}`)).status).toBe(404);

    // A person in the room who is no owner names Z: Z stays out too, and the message is sent all the same.
    const byMember = await api.send(member, `#${name}`, `@${z.handle} you too`);
    expect(byMember.status).toBe(201);
    expect(byMember.body.joined).toBeUndefined();
    expect(byMember.body.message.mentions).toEqual([]);
    expect((await api.read(z, `#${name}`)).status).toBe(404);
    expect(await needing(z.id, room.id)).toEqual([]);

    expect(await inChannel(room.id)).toEqual([world.owner.handle, world.agent.handle, member.handle, x.handle].toSorted());
    expect((await joinEvents(room.id)).map((event) => event.content)).toEqual([`added @${x.handle} to #${name}`]);
  });

  it("wakes the agent an owner puts in it with the same message", async () => {
    const world = await inTx(seedWorkspace);
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId]));
    const outsider = await agent();

    const sent = await api.send(world.owner, `#${room.name}`, `@${outsider.handle} please review`);

    expect(sent.body.message.mentions).toEqual([outsider.id]);
    expect(await needing(outsider.id, room.id)).toEqual([sent.body.message.conv_seq]);
  });
});

describe("a mention in a Task or a Doc", () => {
  it("leaves the members of its Home as they are", async () => {
    const world = await inTx(seedWorkspace);
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId]));
    const before = { open: await inChannel(world.channelId), room: await inChannel(room.id) };
    const outsider = await person();
    const openTask = await inTx((tx) => insertTask(tx, world.ownerId, { homeId: world.channelId }));
    const roomTask = await inTx((tx) => insertTask(tx, world.ownerId, { homeId: room.id }));
    const doc = await api.createDoc(world.owner, { title: "Plan", content: "x\n", home: `#${world.channelName}` });

    for (const target of [`T-${openTask.number}`, `T-${roomTask.number}`, doc.body.doc.ref]) {
      const sent = await api.send(world.owner, target, `@${outsider.handle} have a look`);
      expect(sent.status, target).toBe(201);
      expect(sent.body.joined, target).toBeUndefined();
    }

    expect({ open: await inChannel(world.channelId), room: await inChannel(room.id) }).toEqual(before);
    expect(await joinEvents(world.channelId)).toEqual([]);
    expect((await api.read(outsider, `#${room.name}`)).status).toBe(404);
  });
});

/** Names the handle only in inline code and in a quote. */
const named = (handle: string) => `执行 \`pier task block T-1 --for @${handle}\`\n\n> @${handle} 早先说过`;
const mentionsOfLast = () => announced.filter((message) => message.kind === "chat").at(-1)?.mentions;

describe("a handle in code or a quote (T-79)", () => {
  it("is no mention in a message: nobody is put in the channel, notified or woken", async () => {
    const world = await inTx(seedWorkspace);
    const outsider = await agent();
    const before = await inChannel(world.channelId);

    // Neither the agent outside the channel nor the one in it, on standby, is called.
    const quiet = await api.send(world.owner, `#${world.channelName}`, `${named(outsider.handle)}\n\n${named(world.agent.handle)}`);
    expect(quiet.status).toBe(201);
    expect(quiet.body.joined).toBeUndefined();
    expect(quiet.body.message.mentions).toEqual([]);
    expect(await inChannel(world.channelId)).toEqual(before);
    expect(await needing(world.agent.id, world.channelId)).toEqual([]);

    // The same handles in prose call them, each once however often it is written.
    const text = `${named(outsider.handle)}\n\n${named(world.agent.handle)}\n\n@${outsider.handle} @${world.agent.handle} 请看`;
    const called = await api.send(world.owner, `#${world.channelName}`, text);
    expect(called.body.joined).toEqual({ channel: world.channelName, handles: [outsider.handle] });
    expect(called.body.message.mentions).toEqual([outsider.id, world.agent.id].toSorted());
    expect(await needing(world.agent.id, world.channelId)).toEqual([called.body.message.conv_seq]);
  });

  it("is no mention in a Task's brief or a Doc's comment", async () => {
    const world = await inTx(seedWorkspace);
    const callee = world.agent;

    const quietTask = await api.createTask(world.owner, { title: "Quiet", brief: named(callee.handle) });
    expect(quietTask.status).toBe(201);
    expect(mentionsOfLast()).toEqual([]);
    await api.createTask(world.owner, { title: "Called", brief: `@${callee.handle} 请拍板` });
    expect(mentionsOfLast()).toEqual([callee.id]);

    const doc = await api.createDoc(world.owner, { title: "Plan", content: "x\n", home: `#${world.channelName}` });
    await api.comment(world.owner, doc.body.doc.ref, { body: named(callee.handle) });
    expect(mentionsOfLast()).toEqual([]);
    await api.comment(world.owner, doc.body.doc.ref, { body: `@${callee.handle} 请看` });
    expect(mentionsOfLast()).toEqual([callee.id]);
  });
});

describe("listing whom to mention", () => {
  it("says who is in the channel and whom the caller's mention puts there", async () => {
    const world = await inTx(seedWorkspace);
    const member = await person();
    const outsider = await person();
    const room = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId, member.id]));
    const listed = async (caller: TestActor, target: string) => {
      const response = await api.actors(caller, target);
      expect(response.status).toBe(200);
      return new Map(response.body.actors.map((actor) => [actor.handle, [actor.in_channel, actor.joins_on_mention]]));
    };

    await inTx((tx) => joinConversation(tx, world.channelId, member.id));
    const open = await listed(member, `#${world.channelName}`);
    expect(open.get(world.agent.handle)).toEqual([true, false]);
    expect(open.get(outsider.handle)).toEqual([false, true]);
    expect(open.get(member.handle)).toEqual([true, false]);
    await api.send(world.owner, `#${world.channelName}`, "a topic");
    await api.send(world.owner, `#${world.channelName}:1`, "a reply");
    expect((await listed(member, `#${world.channelName}:1`)).get(outsider.handle)).toEqual([false, true]);
    expect((await listed(world.agent, `#${world.channelName}`)).get(outsider.handle)).toEqual([false, false]);

    // An owner is told, in it or not.
    const otherOwner = await person({ role: "owner" });
    expect((await listed(otherOwner, `#${world.channelName}`)).get(outsider.handle)).toEqual([false, true]);

    // Someone not in a public channel is offered the same people, in the same order, and told nothing of who
    // has joined; in the channel and in a thread under it alike.
    for (const target of [`#${world.channelName}`, `#${world.channelName}:1`]) {
      const plain = (await api.actors(outsider, target)).body.actors;
      expect(plain.map((actor) => actor.handle)).toEqual((await api.actors(world.owner, target)).body.actors.map((actor) => actor.handle));
      expect(plain.filter((actor) => "in_channel" in actor || "joins_on_mention" in actor)).toEqual([]);
    }

    // In a private channel an owner is offered everyone; whoever else is in it, only those in it.
    const byOwner = await listed(world.owner, `#${room.name}`);
    expect(byOwner.get(outsider.handle)).toEqual([false, true]);
    expect(byOwner.get(member.handle)).toEqual([true, false]);
    const byMember = await listed(member, `#${room.name}`);
    expect([...byMember.keys()].toSorted()).toEqual([world.owner.handle, member.handle].toSorted());
    expect(byMember.get(world.owner.handle)).toEqual([true, false]);

    // Elsewhere neither is said.
    const task = await inTx((tx) => insertTask(tx, world.ownerId, { homeId: world.channelId }));
    const inTask = (await api.actors(world.owner, `T-${task.number}`)).body.actors.find((actor) => actor.handle === outsider.handle);
    expect(inTask).toBeDefined();
    expect(inTask?.in_channel).toBeUndefined();
    expect(inTask?.joins_on_mention).toBeUndefined();
  });
});
