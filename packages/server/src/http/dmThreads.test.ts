import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { actorsWhoSee } from "../conversations/access.ts";
import type { Database, DbTx } from "../db/client.ts";
import { readStates } from "../db/schema.ts";
import { createActor, createPgliteDatabase, legacyDirectReply, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { acknowledgeDeliveries, pendingOf } from "../runs/runLifecycle.ts";
import { findNeeds } from "../runs/wake.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

/**
 * Direct conversations have no threads (T-669). Those made under direct messages from T-184 on are kept read-only:
 * addressed `@<the other one>:<seq>`, seen by the two, and written to by nobody.
 */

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

let workspace: Workspace;
let owner: TestActor;
let agent: TestActor;
let outsider: TestActor;
beforeEach(async () => {
  workspace = await inTx(seedWorkspace);
  owner = workspace.owner;
  agent = workspace.agent;
  outsider = await inTx((tx) => createActor(tx, "human"));
});

async function say(actor: TestActor, target: string, content: string) {
  const sent = await api.send(actor, target, { content, force: true });
  expect([sent.status, sent.error?.message], `sending "${content}" to ${target}`).toEqual([201, undefined]);
  return sent.body.message;
}

const needsOf = async (actorId: string): Promise<string[]> =>
  (await findNeeds(database.db, 4)).filter((need) => need.agentId === actorId).map((need) => need.conversationId);

/** A turn of the agent's given what Pier delivers it in the conversation now ended well: reading alone settles nothing (T-1136). */
async function turnGiven(conversationId: string): Promise<void> {
  const delivery = await composeDelivery(database.db, { id: agent.id, handle: agent.handle }, conversationId, { wakeDepthLimit: 4, firstOfRun: false });
  if (delivery === undefined) throw new Error("nothing to deliver");
  await inTx((tx) => acknowledgeDeliveries(tx, agent.id, { [conversationId]: pendingOf(delivery) }, { markRead: true }));
}

const following = async (actorId: string, conversationId: string): Promise<boolean | undefined> => {
  const [state] = await database.db
    .select({ following: readStates.following })
    .from(readStates)
    .where(and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId)));
  return state?.following;
};

/** The owner's message in the direct conversation with the agent, and a thread under it kept from before T-669. */
async function legacyThreadUnderOwnMessage() {
  const root = await say(owner, `@${agent.handle}`, "Two things: the token, and the deploy.");
  const reply = await inTx((tx) => legacyDirectReply(tx, root.conversation_id, root.conv_seq, { senderId: owner.id, content: "About the token: which scope?" }));
  return { root, reply, threadId: reply.conversationId, dmId: root.conversation_id };
}

const refusal = (direct: string) => `reply in ${direct} itself`;

describe("a direct conversation", () => {
  it("has no threads: a reply under a message is refused, by any name, and pointed to the conversation itself", async () => {
    const root = await say(owner, `@${agent.handle}`, "Two things: the token, and the deploy.");
    const dmId = root.conversation_id;
    for (const [actor, target, direct] of [
      [owner, `@${agent.handle}:${root.conv_seq}`, `@${agent.handle}`],
      [owner, `${dmId}:${root.conv_seq}`, `@${agent.handle}`],
      [agent, `@${owner.handle}:${root.conv_seq}`, `@${owner.handle}`],
      [agent, `dm:${[agent.handle, owner.handle].toSorted().join("+")}:${root.conv_seq}:1`, `@${owner.handle}`],
    ] as const) {
      const sent = await api.send(actor, target, { content: "About the token", force: true });
      expect([sent.status, sent.error?.code], target).toEqual([400, "INVALID_REQUEST"]);
      expect(sent.error?.message, target).toContain(refusal(direct));
      const watched = await api.watch(actor, target, true);
      expect([watched.status, watched.error?.code], target).toEqual([400, "INVALID_REQUEST"]);
    }
    // No thread was made for any of it, and the agent answers in the conversation itself.
    expect((await api.threads(owner, `@${agent.handle}`)).body.threads).toEqual([]);
    const answer = await say(agent, `@${owner.handle}`, "Read-only scope.");
    expect(answer.conversation_id).toBe(dmId);
  });

  it("says where a message's replies go when one reads a thread under it", async () => {
    const root = await say(owner, `@${agent.handle}`, "no replies yet");
    const unstarted = await api.read(owner, `@${agent.handle}:${root.conv_seq}`);
    expect([unstarted.status, unstarted.error?.code, unstarted.error?.message]).toEqual([
      404,
      "CONVERSATION_NOT_FOUND",
      `Message ${root.conv_seq} of @${agent.handle} has no thread, and direct conversations have no threads: the message is in @${agent.handle} itself, and a reply goes there too.`,
    ]);
    // No such message: the usual answer.
    const missing = await api.read(owner, `@${agent.handle}:99`);
    expect([missing.status, missing.error?.message]).toEqual([404, (await api.read(owner, "@nobody-here:99")).error?.message.replace("@nobody-here:99", `@${agent.handle}:99`)]);
  });
});

