import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { actorsWhoSee } from "../conversations/access.ts";
import type { Database, DbTx } from "../db/client.ts";
import { readStates } from "../db/schema.ts";
import { createActor, createPgliteDatabase, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { findNeeds } from "../runs/wake.ts";
import { createApp } from "./app.ts";
import { apiClient, type ApiClient } from "./testing.ts";

/** A thread under a direct message (T-184): addressed `@<the other one>:<seq>`, seen by the two, followed by both. */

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

const following = async (actorId: string, conversationId: string): Promise<boolean | undefined> => {
  const [state] = await database.db
    .select({ following: readStates.following })
    .from(readStates)
    .where(and(eq(readStates.actorId, actorId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversationId)));
  return state?.following;
};

/** The owner's message in the direct conversation with the agent, and the thread the owner's reply under it starts. */
async function threadUnderOwnMessage() {
  const root = await say(owner, `@${agent.handle}`, "Two things: the token, and the deploy.");
  const reply = await say(owner, `@${agent.handle}:${root.conv_seq}`, "About the token: which scope?");
  return { root, reply, threadId: reply.conversation_id, dmId: root.conversation_id };
}

describe("a thread under a direct message", () => {
  it("wakes the other one on a reply under one's own message, and both write to it as it is shown to them", async () => {
    const { root, reply, threadId, dmId } = await threadUnderOwnMessage();
    expect(reply.conversation_id).not.toBe(dmId);

    // Both follow it from the start, so the first reply, which names no one, wakes the agent there (the direct
    // conversation needs it for the root message alone).
    expect([await following(owner.id, threadId), await following(agent.id, threadId)]).toEqual([true, true]);
    expect((await needsOf(agent.id)).toSorted()).toEqual([dmId, threadId].toSorted());

    const delivery = await composeDelivery(database.db, { id: agent.id, handle: agent.handle }, threadId, {
      wakeDepthLimit: 4,
      firstOfRun: false,
      sessionStart: "fresh",
    });
    expect(delivery?.text).toContain(`conversation="@${owner.handle}:${root.conv_seq}" thread_in="@${owner.handle}"`);
    expect(delivery?.text).toContain("Two things: the token, and the deploy.");
    expect(delivery?.text).toContain("About the token: which scope?");

    // The agent answers where the delivery said, and it lands in the same thread.
    const answer = await say(agent, `@${owner.handle}:${root.conv_seq}`, "Read-only.");
    expect(answer.conversation_id).toBe(threadId);

    const asOwner = await api.read(owner, `@${agent.handle}:${root.conv_seq}`);
    expect(asOwner.body.conversation).toMatchObject({ id: threadId, kind: "thread", target: `@${agent.handle}:${root.conv_seq}` });
    expect(asOwner.body.messages.map((message) => message.content)).toEqual(["About the token: which scope?", "Read-only."]);
    const asAgent = await api.read(agent, threadId);
    expect(asAgent.body.conversation.target).toBe(`@${owner.handle}:${root.conv_seq}`);

    // The direct conversation itself holds the one message, which now has a thread of two replies.
    const inDirect = await api.read(owner, `@${agent.handle}`);
    expect(inDirect.body.messages.map((message) => [message.content, message.thread_replies])).toEqual([
      ["Two things: the token, and the deploy.", 2],
    ]);
    expect((await api.threads(owner, `@${agent.handle}`)).body).toEqual({
      threads: [{ seq: root.conv_seq, target: `@${agent.handle}:${root.conv_seq}`, replies: 2, chat_replies: 2 }],
    });
    expect((await api.threads(agent, dmId)).body.threads.map((thread) => thread.target)).toEqual([`@${owner.handle}:${root.conv_seq}`]);

    // What the person wrote there was meant for the other one.
    expect(reply.receipts?.map((receipt) => receipt.actor_id)).toEqual([agent.id]);
    // The inbox addresses it as each sees it.
    await say(owner, threadId, "One more.");
    const inbox = await api.inbox(agent);
    expect(inbox.body.entries.find((entry) => entry.conversation.id === threadId)?.conversation.target).toBe(
      `@${owner.handle}:${root.conv_seq}`,
    );
  });

  it("says how to start a thread that has no replies yet, as in a channel", async () => {
    const root = await say(owner, `@${agent.handle}`, "no replies yet");
    const unstarted = await api.read(owner, `@${agent.handle}:${root.conv_seq}`);
    expect([unstarted.status, unstarted.error?.code, unstarted.error?.message]).toEqual([
      404,
      "CONVERSATION_NOT_FOUND",
      `Message ${root.conv_seq} of @${agent.handle} has no replies yet, so @${agent.handle}:${root.conv_seq} has nothing to read. Send to @${agent.handle}:${root.conv_seq} to start its thread.`,
    ]);
    const byId = await api.read(owner, `${root.conversation_id}:${root.conv_seq}`);
    expect(byId.error?.message).toContain(`Message ${root.conv_seq} of @${agent.handle} has no replies yet`);
    // No such message: the usual answer.
    const missing = await api.read(owner, `@${agent.handle}:99`);
    expect([missing.status, missing.error?.message]).toEqual([404, (await api.read(owner, "@nobody-here:99")).error?.message.replace("@nobody-here:99", `@${agent.handle}:99`)]);
  });

  it("is to anyone else as if it did not exist, by any name", async () => {
    const { threadId, dmId, root } = await threadUnderOwnMessage();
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
    // Nor does following it: as if it did not exist.
    const watched = await api.watch(outsider, threadId, true);
    expect([watched.status, watched.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    const watchedById = await api.watch(outsider, `${dmId}:${root.conv_seq}`, true);
    expect([watchedById.status, watchedById.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    // `@handle:<seq>` is the outsider's own direct conversation with that handle, which has no such message.
    expect((await api.read(outsider, `@${agent.handle}:${root.conv_seq}`)).status).toBe(404);
    expect((await api.read(outsider, `@${owner.handle}:${root.conv_seq}`)).status).toBe(404);

    const searched = await api.call<{ results: unknown[] }>(outsider.token, "GET", "/api/search?q=scope");
    expect([searched.status, searched.body.results]).toEqual([200, []]);
    const searchedIn = await api.call(outsider.token, "GET", `/api/search?q=scope&in=${encodeURIComponent(threadId)}`);
    expect(searchedIn.error?.code).toBe("CONVERSATION_NOT_FOUND");
    const found = await api.call<{ results: { conversation: { target: string } }[] }>(owner.token, "GET", "/api/search?q=scope");
    expect(found.body.results.map((result) => result.conversation.target)).toEqual([`@${agent.handle}:${root.conv_seq}`]);

    // Pages are told of its messages and receipts only when the one signed in sees it.
    expect(await actorsWhoSee(database.db, threadId, [owner.id, agent.id, outsider.id])).toEqual(new Set([owner.id, agent.id]));
  });

  it("stays quiet for one who stopped following it until that one writes there or is named", async () => {
    const { threadId, root } = await threadUnderOwnMessage();
    const target = `@${owner.handle}:${root.conv_seq}`;
    const stopped = await api.watch(agent, target, false);
    expect(stopped.body).toEqual({ target, handle: agent.handle, watching: false });

    await say(owner, `@${agent.handle}:${root.conv_seq}`, "and one more thing");
    expect(await following(agent.id, threadId)).toBe(false);
    expect(await needsOf(agent.id)).not.toContain(threadId);
    expect((await api.inbox(agent)).body.entries.map((entry) => entry.conversation.id)).not.toContain(threadId);
    expect((await api.read(agent, target)).body.messages.map((message) => message.content)).toContain("and one more thing");

    // Named, it follows again, as in any thread.
    await say(owner, `@${agent.handle}:${root.conv_seq}`, `@${agent.handle} this one is for you`);
    expect(await following(agent.id, threadId)).toBe(true);
    expect(await needsOf(agent.id)).toContain(threadId);
  });

  it("is the caller's own when an owner changes what an agent follows by @handle:<seq>", async () => {
    // The owner and the agent each have a direct conversation with the outsider, each with a message 1 and a thread.
    const ownersRoot = await say(owner, `@${outsider.handle}`, "owner's message 1");
    const agentsRoot = await say(agent, `@${outsider.handle}`, "agent's message 1");
    expect([ownersRoot.conv_seq, agentsRoot.conv_seq]).toEqual([1, 1]);
    const agentsThread = (await say(outsider, `@${agent.handle}:1`, "reply to the agent")).conversation_id;
    expect(await following(agent.id, agentsThread)).toBe(true);

    // `@outsider:1` is the owner's own, which the agent is not in: as if it did not exist, and nothing changes.
    const wrong = await api.watch(owner, `@${outsider.handle}:1`, false, agent.handle);
    expect([wrong.status, wrong.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    expect(await following(agent.id, agentsThread)).toBe(true);
    expect((await api.read(owner, `@${outsider.handle}:1`)).error?.message).toContain("has no replies yet");

    // Named by its ids, the agent's own: told back by an address that names it again for the owner.
    const byId = await api.watch(owner, `${agentsRoot.conversation_id}:1`, false, agent.handle);
    expect(byId.body).toEqual({ target: `${agentsRoot.conversation_id}:1`, handle: agent.handle, watching: false });
    expect(await following(agent.id, agentsThread)).toBe(false);
    const again = await api.watch(owner, byId.body.target, true, agent.handle);
    expect(again.body).toEqual({ target: `${agentsRoot.conversation_id}:1`, handle: agent.handle, watching: true });
    const byThreadId = await api.watch(owner, agentsThread, false, agent.handle);
    expect(byThreadId.body.target).toBe(`${agentsRoot.conversation_id}:1`);

    // In the owner's own direct conversation with the agent, told back as the owner writes it.
    const { root, threadId } = await threadUnderOwnMessage();
    const forAgent = await api.watch(owner, `@${agent.handle}:${root.conv_seq}`, false, agent.handle);
    expect(forAgent.body).toEqual({ target: `@${agent.handle}:${root.conv_seq}`, handle: agent.handle, watching: false });
    expect([await following(agent.id, threadId), await following(owner.id, threadId)]).toEqual([false, true]);
  });

  it("refuses an admin agent changing what another agent follows there", async () => {
    const admin = await inTx((tx) => createActor(tx, "agent", { role: "admin" }));
    const { root } = await threadUnderOwnMessage();
    const refused = await api.watch(admin, `@${owner.handle}:${root.conv_seq}`, false, agent.handle);
    expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
  });

  it("reports a Task made from a top-level direct message into the direct conversation, and one from its thread there", async () => {
    const { root, reply, threadId, dmId } = await threadUnderOwnMessage();
    const fromTop = await api.createTask(owner, { title: "Rotate the token", from_message: { target: `@${agent.handle}`, seq: root.conv_seq } });
    const fromThread = await api.createTask(owner, {
      title: "Scope the token",
      from_message: { target: `@${agent.handle}:${root.conv_seq}`, seq: reply.conv_seq },
    });
    expect([fromTop.status, fromThread.status]).toEqual([201, 201]);
    expect([fromTop.body.task.home?.id, fromThread.body.task.home?.id]).toEqual([dmId, dmId]);

    const inDirect = (await api.read(owner, `@${agent.handle}`)).body.messages;
    expect(inDirect.filter((message) => message.kind === "projection").map((message) => message.task_ref)).toEqual([fromTop.body.task.ref]);
    const inThread = (await api.read(owner, threadId)).body.messages;
    expect(inThread.filter((message) => message.kind === "projection").map((message) => message.task_ref)).toEqual([fromThread.body.task.ref]);
  });

  it("puts no one else in it by a mention, and suggests only the two", async () => {
    const { root, threadId } = await threadUnderOwnMessage();
    const named = await say(owner, `@${agent.handle}:${root.conv_seq}`, `@${outsider.handle} what do you think?`);
    expect(named.mentions).toEqual([]);
    expect(await actorsWhoSee(database.db, threadId, [outsider.id])).toEqual(new Set());
    const suggested = await api.actors(owner, `@${agent.handle}:${root.conv_seq}`);
    expect(suggested.body.actors.map((actor) => actor.handle).toSorted()).toEqual([owner.handle, agent.handle].toSorted());
  });

  it("has no thread under a reply, and is no Home", async () => {
    const { threadId, reply, root } = await threadUnderOwnMessage();
    const nested = await api.send(owner, `${threadId}:${reply.conv_seq}`, { content: "deeper" });
    expect([nested.status, nested.error?.code]).toEqual([404, "CONVERSATION_NOT_FOUND"]);
    for (const home of [`@${agent.handle}:${root.conv_seq}`, threadId]) {
      const made = await api.createTask(owner, { title: "Homed in a thread", home });
      expect([made.status, made.error?.code]).toEqual([400, "INVALID_REQUEST"]);
    }
  });
});
