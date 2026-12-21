import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { InboxResponse } from "@pier/shared/protocol";

import { follow } from "../conversations/readState.ts";
import type { Database, DbTx } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";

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

/** Each entry's target and unread count, newest first. */
const listed = (inbox: InboxResponse): string[] =>
  inbox.entries.map((entry) => `${entry.conversation.target} ${entry.unread}${entry.unread_capped ? "+" : ""}`);

async function say(as: { token: string }, target: string, content: string) {
  const sent = await api.send(as, target, { content, force: true });
  expect(sent.status).toBe(201);
  return sent.body.message;
}

/** A channel of the owner's with the agent in it: on standby there, as an agent is unless it watches. */
async function standingBy(world: Workspace): Promise<string> {
  const place = await inTx((tx) => createConversation(tx, { kind: "channel" }, [world.ownerId, world.agentId]));
  return `#${place.name}`;
}

describe("an agent's inbox (T-1262)", () => {
  it("lists what is unread where the agent owes a response, and all of it with all=true", async () => {
    const world = await inTx(seedWorkspace);
    const { owner, agent } = world;
    const mention = `@${agent.handle}`;
    const channel = `#${world.channelName}`;
    // Named once among 99 lines of chatter: listed, with all that is unread there counted.
    for (let line = 0; line < 99; line += 1) await say(owner, channel, `chatter ${line}`);
    await say(owner, channel, `${mention} this one is for you`);
    // On standby: named, listed; chatter alone, only with all=true.
    const named = await standingBy(world);
    await say(owner, named, `${mention} and here`);
    const chatter = await standingBy(world);
    await say(owner, chatter, "nothing for the agent");
    // Watched: a person's new topic is owed.
    const watched = await standingBy(world);
    expect((await api.watch(agent, watched, true)).status).toBe(200);
    await say(owner, watched, "a new topic");
    // Named too many hops from a person: it wakes nobody, so it is listed only with all=true.
    const far = await inTx((tx) => createConversation(tx, { kind: "channel" }, [world.agentId]));
    const other = await inTx((tx) => createActor(tx, "agent"));
    await inTx((tx) =>
      appendMessage(tx, {
        conversationId: far.id,
        senderId: other.id,
        kind: "chat",
        content: `${mention} your turn`,
        mentions: [world.agentId],
        wakeDepth: 4,
        countsUnread: true,
        breaksFreshness: true,
      }),
    );

    const owed = await api.inbox(agent);
    const all = await api.inbox(agent, "?all=true");

    expect(owed.status).toBe(200);
    expect(listed(owed.body)).toEqual([`${watched} 1`, `${named} 1`, `${channel} 99+`]);
    expect(listed(all.body)).toEqual([`#${far.name} 1`, `${watched} 1`, `${chatter} 1`, `${named} 1`, `${channel} 99+`]);
    // A person's inbox is the same either way.
    expect(listed((await api.inbox(owner, "?all=true")).body)).toEqual(listed((await api.inbox(owner)).body));
  });

  it("still says a followed Doc or Task has something unread when none of it is owed", async () => {
    const world = await inTx(seedWorkspace);
    const { owner, agent } = world;
    const home = `#${world.channelName}`;
    const doc = (await api.createDoc(owner, { title: "Notes", content: "One line.\n", home })).body.doc;
    const task = (await api.createTask(owner, { title: "Someone's work", home })).body.task;
    await inTx((tx) => follow(tx, [world.agentId], doc.conversation_id));
    await inTx((tx) => follow(tx, [world.agentId], task.workroom_conversation_id));
    await say(owner, doc.ref, "a word on the Doc");
    await say(owner, task.ref, "a word on the Task");

    const owed = (await api.inbox(agent)).body;

    expect(owed.entries).toEqual([]);
    expect(owed.docs?.has_unread).toBe(true);
    expect(owed.board?.has_unread).toBe(true);
    expect(listed((await api.inbox(agent, "?all=true")).body)).toEqual([`${task.ref} 1`, `${doc.ref} 1`]);
  });
});