describe("a thread kept from when direct messages had them", () => {
  it("reads as before, as it is shown to each, and takes nothing new", async () => {
    const { root, threadId, dmId } = await legacyThreadUnderOwnMessage();
    const asOwner = await api.read(owner, `@${agent.handle}:${root.conv_seq}`);
    expect(asOwner.body.conversation).toMatchObject({ id: threadId, kind: "thread", target: `@${agent.handle}:${root.conv_seq}` });
    expect(asOwner.body.messages.map((message) => message.content)).toEqual(["About the token: which scope?"]);
    expect((await api.read(agent, threadId)).body.conversation.target).toBe(`@${owner.handle}:${root.conv_seq}`);
    expect((await api.read(agent, `${dmId}:${root.conv_seq}`)).body.conversation.id).toBe(threadId);
    expect((await api.threads(owner, `@${agent.handle}`)).body.threads.map((thread) => [thread.target, thread.replies])).toEqual([
      [`@${agent.handle}:${root.conv_seq}`, 1],
    ]);

    // Nothing is sent, watched or attached there any more, by any of its names.
    for (const [actor, target, direct] of [
      [agent, `@${owner.handle}:${root.conv_seq}`, `@${owner.handle}`],
      [agent, threadId, `@${owner.handle}`],
      [owner, `${dmId}:${root.conv_seq}`, `@${agent.handle}`],
    ] as const) {
      const sent = await api.send(actor, target, { content: "Read-only.", force: true });
      expect([sent.status, sent.error?.code], target).toEqual([400, "INVALID_REQUEST"]);
      expect(sent.error?.message, target).toContain(refusal(direct));
      for (const on of [true, false]) {
        const watched = await api.watch(actor, target, on);
        expect([watched.status, watched.error?.code], target).toEqual([400, "INVALID_REQUEST"]);
      }
    }
    // An owner changing what the agent follows there is refused too.
    const forAgent = await api.watch(owner, `${dmId}:${root.conv_seq}`, false, agent.handle);
    expect([forAgent.status, forAgent.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    expect([await following(owner.id, threadId), await following(agent.id, threadId)]).toEqual([true, true]);
    expect((await api.read(owner, threadId)).body.messages).toHaveLength(1);
  });

  it("still clears what the agent had not read, and wakes it for nothing new", async () => {
    const { threadId, dmId } = await legacyThreadUnderOwnMessage();
    // What came there before T-669 was still unread: it is delivered, named as the agent writes it.
    expect((await needsOf(agent.id)).toSorted()).toEqual([dmId, threadId].toSorted());
    const delivery = await composeDelivery(database.db, { id: agent.id, handle: agent.handle }, threadId, {
      wakeDepthLimit: 4,
      firstOfRun: false,
      sessionStart: "fresh",
    });
    expect(delivery?.text).toContain("About the token: which scope?");
    expect((await api.inbox(agent)).body.entries.map((entry) => entry.conversation.id)).toContain(threadId);
    // Reading it clears it from the inbox, as in any thread; a turn given it is done with it.
    await api.read(agent, threadId);
    await api.read(agent, `@${owner.handle}`);
    expect((await api.inbox(agent)).body.entries.map((entry) => entry.conversation.id)).not.toContain(threadId);
    await turnGiven(threadId);
    await turnGiven(dmId);
    expect(await needsOf(agent.id)).toEqual([]);
  });

  it("is to anyone else as if it did not exist, by any name", async () => {
    const { threadId, dmId, root } = await legacyThreadUnderOwnMessage();
    const ghostId = randomUUID();
    const answerFor = async (target: string, ghost: string) => {
      const [read, sent, ghostRead, ghostSent] = [
        await api.read(outsider, target),
        await api.send(outsider, target, { content: "let me in" }),
        await api.read(outsider, ghost),
        await api.send(outsider, ghost, { content: "let me in" }),
      ];
      expect([read.status, read.error?.code, read.error?.message.replaceAll(target, "<t>")]).toEqual([
        ghostRead.status,
        ghostRead.error?.code,
        ghostRead.error?.message.replaceAll(ghost, "<t>"),
      ]);
      expect([sent.status, sent.error?.code, sent.error?.message.replaceAll(target, "<t>").replaceAll(dmId, "<p>")]).toEqual([
        ghostSent.status,
        ghostSent.error?.code,
        ghostSent.error?.message.replaceAll(ghost, "<t>").replaceAll(ghostId, "<p>"),
      ]);
    };
    await answerFor(threadId, ghostId);
    await answerFor(`${dmId}:${root.conv_seq}`, `${ghostId}:${root.conv_seq}`);
    const watched = await api.watch(outsider, threadId, true);
    expect([watched.status, watched.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    const watchedById = await api.watch(outsider, `${dmId}:${root.conv_seq}`, true);
    expect([watchedById.status, watchedById.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    // `@handle:<seq>` is the outsider's own direct conversation with that handle, which has no such message.
    expect((await api.read(outsider, `@${agent.handle}:${root.conv_seq}`)).status).toBe(404);
    expect((await api.read(outsider, `@${owner.handle}:${root.conv_seq}`)).status).toBe(404);

    const searched = await api.call<{ results: unknown[] }>(outsider.token, "GET", "/api/search?q=scope");
    expect([searched.status, searched.body.results]).toEqual([200, []]);
    const found = await api.call<{ results: { conversation: { target: string } }[] }>(owner.token, "GET", "/api/search?q=scope");
    expect(found.body.results.map((result) => result.conversation.target)).toEqual([`@${agent.handle}:${root.conv_seq}`]);
    expect(await actorsWhoSee(database.db, threadId, [owner.id, agent.id, outsider.id])).toEqual(new Set([owner.id, agent.id]));
  });

  it("refuses an admin agent changing what another agent follows there, telling one outside it nothing", async () => {
    const admin = await inTx((tx) => createActor(tx, "agent", { role: "admin" }));
    const { root, threadId, dmId } = await legacyThreadUnderOwnMessage();
    // Named as a thread, refused before it is looked for.
    for (const target of [`@${owner.handle}:${root.conv_seq}`, `${dmId}:${root.conv_seq}`]) {
      const refused = await api.watch(admin, target, false, agent.handle);
      expect([refused.status, refused.error?.code], target).toEqual([403, "FORBIDDEN"]);
    }
    // By the thread's id, as for one that does not exist: nothing says it is under a direct message.
    const byId = await api.watch(admin, threadId, false, agent.handle);
    const ghost = await api.watch(admin, randomUUID(), false, agent.handle);
    expect([byId.status, byId.error?.code]).toEqual([ghost.status, ghost.error?.code]);
    expect([byId.status, byId.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
  });

  it("sends the reports of a Task made from a message in it to the direct conversation, which wake nobody", async () => {
    const { root, reply, threadId, dmId } = await legacyThreadUnderOwnMessage();
    await turnGiven(threadId);
    await turnGiven(dmId);
    const fromTop = await api.createTask(owner, { title: "Rotate the token", from_message: { target: `@${agent.handle}`, seq: root.conv_seq } });
    const fromThread = await api.createTask(owner, {
      title: "Scope the token",
      from_message: { target: `@${agent.handle}:${root.conv_seq}`, seq: reply.convSeq },
    });
    expect([fromTop.status, fromThread.status]).toEqual([201, 201]);
    expect([fromTop.body.task.home?.id, fromThread.body.task.home?.id]).toEqual([dmId, dmId]);

    const inDirect = (await api.read(owner, `@${agent.handle}`)).body.messages;
    expect(inDirect.filter((message) => message.kind === "projection").map((message) => message.task_ref)).toEqual([
      fromTop.body.task.ref,
      fromThread.body.task.ref,
    ]);
    const inThread = (await api.read(owner, threadId)).body.messages;
    expect(inThread.filter((message) => message.kind === "projection")).toEqual([]);
    expect(await needsOf(agent.id)).toEqual([]);
  });

  it("has no thread under a reply, and is no Home", async () => {
    const { threadId, reply, root } = await legacyThreadUnderOwnMessage();
    const nested = await api.send(owner, `${threadId}:${reply.convSeq}`, { content: "deeper" });
    expect([nested.status, nested.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    for (const home of [`@${agent.handle}:${root.conv_seq}`, threadId]) {
      const made = await api.createTask(owner, { title: "Homed in a thread", home });
      expect([made.status, made.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    }
  });
});
